"""Use the installation transaction and maintenance cursor to clean terminal data in the current workspace.

Facts still needed for authorization checks, provenance tracing, and replay reads are retained.
"""

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
import json
from typing import Any

from django.db.models import QuerySet

from srv.agent.models import AgentTaskRow
from srv.ai.models import AiGenerationRow
from srv.bundles.models import BundleExportRow, BundleRow
from srv.config.settings import Settings
from srv.core.clock import stamp
from srv.core.models import PublishedRow
from srv.core.problem import Problem
from srv.execution.models import (
    AttemptEventRow,
    AttemptRow,
    CaseExecutionRow,
    JobRow,
    ResourceLeaseRow,
    RunRow,
)
from srv.persistence.django_orm import database_utc
from srv.reports.models import (
    ArtifactRow,
    AttemptUploadRow,
    OfflineAttemptRow,
    OfflineImportRow,
    OfflineImportUploadRow,
)
from srv.reports.services.cache_retention_orm import archive_pinned, expire_cache

PHASES = (
    "online",
    "offline",
    "exports",
    "uploads",
    "imports",
    "model-cache",
    "provenance",
    "cache",
)

_ONLINE_FACTS = {
    "business",
    "cleanup",
    "evidence",
    "errorCode",
    "processStopped",
    "processStopScope",
    "stopConfirmation",
}
_CASE_FACTS = {"source", "engineVersion", "validationStatus", "publishedCaseVersionId"}
_ATTEMPT_PROVENANCE = {
    "formalEligible",
    "credentialDeliveryRequired",
    "credentialDeliveryAllowed",
    "runtimeId",
    "workspaceId",
    "requesterId",
    "trustStatus",
    "source",
    "bindingActive",
    "requesterAuthorized",
    "dirty",
}
_IMPORT_FACTS = {"bundleId", "localRunId", "manifestSha256", "dirty", "schemaVersion"}
_MODEL_FACTS = {"providerRevision", "inputTokens", "outputTokens", "errorCode", "pricing"}


def _retain(document: dict[str, Any], fields: set[str]) -> dict[str, Any]:
    """Project only fields later authorization, summaries, and historical receipts still read.

    Reclaimable details are stored separately from necessary terminal facts.
    """
    return {key: value for key, value in document.items() if key in fields}


@dataclass(frozen=True)
class _Lifecycle:
    """Batch processing carries the verified subject and one database clock.

    Reads, modifications, and receipt scope are always bounded by the original workspace.
    """

    alias: str
    actor: str
    workspace: str
    current: datetime
    settings: Settings

    def scoped[Row: PublishedRow](self, model: type[Row]) -> QuerySet[Row]:
        """Create the maintenance query scope by verified workspace.

        Later filtering, paging, and writes can touch only records allowed for this request.
        """
        return model.objects.using(self.alias).filter(workspace_id=self.workspace)

    def expire_run_analysis(self, run_id: str) -> None:
        """After the source report truly exceeds retention, clear the related task's analysis cache.

        Task execution state and source IDs are retained.
        """
        AgentTaskRow.objects.using(self.alias).filter(
            run_id=run_id,
            analysis__isnull=False,
        ).update(analysis=None, updated_by=self.actor)

    def online(self, attempt: AttemptRow, budget: int) -> tuple[int, bool, int]:
        """Check that the job, actual capacity, and fixtures have all ended.

        Clean events and staged uploads within this batch's remaining budget, keeping necessary
        receipts for replay.
        """
        held = (
            self.scoped(ResourceLeaseRow)
            .filter(attempt_id=attempt.business_id)
            .exclude(state="RELEASED")
            .exists()
        )
        pending = (
            self.scoped(JobRow)
            .filter(origin_attempt_id=attempt.business_id, has_origin_attempt_id=True)
            .exclude(state="FINISHED", outcome_value="PASSED", has_outcome=True)
            .exists()
        )
        owner = self.scoped(JobRow).filter(business_id=attempt.job_id).first()
        running = (
            owner is not None
            and owner.has_run_id
            and self.scoped(RunRow)
            .filter(business_id=owner.run_id)
            .exclude(state="FINISHED")
            .exists()
        )
        holds_evidence = held or pending
        if (
            holds_evidence
            or owner is None
            or owner.state != "FINISHED"
            or running
            or attempt.facts.get("cleanup") not in {"SUCCEEDED", "NOT_REQUIRED"}
        ):
            return 0, False, budget
        events = self.scoped(AttemptEventRow).filter(attempt_id=attempt.business_id)
        removed = list(events.order_by("sequence").values_list("pk", flat=True)[:budget])
        events.filter(pk__in=removed).delete()
        if not attempt.facts.get("metadataExpiredAt"):
            self.scoped(AttemptRow).filter(pk=attempt.pk).update(
                facts={
                    **_retain(attempt.facts, _ONLINE_FACTS),
                    "metadataExpiredAt": stamp(self.current),
                },
                updated_by=self.actor,
            )
            if owner.has_run_id:
                self.expire_run_analysis(owner.run_id)
        budget -= len(removed)
        if budget <= 0:
            return len(removed), True, budget
        uploads = self.scoped(AttemptUploadRow).filter(
            attempt_id=attempt.business_id, complete=False, has_expired_at=False
        )
        selected = list(uploads.order_by("pk").values_list("pk", flat=True)[: budget + 1])
        uploads.filter(pk__in=selected[:budget]).update(
            expired_at=self.current, has_expired_at=True, content=b"", updated_by=self.actor
        )
        if len(selected) > budget:
            return len(removed) + budget, True, 0
        return 1, False, budget - len(selected) - 1

    def offline(self, row: OfflineAttemptRow) -> bool:
        """Remove due offline attempt events in the maintenance batch.

        The related run's cached analysis is invalidated too, so cleaned content stops being
        displayed.
        """
        if not row.facts.get("metadataExpiredAt"):
            self.scoped(OfflineAttemptRow).filter(pk=row.pk).update(
                document={**row.document, "events": []},
                facts={**row.facts, "metadataExpiredAt": stamp(self.current)},
                updated_by=self.actor,
            )
            run_id = (
                self.scoped(OfflineImportRow)
                .filter(business_id=row.import_id)
                .values_list("run_id", flat=True)
                .first()
            )
            if run_id is not None:
                self.expire_run_analysis(run_id)
        return True

    def export(self, row: BundleRow) -> bool:
        """Check archive retention, in-flight reuploads, export reservations, and independent references.

        If any condition remains valid, keep the corresponding archive's physical bytes.
        """
        artifacts = self.scoped(ArtifactRow)
        manifest = (
            artifacts.filter(sha256=row.manifest_hash, has_content=True)
            .values_list(
                "content",
                flat=True,
            )
            .first()
        )
        archive = (
            artifacts.filter(
                sha256=row.archive_hash,
                has_expired_at=False,
                storage_backend="INLINE",
            )
            .values_list("pk", flat=True)
            .first()
        )
        if not manifest or archive is None:
            return False
        expires = datetime.fromisoformat(json.loads(manifest)["expiresAt"].replace("Z", "+00:00"))
        expires = expires.astimezone(UTC).replace(tzinfo=None)
        if (
            expires > self.current
            or self.scoped(OfflineImportUploadRow)
            .filter(
                bundle_id=row.business_id,
                has_expired_at=False,
                expires_at__gt=self.current,
            )
            .exists()
            or self.scoped(BundleExportRow)
            .filter(
                bundle_id=row.business_id,
                has_bundle_id=True,
                state="IN_PROGRESS",
            )
            .exists()
            or archive_pinned(self.alias, row)
        ):
            return False
        artifacts.filter(pk=archive).update(
            content=b"",
            has_content=False,
            expired_at=self.current,
            has_expired_at=True,
            deleted_at=self.current,
            has_deleted_at=True,
            updated_by=self.actor,
        )
        return True

    def upload(self, row: OfflineImportUploadRow) -> bool:
        """Clear staged transfer bodies past retention.

        Recheck whether the association was committed, ensuring formal evidence still to be read
        stays available.
        """
        if row.state == "COMPLETE" and not row.has_expired_at:
            return False
        self.scoped(OfflineImportUploadRow).filter(pk=row.pk).update(
            expired_at=row.expired_at if row.has_expired_at else self.current,
            has_expired_at=True,
            content=b"",
            has_content=False,
            updated_by=self.actor,
        )
        return True

    def imported(self, row: OfflineImportRow) -> bool:
        """After confirming all offline attempts in the same import batch are cleaned, shrink the parent import record.

        Replay and audit content are retained.
        """
        attempts = list(
            self.scoped(OfflineAttemptRow)
            .filter(
                import_id=row.business_id,
            )
            .values_list("facts", flat=True)
        )
        if not attempts or any(not facts.get("metadataExpiredAt") for facts in attempts):
            return False
        self.scoped(OfflineImportRow).filter(pk=row.pk).update(
            declared={
                **_retain(row.declared, _IMPORT_FACTS),
                "metadataExpiredAt": stamp(self.current),
            },
            updated_by=self.actor,
        )
        return True

    def provenance(self, row: CaseExecutionRow) -> bool:
        """Within budget, after confirming all attempts from the same execution source are cleaned, shrink details.

        The source identity current gates need to query is retained.
        """
        jobs = list(
            self.scoped(JobRow)
            .filter(
                case_execution_id=row.business_id,
                has_case_execution_id=True,
            )
            .values_list("business_id", "state")[:33]
        )
        attempts = list(
            self.scoped(AttemptRow).filter(job_id__in=[identifier for identifier, _ in jobs])[:33]
        )
        offline = list(
            self.scoped(OfflineAttemptRow).filter(case_execution_id=row.business_id)[:33]
        )
        if (
            max(len(jobs), len(attempts), len(offline)) > 32
            or any(state != "FINISHED" for _, state in jobs)
            or any(not attempt.facts.get("metadataExpiredAt") for attempt in attempts)
            or any(not attempt.facts.get("metadataExpiredAt") for attempt in offline)
        ):
            return False
        self.scoped(CaseExecutionRow).filter(pk=row.pk).update(
            provenance={
                **_retain(row.provenance, _CASE_FACTS),
                "metadataExpiredAt": stamp(self.current),
            },
            updated_by=self.actor,
        )
        self.expire_run_analysis(row.run_id)
        for attempt in attempts:
            if attempt.execution_provenance is not None:
                self.scoped(AttemptRow).filter(pk=attempt.pk).update(
                    execution_provenance=_retain(attempt.execution_provenance, _ATTEMPT_PROVENANCE),
                    updated_by=self.actor,
                )
        return True

    def model(self, row: AiGenerationRow) -> bool:
        """Clear expired model output and its related analysis cache.

        Settled usage and cost fields are retained for current budget and audit reads.
        """
        self.scoped(AiGenerationRow).filter(pk=row.pk).update(
            data={**_retain(row.data, _MODEL_FACTS), "metadataExpiredAt": stamp(self.current)},
            updated_by=self.actor,
        )
        AgentTaskRow.objects.using(self.alias).filter(
            run_id__in=self.scoped(RunRow).values("business_id"),
            analysis_attempt_id=row.business_id,
            has_analysis_attempt_id=True,
            analysis__isnull=False,
        ).update(analysis=None, updated_by=self.actor)
        return True

    def phase(self, phase: str) -> tuple[QuerySet[Any], Callable[[Any], bool] | None]:
        """Filter retention-eligible rows by fixed maintenance stage and database time.

        The same workspace and continuation cursor compute the processing scope.
        """
        cutoff = self.current - timedelta(days=self.settings.metadata_retention_days)
        completed = self.scoped(RunRow).filter(state="FINISHED")
        if phase == "online":
            return (
                self.scoped(AttemptRow).filter(
                    phase="FINISHED",
                    has_finished_at=True,
                    finished_at_value__lt=cutoff,
                    capacity_state="RELEASED",
                ),
                None,
            )
        if phase == "offline":
            imports = self.scoped(OfflineImportRow).filter(
                created_at__lt=cutoff,
                run_id__in=completed.values("business_id"),
            )
            return (
                self.scoped(OfflineAttemptRow).filter(
                    import_id__in=imports.values("business_id"),
                ),
                self.offline,
            )
        if phase in {"exports", "uploads"}:
            return self._transfer_phase(phase)
        if phase == "imports":
            return self.scoped(OfflineImportRow).filter(created_at__lt=cutoff), self.imported
        if phase == "provenance":
            return (
                self.scoped(CaseExecutionRow).filter(
                    state="FINISHED",
                    run_id__in=completed.filter(created_at__lt=cutoff).values("business_id"),
                ),
                self.provenance,
            )
        return (
            self.scoped(AiGenerationRow).filter(
                created_at__lt=cutoff,
                status__in=["SUCCEEDED", "FAILED", "CANCELLED", "REJECTED", "REVIEWED"],
            ),
            self.model,
        )

    def _transfer_phase(self, phase: str) -> tuple[QuerySet[Any], Callable[[Any], bool]]:
        if phase == "exports":
            cutoff = self.current - timedelta(days=self.settings.export_retention_days)
            return self.scoped(BundleRow).filter(created_at__lt=cutoff), self.export
        cutoff = self.current - timedelta(days=self.settings.upload_retention_days)
        return (
            self.scoped(OfflineImportUploadRow)
            .filter(
                expires_at__lte=self.current,
                created_at__lt=cutoff,
            )
            .defer("content"),
            self.upload,
        )


# Execution maintenance dispatches this stage with the shared alias, actor, workspace and pagination arguments.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
def expire_lifecycle(
    alias: str, actor: str, settings: Settings, workspace: str, limit: int, cursor: str
) -> tuple[int, bool, str | None]:
    """Process only one page for the current stage.

    The continuation cursor records unfinished attempts or the next stage so later bounded requests
    can continue.
    """
    phase, separator, after = cursor.partition(":")
    if not cursor:
        phase, after = "online", ""
    if phase not in PHASES or (cursor and not separator):
        raise Problem(400, "INVALID_CURSOR", "Lifecycle cursor is invalid")
    if phase == "cache":
        count, more, last = expire_cache(alias, actor, settings, workspace, limit, after)
        return count, more, f"cache:{last}" if last else None
    batch = _Lifecycle(alias, actor, workspace, database_utc(alias), settings)
    return _expire_batch(batch, phase, after, limit)


def _expire_batch(
    batch: _Lifecycle, phase: str, after: str, limit: int
) -> tuple[int, bool, str | None]:
    query, apply = batch.phase(phase)
    rows = list(query.filter(business_id__gt=after).order_by("business_id")[: limit + 1])
    total, budget, last = 0, min(limit, 256) if phase == "provenance" else limit, after
    for row in rows[:limit]:
        if budget <= 0:
            return total, True, f"{phase}:{last}"
        if apply is None:
            count, partial, budget = batch.online(row, budget)
            total += count
            if partial:
                return total, True, f"{phase}:{last}"
        elif apply(row):
            budget -= 1
            total += 1
        last = row.business_id
    if len(rows) > limit:
        return total, True, f"{phase}:{last}"
    phase_index = PHASES.index(phase) + 1
    if phase_index == len(PHASES):
        return total, False, None
    return total, True, f"{PHASES[phase_index]}:"

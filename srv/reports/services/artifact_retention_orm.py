"""Check unsettled artifact publishes and evidence retention.

The maintenance transaction registers physical storage instances that must be deleted after commit.
"""

from dataclasses import dataclass
from datetime import datetime, timedelta

from django.db.models import CharField, Exists, OuterRef, Q, QuerySet
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast

from srv.bundles.models import BundleRow
from srv.config.settings import Settings
from srv.core.models import PublishedRow
from srv.execution.models import AttemptRow, CaseExecutionRow, JobRow, RunRow
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.reports.artifact_orm import queue_native_artifact_deletion
from srv.reports.models import (
    ArtifactPublicationRow,
    ArtifactRow,
    AttemptUploadRow,
    OfflineImportUploadRow,
)
from srv.reports.services.artifact import RAW_KINDS
from srv.resources.models import ValidationReceiptRow


@dataclass(frozen=True)
class _Retention:
    """Store the current maintenance transaction's database alias, authorized workspaces, actor, and time.

    Recovery and retention scans share them.
    """

    alias: str
    actor: str
    workspace: str
    clock: datetime

    def scoped[Row: PublishedRow](self, model: type[Row]) -> QuerySet[Row]:
        """First limit the artifact query to this run's authorized workspaces.

        Then apply digest, fence, or upload ID, preventing cleanup of objects in neighboring
        workspaces.
        """
        return model.objects.using(self.alias).filter(workspace_id=self.workspace)

    def retire(self, row: ArtifactRow) -> None:
        """Mark expired artifacts within the transaction.

        Record the exact storage instance and retry information for external objects; actual deletion
        is left to a post-commit operation.
        """
        fields = {"expired_at": self.clock, "has_expired_at": True, "updated_by": self.actor}
        if row.storage_backend == "INLINE":
            fields.update(
                content=b"",
                has_content=False,
                deleted_at=self.clock,
                has_deleted_at=True,
            )
        else:
            queue_native_artifact_deletion(self.alias, row, self.actor)
        self.scoped(ArtifactRow).filter(pk=row.pk).update(**fields)

    def offline_uploads(self, digest: str) -> QuerySet[OfflineImportUploadRow]:
        """Limit offline transfers in the workspace that may still reference the same digest.

        This decides whether the current maintenance batch can retire a shared storage instance.
        """
        return self.scoped(OfflineImportUploadRow).filter(sha256=digest, has_expired_at=False)

    def online_uploads(self, digest: str) -> QuerySet[AttemptUploadRow]:
        """Query unexpired online uploads in this workspace.

        Artifact bytes they reference are retained for concurrent shard transfers and evidence
        registration.
        """
        return self.scoped(AttemptUploadRow).filter(sha256=digest, has_expired_at=False)

    def recover_publications(self, limit: int) -> None:
        """Restore the corresponding publish from a completed reference.

        Artifacts still uploading keep their original fence; only storage instances confirmed as
        orphaned enter the deletion queue.
        """
        publications = self.scoped(ArtifactPublicationRow)
        pending = list(publications.filter(state="PENDING").order_by("business_id")[:limit])
        active_job = self.scoped(JobRow).filter(
            business_id=OuterRef("job_id"),
            has_active_attempt_id=True,
            active_attempt_id_value=OuterRef("business_id"),
            fence=OuterRef("fencing_token"),
        )
        active = (
            self.scoped(AttemptRow)
            .filter(
                Exists(active_job),
                lease_expires_at__gt=self.clock,
            )
            .exclude(phase="FINISHED")
        )
        for publication in pending:
            artifact = (
                self.scoped(ArtifactRow)
                .filter(
                    sha256=publication.sha256,
                    has_expired_at=False,
                    storage_backend=publication.storage_backend,
                    has_storage_incarnation=True,
                    storage_incarnation=publication.business_id,
                )
                .first()
            )
            if artifact is not None:
                offline = self.offline_uploads(publication.sha256)
                online = self.online_uploads(publication.sha256)
                if offline.filter(state="COMPLETE").exists():
                    publications.filter(pk=publication.pk).update(
                        state="COMMITTED", updated_by=self.actor
                    )
                    continue
                if offline.filter(expires_at__gt=self.clock).exists():
                    continue
                if online.filter(complete=True).exists():
                    publications.filter(pk=publication.pk).update(
                        state="COMMITTED", updated_by=self.actor
                    )
                    continue
                if online.filter(attempt_id__in=active.values("business_id")).exists():
                    continue
                self.retire(artifact)
            else:
                queue_native_artifact_deletion(self.alias, publication, self.actor)

    def _offline_pins(self, digest: str) -> bool:
        return (
            self.offline_uploads(digest)
            .filter(Q(state="COMPLETE") | Q(expires_at__gt=self.clock))
            .exists()
        )

    def _pinned(self, digest: str) -> bool:
        """After evidence expires, check whether frozen inputs, receipts, and archives hold the digest.

        Reclaim only after every reference is confirmed released.
        """
        jobs = self.scoped(JobRow).alias(
            cleanup_hash=Cast(
                KeyTextTransform("cleanupSnapshotSha256", "required_capabilities"), CharField()
            ),
        )
        snapshots = Q(snapshot_hash=digest) | Q(manifest_hash=digest)
        roots = (
            self.scoped(BundleRow).filter(snapshots | Q(archive_hash=digest)),
            jobs.filter(snapshots | Q(cleanup_hash=digest)),
            self.scoped(RunRow).filter(snapshot_hash=digest),
            self.scoped(CaseExecutionRow).filter(source_snapshot_hash=digest),
            self.scoped(AttemptRow).filter(snapshots),
            self.scoped(ValidationReceiptRow).filter(compiled_bundle_sha256=digest),
        )
        return any(root.exists() for root in roots)

    def expire_online(self, upload: AttemptUploadRow) -> int:
        """Mark raw evidence whose retention has passed.

        Use other holders and references in the same workspace to decide whether the physical storage
        instance can be retired too.
        """
        count = 0
        if not upload.has_expired_at:
            self.scoped(AttemptUploadRow).filter(pk=upload.pk).update(
                expired_at=self.clock,
                has_expired_at=True,
                updated_by=self.actor,
            )
            record_domain_audit(
                self.alias,
                self.actor,
                "artifact.expired",
                upload.business_id,
                workspace_id=self.workspace,
                occurred_at=self.clock,
            )
            count = 1
        artifact = (
            self.scoped(ArtifactRow)
            .filter(
                sha256=upload.sha256,
                has_expired_at=False,
            )
            .first()
        )
        if (
            artifact is not None
            and not self.online_uploads(upload.sha256).exists()
            and not self._offline_pins(upload.sha256)
            and not self._pinned(upload.sha256)
        ):
            self.retire(artifact)
        return count

    def online_page(
        self, settings: Settings, limit: int, cursor: str
    ) -> tuple[list[AttemptUploadRow], int]:
        """Find terminal attempts eligible for retention and expire this page of raw uploads."""
        attempts = self.scoped(AttemptRow).filter(
            phase="FINISHED",
            has_finished_at=True,
            finished_at_value__lt=self.clock
            - timedelta(
                days=min(
                    settings.artifact_retention_days, settings.artifact_success_retention_days
                ),
            ),
            job_id__in=self.scoped(JobRow).filter(kind="TEST").values("business_id"),
        )
        online = list(
            self.scoped(AttemptUploadRow)
            .filter(
                attempt_id__in=attempts.values("business_id"),
                business_id__gt=cursor,
            )
            .defer("content")
            .order_by("business_id")[: limit + 1]
        )
        history = {
            row.business_id: row
            for row in attempts.filter(
                business_id__in=[upload.attempt_id for upload in online[:limit]]
            )
        }
        count = 0
        for upload in online[:limit]:
            attempt = history[upload.attempt_id]
            days = (
                settings.artifact_success_retention_days
                if attempt.outcome == "PASSED"
                else settings.artifact_retention_days
            )
            if (
                attempt.finished_at is not None
                and attempt.finished_at < self.clock - timedelta(days=days)
                and upload.metadata_json["kind"] in RAW_KINDS
            ):
                count += self.expire_online(upload)
        return online, count

    def expire_offline(self, limit: int, after: str) -> tuple[int, str, bool]:
        """Mark expired uploads within this batch's remaining budget.

        Current references from other valid transfers decide whether shared storage data is retained.
        """
        writes = self.scoped(OfflineImportUploadRow)
        rows = list(
            writes.filter(
                business_id__gt=after,
                has_expired_at=False,
                expires_at__lte=self.clock,
            )
            .defer("content")
            .order_by("business_id")[: limit + 1]
        )
        for upload in rows[:limit]:
            writes.filter(pk=upload.pk).update(
                expired_at=self.clock,
                has_expired_at=True,
                content=b"",
                has_content=False,
                updated_by=self.actor,
            )
            if self._offline_pins(upload.sha256) or self.online_uploads(upload.sha256).exists():
                continue
            artifact = (
                self.scoped(ArtifactRow)
                .filter(
                    sha256=upload.sha256,
                    has_expired_at=False,
                )
                .exclude(storage_backend="INLINE")
                .first()
            )
            if artifact is not None:
                self.retire(artifact)
        completed = rows[:limit]
        return len(completed), completed[-1].business_id if completed else after, len(rows) > limit


# The shared lifecycle dispatcher supplies installation scope and the independent batch cursor.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
def expire_artifacts(
    alias: str, actor: str, settings: Settings, workspace: str, limit: int, cursor: str
) -> tuple[int, bool, str | None]:
    """Restore publishes and scan online or offline evidence within budget in the installation transaction.

    Store the processing result and the cursor handed to the next request.
    """
    clock = database_utc(alias)
    retained = _Retention(alias, actor, workspace, clock)
    retained.recover_publications(limit)
    offline_cursor = cursor[8:] if cursor.startswith("offline:") else None
    online, count = (
        retained.online_page(settings, limit, cursor) if offline_cursor is None else ([], 0)
    )
    if len(online) > limit:
        return count, True, online[limit - 1].business_id
    offline_count, last, more = retained.expire_offline(limit - len(online), offline_cursor or "")
    return count + offline_count, more, f"offline:{last}" if more else None

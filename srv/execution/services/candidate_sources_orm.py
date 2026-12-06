"""Verify the frozen source of queued tests within the current claim transaction.

Historical candidates generate an independent connected projection before any new device lease is
created.
"""

import json
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from django.db.models import CharField
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast

from srv.core.contracts import asset_source_hash, canonical_bytes, validate_schema
from srv.core.problem import Problem
from srv.execution.models import CaseExecutionRow, JobRow, RunRow
from srv.execution.services.compilation_provenance import validation_origin_matches
from srv.reports.artifact_orm import read_native_artifact, store_native_artifact
from srv.resources.datasets.services import connected_datasets
from srv.resources.datasets.services.connected_datasets import (
    checksum,
    historical_dataset_source,
    pending_validation,
    project_execution,
    project_source,
    revalidation_group,
    revalidation_key,
)
from srv.resources.models import ValidationReceiptRow

FROZEN_JOB_FIELDS = ("snapshot_hash", "manifest_hash", "required_capabilities")


def _historical_subject_matches(
    job: JobRow, case: CaseExecutionRow, source: dict[str, Any], subject: dict[str, Any]
) -> bool:
    if (
        subject["workspaceId"] != job.workspace_id
        or subject["runId"] != case.run_id
        or subject["caseExecutionId"] != case.business_id
        or subject["caseVersionId"] != case.case_version_id
    ):
        return False
    if (
        case.case_version_id not in source["entryCaseVersionIds"]
        or subject["assetSourceHash"] != source["sourceHash"]
        or not isinstance(case.provenance, dict)
    ):
        return False
    return True


@dataclass(frozen=True)
class CandidateSources:
    """Limit database reads and artifact writes to the same workspace.

    An exception affects only the independent transaction savepoint the caller created for the current
    candidate.
    """

    alias: str
    actor: str
    workspace_id: str

    def frozen(self, digest: str, schema: str | None = None) -> dict[str, Any]:
        """Validate the immutable artifact's bytes, JSON object, and optional structure.

        Decode errors become permanent provenance errors, preserving the connection's original
        failure.
        """
        artifact = read_native_artifact(self.alias, self.workspace_id, digest)
        try:
            data = json.loads(artifact.content)
            canonical_bytes(data)
            if not isinstance(data, dict) or (schema and validate_schema(schema, data)):
                raise ValueError
        except (ValueError, RecursionError):
            raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Invalid frozen document") from None
        return data

    def store(self, data: bytes) -> str:
        """Write the connected projection as fixed bytes in the current candidate's workspace.

        The generated content digest supports frozen association with jobs and attempts.
        """
        return store_native_artifact(self.alias, self.workspace_id, data, self.actor)

    def job(self, job_id: str) -> JobRow:
        """Find the frozen dependency by current workspace and business ID.

        Cross-space or missing jobs use the same error; an ID must not fetch another job.
        """
        row = (
            JobRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id=job_id)
            .first()
        )
        if row is None:
            raise Problem(404, "JOB_NOT_FOUND", "Job not found")
        return row

    def case(self, job: JobRow) -> CaseExecutionRow | None:
        """Locate the original snapshot from the current workspace through an explicit case association.

        A job without a frozen case never reads any other case as a substitute.
        """
        if not job.has_case_execution_id:
            return None
        return (
            CaseExecutionRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id=job.case_execution_id)
            .first()
        )

    def run(self, job: JobRow) -> RunRow | None:
        """Read an optional Run only in the current job's space.

        Cleanup or validation tasks without a run keep a lifecycle distinct from existing runs.
        """
        if not job.has_run_id:
            return None
        return (
            RunRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id=job.run_id)
            .first()
        )

    def receipt(self, job_id: str) -> ValidationReceiptRow | None:
        """Read the unique receipt by current workspace and validation job.

        The caller must also verify the original resource, compilation source, and frozen snapshot
        content digest.
        """
        return (
            ValidationReceiptRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, job_id=job_id)
            .first()
        )

    def _legacy_source(self, job: JobRow) -> dict[str, Any] | None:
        """When an old task lacks the capability marker, check the server-retained original source.

        A lease dispatched before the upgrade must not keep downloading full data bodies through the
        ordinary attachment entry.
        """
        if job.kind not in {"TEST", "VALIDATE"} or job.required_capabilities.get(
            "connectedDatasets"
        ):
            return None
        digest = job.snapshot_hash
        if job.kind == "TEST":
            case = self.case(job)
            if not case or case.workspace_id != self.workspace_id:
                raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Missing original case")
            digest = case.source_snapshot_hash
        return historical_dataset_source(self.frozen(digest))

    def _redirect_candidates(
        self,
        original: JobRow,
        manifest: dict[str, Any],
        group: str,
        compiled: str | None,
        pending: str | None,
    ) -> Iterable[JobRow]:
        candidates: Iterable[JobRow]
        if pending is not None:
            candidates = [self.job(pending)]
        else:
            receipts = ValidationReceiptRow.objects.using(self.alias).filter(
                workspace_id=self.workspace_id,
                resource_id=original.subject_id,
                revision=manifest["revision"],
                source_hash=manifest["sourceHash"],
                engine_version=manifest["engineVersion"],
                compiled_bundle_sha256=compiled,
            )
            jobs = (
                JobRow.objects.using(self.alias)
                .filter(
                    workspace_id=self.workspace_id,
                    subject_id=original.subject_id,
                    snapshot_hash=original.snapshot_hash,
                    has_outcome=True,
                    outcome_value="PASSED",
                    business_id__in=receipts.values("job_id"),
                )
                .alias(
                    source_group=Cast(
                        KeyTextTransform("revalidationGroup", "required_capabilities"), CharField()
                    )
                )
                .filter(source_group=group)
            )
            candidates = (
                linked
                for linked in jobs.iterator()
                if validation_origin_matches(linked, receipts.get(job_id=linked.business_id))
            )
        return candidates

    def _verify_compiled_projection(self, compiled: str, source: dict[str, Any]) -> None:
        bundle = self.frozen(compiled, "CompiledAssetBundle")
        retained = {k: v for k, v in source.items() if k != "validationTarget"}
        members = [
            f["sha256"] for f in bundle["files"] if f["path"] == "source/asset-snapshot.json"
        ]
        if (
            bundle["sourceHash"] != source["sourceHash"]
            or bundle["engineVersion"] != source["engineVersion"]
            or members != [checksum(project_source(retained))]
        ):
            raise Problem(
                409, "COMPILED_PROVENANCE_REQUIRED", "Invalid historical validation redirect"
            )

    def _verify_redirect(
        self,
        job: JobRow,
        original: JobRow,
        source: dict[str, Any],
        *,
        pending: str | None = None,
        compiled: str | None = None,
    ) -> None:
        """An old scheduler may have written the final bundle before capacity became available.

        Use the original validation, group key, and projection manifest to verify the substitution;
        the bundle digest only selects candidates.
        """
        invalid = Problem(
            409, "COMPILED_PROVENANCE_REQUIRED", "Invalid historical validation redirect"
        )
        run = self.run(job)
        if not run or run.workspace_id != job.workspace_id:
            raise invalid
        # The same old validation may later be taken over by a new device; the HTTP capability
        # appended at claim time does not change the static-generation key or validation source.
        group = revalidation_group(
            original.business_id,
            job.initiator_user_id,
            (job.requester_service_token_id or None),
            (run.plan_id or None),
            {},
        )
        manifest = self.frozen(original.manifest_hash, "ValidateJobManifestV1")
        projected = checksum(project_source(source))
        if (
            manifest["jobId"] != original.business_id
            or manifest["workspaceId"] != job.workspace_id
            or manifest["resourceId"] != original.subject_id
            or manifest["sourceHash"] != source["sourceHash"]
            or manifest["engineVersion"] != source["engineVersion"]
        ):
            raise invalid
        if manifest["snapshotSha256"] not in (original.snapshot_hash, projected):
            raise invalid
        for linked in self._redirect_candidates(original, manifest, group, compiled, pending):
            caps = linked.required_capabilities
            if not isinstance(caps, dict):
                continue
            generation = caps.get("revalidationGeneration")
            if (
                linked.kind != "VALIDATE"
                or linked.subject_id != original.subject_id
                or linked.snapshot_hash != original.snapshot_hash
                or linked.initiator_user_id != job.initiator_user_id
                or linked.requester_service_token_id != job.requester_service_token_id
            ):
                continue
            if (
                caps.get("publishedValidationJobId") != original.business_id
                or caps.get("engineVersion") != source["engineVersion"]
                or caps.get("connectedDatasets") != "2.0"
                or caps.get("compileAssets") is not True
            ):
                continue
            if (
                caps.get("revalidationPlanId")
                != (run.plan_id if job.has_requester_service_token_id and run.has_plan_id else None)
                or caps.get("revalidationGroup") != group
            ):
                continue
            if (
                not isinstance(generation, int)
                or isinstance(generation, bool)
                or generation < 0
                or not linked.has_validation_key
                or linked.validation_key != revalidation_key(group, generation)
            ):
                continue
            expected = {**manifest, "jobId": linked.business_id, "snapshotSha256": projected}
            if linked.manifest_hash == checksum(expected):
                self.frozen(linked.manifest_hash, "ValidateJobManifestV1")
                if compiled is not None:
                    self._verify_compiled_projection(compiled, source)
                return
        raise invalid

    def _historical_test_validation(
        self,
        job: JobRow,
        source: dict[str, Any],
        subject: dict[str, Any],
        manifest: dict[str, Any],
        expected: dict[str, Any],
    ) -> str:
        """A historical test manifest has only two shapes: compiled or awaiting original validation.

        Bind case, run, original snapshot, and receipt item by item before allowing a new projection
        write.
        """
        invalid = Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Invalid historical test assignment")
        case = self.case(job)
        if (
            not case
            or case.workspace_id != job.workspace_id
            or case.run_id != job.run_id
            or case.business_id != job.subject_id
        ):
            raise invalid
        if not _historical_subject_matches(job, case, source, subject):
            raise invalid
        validation_id = case.provenance.get("validationJobId")
        if not isinstance(validation_id, str) or validate_schema("Id", validation_id):
            raise invalid
        expected = {
            **expected,
            "caseExecutionId": case.business_id,
            "caseVersionId": case.case_version_id,
            "executionSnapshotSha256": job.snapshot_hash,
        }
        pending = pending_validation(job)
        redirected = pending is not None and pending != validation_id
        if pending is not None:
            if manifest != {**expected, "pendingValidationJobId": validation_id} or (
                redirected and subject["schemaVersion"] != "2.0"
            ):
                raise invalid
        elif validate_schema("TestJobManifestV1", manifest) or any(
            manifest.get(k) != v for k, v in expected.items()
        ):
            raise invalid
        validation = self.job(validation_id)
        if validation.kind != "VALIDATE" or validation.snapshot_hash != case.source_snapshot_hash:
            raise invalid
        if pending is None or redirected:
            receipt = self.receipt(validation_id)
            if (
                not receipt
                or not validation_origin_matches(validation, receipt)
                or receipt.source_hash != source["sourceHash"]
                or receipt.engine_version != source["engineVersion"]
            ):
                raise invalid
            if redirected:
                self._verify_redirect(job, validation, source, pending=pending)
            elif receipt.compiled_bundle_sha256 != manifest["compiledBundleSha256"]:
                if subject["schemaVersion"] != "2.0":
                    raise invalid
                self._verify_redirect(
                    job, validation, source, compiled=manifest["compiledBundleSha256"]
                )
        return validation_id

    def _upgrade_http_capabilities(self, job: JobRow) -> None:
        # Early V2 tasks record only static-channel capability. The original closure can identify
        # HTTP definitions not yet put into execution at the time, preventing an old device from
        # claiming the lease first.
        digest = job.snapshot_hash
        if job.kind == "TEST":
            case = self.case(job)
            if not case or case.workspace_id != self.workspace_id:
                raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Missing frozen case")
            digest = case.source_snapshot_hash
        if job.kind in {"VALIDATE", "TEST"}:
            retained = self.frozen(digest)
            if needed := connected_datasets.http_capabilities(retained):
                caps = {**job.required_capabilities, **needed}
                if job.kind == "TEST":
                    if (
                        validate_schema("AssetSnapshotV1", retained)
                        or retained["workspaceId"] != job.workspace_id
                        or retained["engineVersion"] != caps.get("engineVersion")
                        or asset_source_hash(retained) != retained["sourceHash"]
                    ):
                        raise Problem(
                            409, "COMPILED_PROVENANCE_REQUIRED", "Invalid historical source"
                        )
                    manifest = self.frozen(job.manifest_hash)
                    subject = self.frozen(job.snapshot_hash, "ConnectedExecutionSnapshotV2")
                    expected = {
                        "schemaVersion": "1.0",
                        "kind": job.kind,
                        "workspaceId": job.workspace_id,
                        "jobId": job.business_id,
                        "engineVersion": caps.get("engineVersion"),
                        "snapshotSha256": job.snapshot_hash,
                    }
                    dependency = self._historical_test_validation(
                        job, retained, subject, manifest, expected
                    )
                    if "validationJobId" not in caps:
                        caps["validationJobId"] = manifest["pendingValidationJobId"] = dependency
                        del manifest["compiledBundleSha256"]
                        job.manifest_hash = self.store(canonical_bytes(manifest))
                job.required_capabilities = caps

    def upgrade_queued(self, job: JobRow) -> bool:
        """A queued historical task changes its transfer projection only before any new lease exists.

        The original validation source and the immutable manifest of existing attempts are always
        retained.
        """
        if job.required_capabilities.get("connectedDatasets") and not job.required_capabilities.get(
            "httpDatasets"
        ):
            self._upgrade_http_capabilities(job)
            return False
        source = self._legacy_source(job)
        if not source:
            return False
        manifest = self.frozen(job.manifest_hash)
        expected = {
            "schemaVersion": "1.0",
            "kind": job.kind,
            "workspaceId": job.workspace_id,
            "jobId": job.business_id,
            "engineVersion": job.required_capabilities.get("engineVersion"),
            "snapshotSha256": job.snapshot_hash,
        }
        if (
            source["workspaceId"] != expected["workspaceId"]
            or source["engineVersion"] != expected["engineVersion"]
        ):
            raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Historical source identity differs")
        caps = {
            **job.required_capabilities,
            "connectedDatasets": "2.0",
            **connected_datasets.http_capabilities(source),
        }
        if job.kind == "VALIDATE":
            target = source.get("validationTarget", {})
            expected.update(
                resourceId=job.subject_id,
                revision=target.get("revision"),
                sourceHash=source["sourceHash"],
            )
            if (
                validate_schema("ValidateJobManifestV1", manifest)
                or manifest != expected
                or target.get("resourceId") != job.subject_id
            ):
                raise Problem(
                    409, "COMPILED_PROVENANCE_REQUIRED", "Invalid historical validation assignment"
                )
            manifest["snapshotSha256"] = self.store(canonical_bytes(project_source(source)))
        else:
            subject = self.frozen(job.snapshot_hash, "ExecutionSnapshotV1")
            validation_id = self._historical_test_validation(
                job, source, subject, manifest, expected
            )
            projected = project_execution(subject, source)
            job.snapshot_hash = self.store(canonical_bytes(projected))
            manifest["executionSnapshotSha256"] = manifest["snapshotSha256"] = job.snapshot_hash
            manifest.pop("compiledBundleSha256", None)
            manifest["pendingValidationJobId"] = caps["validationJobId"] = validation_id
        job.manifest_hash = self.store(canonical_bytes(manifest))
        job.required_capabilities = caps
        return True

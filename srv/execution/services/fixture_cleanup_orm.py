"""Recover compensating cleanup from a finished attempt's frozen fixture and credential version.

The original device, workspace authorization, and replayable job identity are retained.
"""

import json
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
from typing import Any
from uuid import uuid4

from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.execution.models import AttemptRow, JobRow, MaintenanceReceiptRow
from srv.execution.services.maintenance_receipts_orm import BatchRequest
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.reports.artifact_orm import read_native_artifact, store_native_artifact
from srv.workspaces.models import ServiceTokenRow


def _reauthorize(
    alias: str, actor: str, job: JobRow, token: ServiceTokenRow, current: datetime
) -> bool:
    """After confirming the service account and token, take over the undispatched cleanup job.

    The current account must match the original and the old token must be invalid; the new delivery
    identity is recorded.
    """
    if (
        job.state != "QUEUED"
        or job.fence != 0
        or job.has_active_attempt_id
        or not job.has_requester_service_token_id
        or job.requester_service_token_id == token.business_id
    ):
        return False
    previous = (
        ServiceTokenRow.objects.using(alias)
        .filter(
            business_id=job.requester_service_token_id,
            service_account_id=token.service_account_id,
            purpose="MAINTENANCE",
        )
        .first()
    )
    if (
        previous is None
        or "fixture-cleanups/reconcile" not in (previous.operation_scopes or [])
        or (not previous.has_revoked_at and previous.expires_at > current)
        or AttemptRow.objects.using(alias)
        .filter(workspace_id=job.workspace_id, job_id=job.business_id)
        .exists()
    ):
        return False
    for action, token_id in (
        ("cleanup.authorization_replaced", previous.business_id),
        ("cleanup.reauthorized", token.business_id),
    ):
        record_domain_audit(
            alias,
            actor,
            action,
            job.business_id,
            actor_id=token_id,
            workspace_id=job.workspace_id,
        )
    JobRow.objects.using(alias).filter(pk=job.pk).update(
        requester_service_token_id=token.business_id, updated_by=actor
    )
    return True


def _cleanup_snapshot(
    workspace_id: str, snapshot: dict[str, Any], execution: dict[str, Any]
) -> dict[str, Any]:
    """Confirm from the original attempt the fixture namespaces, adapters, and credential versions actually used.

    This bounds what later compensation operations can actually access.
    """
    identity = execution.get("environment", {}).get("fixtureIdentity")
    if (
        not identity
        or execution.get("workspaceId") != workspace_id
        or snapshot.get("workspaceId") != workspace_id
        or snapshot.get("environment", {}).get("fixtureIdentity") != identity
    ):
        raise Problem(409, "INVALID_CLEANUP_SOURCE", "Original fixture identity is unavailable")
    pins = [
        pin
        for pin in execution.get("secretVersions", [])
        if pin["secretRef"] == identity["secretRef"]
        and pin["versionId"] == identity["secretVersionId"]
    ]
    if len(pins) != 1:
        raise Problem(
            409, "INVALID_CLEANUP_SOURCE", "Original fixture credential pin is unavailable"
        )
    adapters = [
        adapter
        for adapter in execution.get("authAdapters", [])
        if adapter["versionId"] == identity["authAdapterVersionId"]
        and adapter["workspaceId"] == workspace_id
    ]
    if len(adapters) != 1:
        raise Problem(409, "INVALID_CLEANUP_SOURCE", "Original fixture adapter is unavailable")
    return {
        **snapshot,
        "caseExecutionId": execution["caseExecutionId"],
        "attemptNo": execution["attemptNo"],
        "secretVersions": pins,
        "environment": {
            key: value
            for key, value in execution["environment"].items()
            if key in {"allowedOrigins", "fixtureBaseURL", "fixtureIdentity"}
        },
        "authAdapters": adapters,
        "namespace": execution["namespace"],
    }


@dataclass(frozen=True)
class _CleanupBatch:
    """Freeze the current batch identity and database timestamp for all compensation jobs."""

    alias: str
    actor: str
    batch: MaintenanceReceiptRow
    token: ServiceTokenRow
    current: datetime

    def create(self, origin: JobRow, attempt: AttemptRow, cleanup_hash: str) -> None:
        """Persist one frozen cleanup snapshot, manifest, and the associated job."""
        alias, actor, workspace_id = self.alias, self.actor, self.batch.workspace_id
        snapshot = _cleanup_snapshot(
            workspace_id,
            json.loads(read_native_artifact(alias, workspace_id, cleanup_hash).content),
            json.loads(read_native_artifact(alias, workspace_id, attempt.snapshot_hash).content),
        )
        identifier = str(uuid4())
        snapshot_hash = store_native_artifact(alias, workspace_id, canonical_bytes(snapshot), actor)
        manifest = {
            "schemaVersion": "1.0",
            "workspaceId": workspace_id,
            "jobId": identifier,
            "kind": "CLEANUP",
            "snapshotSha256": snapshot_hash,
            "engineVersion": snapshot["engineVersion"],
            "maintenanceId": self.batch.business_id,
            "fixtureVersionId": snapshot["fixtureVersionId"],
            "namespace": snapshot["namespace"],
            "cleanupRef": snapshot["fixture"]["cleanup"]["path"],
        }
        manifest_hash = store_native_artifact(alias, workspace_id, canonical_bytes(manifest), actor)
        JobRow.objects.using(alias).create(
            business_id=identifier,
            workspace_id=workspace_id,
            kind="CLEANUP",
            subject_id=self.batch.business_id,
            maintenance_id=self.batch.business_id,
            has_maintenance_id=True,
            origin_attempt_id=attempt.business_id,
            has_origin_attempt_id=True,
            requester_service_token_id=self.token.business_id,
            has_requester_service_token_id=True,
            state="QUEUED",
            snapshot_hash=snapshot_hash,
            manifest_hash=manifest_hash,
            validation_key=sha256(("cleanup:" + attempt.business_id).encode()).hexdigest(),
            has_validation_key=True,
            required_capabilities={
                "engineVersion": snapshot["engineVersion"],
                "resourceKeys": [sha256(snapshot["namespace"].encode()).hexdigest()],
            },
            initiator_user_id=origin.initiator_user_id,
            created_at=self.current,
            created_by=actor,
            updated_by=actor,
        )

    def reauthorize(self, existing: JobRow) -> bool:
        """Refresh an eligible outstanding cleanup under the batch's current token."""
        return _reauthorize(self.alias, self.actor, existing, self.token, self.current)


def reconcile_fixture_cleanups(
    alias: str,
    actor: str,
    batch: MaintenanceReceiptRow,
    token: ServiceTokenRow,
    request: BatchRequest,
) -> tuple[int, bool, str | None]:
    """Scan finished attempts in the current workspace.

    The same installation transaction writes the frozen cleanup snapshot, replayable job, and
    authorization handover record.
    """
    workspace_id = batch.workspace_id
    attempts = list(
        AttemptRow.objects.using(alias)
        .filter(workspace_id=workspace_id, phase="FINISHED", business_id__gt=request.cursor)
        .order_by("business_id")[: request.limit + 1]
    )
    jobs = JobRow.objects.using(alias).filter(workspace_id=workspace_id)
    writer = _CleanupBatch(alias, actor, batch, token, database_utc(alias))
    count = 0
    for attempt in attempts[: request.limit]:
        origin = jobs.get(business_id=attempt.job_id)
        cleanup_hash = origin.required_capabilities.get("cleanupSnapshotSha256")
        if (
            origin.kind != "TEST"
            or not cleanup_hash
            or attempt.facts.get("cleanup") in {"SUCCEEDED", "NOT_REQUIRED"}
        ):
            continue
        existing = jobs.filter(
            origin_attempt_id=attempt.business_id, has_origin_attempt_id=True, kind="CLEANUP"
        ).first()
        if existing is not None:
            count += int(writer.reauthorize(existing))
            continue
        writer.create(origin, attempt, cleanup_hash)
        count += 1
    more = len(attempts) > request.limit
    return count, more, attempts[request.limit - 1].business_id if more else None

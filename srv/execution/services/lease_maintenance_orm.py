"""Handle real stop proof and bounded expired reclamation under the installation write lock.

Lease, pool count, run summary, and maintenance receipt commit together.
"""

from datetime import datetime, timedelta
from hashlib import sha256
from typing import Any, cast
from uuid import uuid4

from srv.config.settings import Settings
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.devices.models import RuntimeBindingRow
from srv.execution.models import (
    AttemptRow,
    CaseExecutionRow,
    ClaimReceiptRow,
    JobRow,
    MaintenanceReceiptRow,
    RunRow,
)
from srv.execution.services.capacity_orm import (
    quarantine_attempt_capacity,
    release_attempt_capacity,
)
from srv.execution.services.process_stop import validate_process_stop_claim
from srv.execution.services.results import aggregate
from srv.execution.services.maintenance_receipts_orm import BatchRequest
from srv.execution.services.settlement_orm import (
    finished_fields,
    LeaseSettlement,
    aggregate_job,
    aggregate_run,
    expire_lease,
)
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.reports.models import AttemptUploadRow
from srv.workspaces.models import WorkspaceRow


def _stop_facts(attempt: AttemptRow, facts: dict[str, Any], stopped: bool) -> dict[str, Any]:
    retained = {key: value for key, value in attempt.facts.items() if key != "processStopScope"}
    retained.update({"stopConfirmation": facts, "processStopped": stopped})
    if "processStopScope" in facts:
        retained["processStopScope"] = facts["processStopScope"]
    return retained


def confirm_stop(
    alias: str,
    actor: str,
    binding: RuntimeBindingRow,
    attempt_id: str,
    facts: dict[str, Any],
) -> dict[str, Any]:
    """Accept the current device's original-fence stop fact.

    Unknown state keeps isolation; confirmed stop can release historical capacity and record the
    current domain audit.
    """
    attempt = (
        AttemptRow.objects.using(alias)
        .select_for_update()
        .filter(
            workspace_id=binding.workspace_id,
            runtime_id=binding.runtime_id,
            business_id=attempt_id,
        )
        .first()
    )
    if attempt is None:
        raise Problem(403, "ATTEMPT_FORBIDDEN", "Only the assigned Runtime may confirm stopping")
    if facts["fencingToken"] != attempt.fencing_token:
        raise Problem(409, "STALE_FENCE", "Stop confirmation does not match Attempt")

    stopped = facts["processStopped"]
    runtime = binding.runtime
    validate_process_stop_claim(runtime.capabilities, stopped, facts.get("processStopScope"))
    already_released = attempt.capacity_state == "RELEASED"
    action = "attempt.stop_confirmed" if stopped else "attempt.stop_unknown"
    if already_released and not stopped:
        action = "attempt.stop_unknown_after_release"
    audit_id = record_domain_audit(
        alias,
        actor,
        action,
        attempt_id,
        actor_id=runtime.owner_user_id if runtime.has_owner_user_id else None,
        workspace_id=binding.workspace_id,
    )
    if already_released and not stopped:
        return {"attemptId": attempt_id, "capacityReleased": True, "auditId": audit_id}

    completing = attempt.phase != "FINISHED"
    if stopped:
        release_attempt_capacity(alias, attempt, actor)
    else:
        quarantine_attempt_capacity(alias, attempt, actor)
        if completing:
            attempt.facts = {
                **attempt.facts,
                "business": "UNKNOWN",
                "cleanup": "UNKNOWN",
                "evidence": "INCOMPLETE",
                "errorCode": "WORKER_LOST",
            }
    fields = ["facts", "capacity_state", "updated_by"]
    if completing:
        attempt.phase, attempt.outcome_value, attempt.has_outcome = (
            "FINISHED",
            "INCOMPLETE" if stopped else "ERROR",
            True,
        )
        fields.extend(["phase", "outcome_value", "has_outcome"])
        if not attempt.has_finished_at:
            attempt.finished_at_value, attempt.has_finished_at = database_utc(alias), True
            fields.extend(["finished_at_value", "has_finished_at"])

    # When this confirmation declares no guaranteed scope, recheck must not inherit a stronger
    # earlier declaration; the original business and cleanup results are retained.
    attempt.facts, attempt.updated_by = _stop_facts(attempt, facts, stopped), actor
    attempt.save(using=alias, update_fields=fields)
    if completing:
        workspace = WorkspaceRow.objects.using(alias).get(business_id=binding.workspace_id)
        job = JobRow.objects.using(alias).get(
            workspace_id=binding.workspace_id, business_id=attempt.job_id
        )
        job.state, job.outcome_value, job.has_outcome = "FINISHED", attempt.outcome_value, True
        aggregate_job(alias, actor, workspace, job, attempt)
    return {
        "attemptId": attempt_id,
        "capacityReleased": attempt.capacity_state == "RELEASED",
        "auditId": audit_id,
    }


def _cancel_queued(alias: str, actor: str, job: JobRow) -> None:
    attempts = AttemptRow.objects.using(alias).filter(
        workspace_id=job.workspace_id, job_id=job.business_id, phase="FINISHED"
    )
    history = [
        outcome if present and outcome else "INCOMPLETE"
        for present, outcome in attempts.values_list("has_outcome", "outcome_value")
    ]
    outcome = aggregate([*history, "CANCELLED"])
    changes = finished_fields(outcome, actor)
    JobRow.objects.using(alias).filter(pk=job.pk).update(**changes)
    if job.has_case_execution_id:
        CaseExecutionRow.objects.using(alias).filter(
            workspace_id=job.workspace_id, business_id=job.case_execution_id
        ).update(**changes)


def _cancel_timed_out(
    alias: str, actor: str, workspace: WorkspaceRow, current: datetime, limit: int
) -> tuple[int, bool]:
    runs = RunRow.objects.using(alias).filter(
        workspace_id=workspace.business_id, created_at__lte=current - timedelta(minutes=30)
    )
    jobs = list(
        JobRow.objects.using(alias)
        .select_for_update(skip_locked=True)
        .filter(
            workspace_id=workspace.business_id,
            has_run_id=True,
            run_id__in=runs.values("business_id"),
        )
        .exclude(state="FINISHED")
        .order_by("business_id")[: limit + 1]
    )
    for job in jobs[:limit]:
        run = runs.get(business_id=job.run_id)
        run.state, run.reason_code_value, run.has_reason_code, run.updated_by = (
            "CANCEL_REQUESTED",
            "RUN_TIMEOUT",
            True,
            actor,
        )
        run.save(
            using=alias,
            update_fields=["state", "reason_code_value", "has_reason_code", "updated_by"],
        )
        active = None
        if job.has_active_attempt_id:
            active = (
                AttemptRow.objects.using(alias)
                .filter(workspace_id=job.workspace_id, business_id=job.active_attempt_id_value)
                .exclude(phase="FINISHED")
                .first()
            )
        if active is None:
            _cancel_queued(alias, actor, job)
            aggregate_run(alias, actor, workspace, run)
        else:
            job.state, job.updated_by = "CANCEL_REQUESTED", actor
            job.save(using=alias, update_fields=["state", "updated_by"])
            active.lease_expires_at, active.updated_by = (
                min(active.lease_expires_at, current),
                actor,
            )
            active.save(using=alias, update_fields=["lease_expires_at", "updated_by"])
    return min(len(jobs), limit), len(jobs) > limit


def _reap(
    alias: str, actor: str, settings: Settings, workspace: WorkspaceRow, limit: int
) -> tuple[int, bool]:
    current = database_utc(alias)
    count, more = _cancel_timed_out(alias, actor, workspace, current, limit)
    attempts = list(
        AttemptRow.objects.using(alias)
        .select_for_update(skip_locked=True)
        .filter(workspace_id=workspace.business_id, lease_expires_at__lte=current)
        .exclude(phase="FINISHED")
        .order_by("business_id")[: limit + 1]
    )
    jobs = JobRow.objects.using(alias).filter(workspace_id=workspace.business_id)
    for attempt in attempts[:limit]:
        expire_lease(
            LeaseSettlement(alias, actor, settings, workspace),
            jobs.get(business_id=attempt.job_id),
            attempt,
            current,
        )
        AttemptUploadRow.objects.using(alias).filter(
            workspace_id=workspace.business_id, attempt_id=attempt.business_id, complete=False
        ).update(content=b"", updated_by=actor)
    count += min(len(attempts), limit)
    more |= len(attempts) > limit
    # After retention expires, delete only empty receipts with no linked attempt; an original
    # request ID that once claimed work can still verify historical close proof.
    receipts = ClaimReceiptRow.objects.using(alias).filter(
        workspace_id=workspace.business_id,
        has_attempt_id=False,
        created_at__lt=current - timedelta(hours=24),
    )
    receipt_ids = list(receipts.order_by("created_at", "pk").values_list("pk", flat=True)[:limit])
    receipts.filter(pk__in=receipt_ids).delete()
    return count, more or len(receipt_ids) == limit


def reap_expired(
    alias: str,
    actor: str,
    settings: Settings,
    workspace: WorkspaceRow,
    request: BatchRequest,
) -> dict[str, Any]:
    """Run a new batch only for the current service workspace.

    The same key and digest read the committed result; replay across operations or with changed
    parameters is explicitly rejected.
    """
    if not request.key or len(request.key) > 160:
        raise Problem(400, "IDEMPOTENCY_KEY_REQUIRED", "Bounded idempotency key required")
    request_hash = sha256(
        canonical_bytes(["expired-leases/reap", request.limit, request.cursor])
    ).hexdigest()
    receipts = MaintenanceReceiptRow.objects.using(alias).filter(workspace_id=workspace.business_id)
    previous = receipts.filter(idempotency_key=request.key).first()
    if previous is not None:
        if previous.request_hash != request_hash:
            raise Problem(409, "IDEMPOTENCY_CONFLICT", "Maintenance request changed")
        return cast(dict[str, Any], previous.receipt)

    count, more = _reap(alias, actor, settings, workspace, request.limit)
    identifier = str(uuid4())
    result = {"id": identifier, "status": "FINISHED", "processedCount": count, "hasMore": more}
    receipts.create(
        business_id=identifier,
        workspace_id=workspace.business_id,
        idempotency_key=request.key,
        request_hash=request_hash,
        receipt=result,
        created_by=actor,
        updated_by=actor,
    )
    return result

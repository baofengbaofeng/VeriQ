"""Enqueue and cancel runs in the installation transaction carrying current employee or service authorization.

Persistent receipt and actual capacity rules are reused.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable
from hashlib import sha256
from typing import TYPE_CHECKING, Any, Literal

from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.execution.services.results import aggregate

if TYPE_CHECKING:
    from srv.execution.models import RunRow
    from srv.execution.run_queue_orm import RunQueue
    from srv.workspaces.models import WorkspaceRow


def cancel_workspace_run(alias: str, actor: str, workspace: WorkspaceRow, run: RunRow) -> RunRow:
    """Cancel candidate jobs, recheck active attempts, and summarize the run in the existing authorization transaction.

    Terminal state and notification publish in the same commit.
    """
    from srv.execution.models import AttemptRow, CaseExecutionRow, JobRow
    from srv.notifications.notification_write_orm import record_run_finished

    if run.state == "FINISHED":
        return run
    jobs = (
        JobRow.objects.using(alias)
        .filter(workspace_id=workspace.business_id, has_run_id=True, run_id=run.business_id)
        .exclude(state="FINISHED")
    )
    pending = list(
        jobs.only(
            "business_id",
            "case_execution_id",
            "active_attempt_id_value",
            "has_active_attempt_id",
        )
    )
    attempts = AttemptRow.objects.using(alias).filter(workspace_id=workspace.business_id)
    active_attempts = set(
        attempts.filter(
            business_id__in=[
                job.active_attempt_id for job in pending if job.active_attempt_id is not None
            ],
        )
        .exclude(phase="FINISHED")
        .values_list("job_id", "business_id")
    )
    active_jobs = {
        job.business_id
        for job in pending
        if (job.business_id, job.active_attempt_id) in active_attempts
    }
    jobs.filter(business_id__in=active_jobs).update(state="CANCEL_REQUESTED", updated_by=actor)

    history: dict[str, list[str]] = defaultdict(list)
    for job_id, present, outcome in attempts.filter(
        job_id__in=[job.business_id for job in pending if job.business_id not in active_jobs],
        phase="FINISHED",
    ).values_list("job_id", "has_outcome", "outcome_value"):
        history[job_id].append(outcome if present and outcome else "INCOMPLETE")
    ready: dict[str, list[JobRow]] = defaultdict(list)
    for job in pending:
        if job.business_id not in active_jobs:
            ready[aggregate([*history[job.business_id], "CANCELLED"])].append(job)

    cases = CaseExecutionRow.objects.using(alias).filter(
        workspace_id=workspace.business_id,
        run_id=run.business_id,
    )
    for outcome, queued in ready.items():
        changes = {
            "state": "FINISHED",
            "has_outcome": True,
            "outcome_value": outcome,
            "updated_by": actor,
        }
        jobs.filter(business_id__in=[job.business_id for job in queued]).update(**changes)
        cases.filter(business_id__in=[job.case_execution_id for job in queued]).update(**changes)

    run.updated_by, run.reason_code_value, run.has_reason_code = (
        actor,
        "USER_CANCELLED",
        True,
    )
    fields = ["state", "reason_code_value", "has_reason_code", "updated_by"]
    if active_jobs:
        run.state = "CANCEL_REQUESTED"
    else:
        run.state = "FINISHED"
        run.has_outcome = True
        run.outcome_value = aggregate(
            [
                outcome if present and outcome else "INCOMPLETE"
                for present, outcome in cases.values_list("has_outcome", "outcome_value")
            ]
        )
        fields += ["has_outcome", "outcome_value"]
    run.save(update_fields=fields)
    if run.state == "FINISHED":
        record_run_finished(alias, actor, workspace, run)
    return run


def enqueue_employee_run(queue: RunQueue, key: str, data: dict[str, Any]) -> RunRow:
    """Replay the corresponding run after checking the original employee and full request digest.

    A new request generates the run and test jobs from the current frozen selection.
    """
    fingerprint = sha256(canonical_bytes({"actorId": queue.initiator, "request": data})).hexdigest()
    run = _existing_run(queue.alias, queue.workspace_id, key)
    if run is None:
        return queue.create(data, key, fingerprint)
    if run.request_hash != fingerprint:
        raise Problem(409, "IDEMPOTENCY_CONFLICT", "Run request changed")
    return run


def _existing_run(alias: str, workspace_id: str, key: str) -> RunRow | None:
    from srv.execution.models import RunRow

    return (
        RunRow.objects.using(alias).filter(workspace_id=workspace_id, idempotency_key=key).first()
    )


def _has_overlap(alias: str, workspace_id: str, plan_id: str) -> bool:
    from srv.execution.models import AttemptRow, JobRow, RunRow

    prior = RunRow.objects.using(alias).filter(
        workspace_id=workspace_id, plan_id=plan_id, has_plan_id=True
    )
    if prior.exclude(state="FINISHED").exists():
        return True
    jobs = JobRow.objects.using(alias).filter(
        workspace_id=workspace_id,
        has_run_id=True,
        run_id__in=prior.values("business_id"),
    )
    return (
        AttemptRow.objects.using(alias)
        .filter(workspace_id=workspace_id, job_id__in=jobs.values("business_id"))
        .exclude(capacity_state="RELEASED")
        .exists()
    )


def trigger_workspace_plan(
    queue: RunQueue,
    actor: str,
    key: str,
    input_data: dict[str, Any],
    *,
    authorize_replay: Callable[[RunRow], None] | None = None,
    bind_scope: Callable[[], None] | None = None,
) -> tuple[RunRow, Literal["ENQUEUED", "REUSED", "SKIPPED"]]:
    """Recheck the plan and frozen devices within the existing authorization scope.

    Decide and persist the run by current overlap policy, idempotency key, and capacity.
    """
    from srv.notifications.notification_write_orm import record_run_finished
    from srv.operations.domain_audit_orm import record_domain_audit
    from srv.resources.models import ResourceRow

    plan = queue.plan
    assert plan is not None
    plan_id, workspace_id = plan.business_id, queue.workspace_id
    fingerprint = sha256(
        canonical_bytes({"actor": actor, "planId": plan_id, "input": input_data})
    ).hexdigest()
    existing = _existing_run(queue.alias, workspace_id, key)
    if existing is not None:
        if (
            existing.request_hash != fingerprint
            or not existing.has_plan_id
            or existing.plan_id != plan_id
        ):
            raise Problem(409, "IDEMPOTENCY_CONFLICT", "Trigger input or principal changed")
        if authorize_replay is not None:
            authorize_replay(existing)
        return existing, "REUSED"

    resources = ResourceRow.objects.using(queue.alias).filter(workspace_id=workspace_id)
    selection = plan.selection
    for value in (selection["suiteVersionId"], selection["environmentVersionId"]):
        version = queue.version(value)
        resource = resources.filter(business_id=version.resource_id).first()
        if resource is None:
            raise Problem(404, "RESOURCE_NOT_FOUND", "Resource not found")
        if resource.status == "ARCHIVED":
            raise Problem(409, "RESOURCE_ARCHIVED", "Plan requires an active published resource")
    runtimes = queue.runtimes(selection["runtimeIds"])
    if bind_scope is not None:
        bind_scope()
    if plan.next_sequence >= 2147483646:
        raise Problem(409, "PLAN_SEQUENCE_EXHAUSTED", "Create a new execution plan")
    overlap = _has_overlap(queue.alias, workspace_id, plan_id)
    policy = selection["overlapPolicy"]
    if overlap and policy == "REJECT":
        raise Problem(409, "PLAN_OVERLAP", "Earlier plan execution is unfinished")
    data = {
        name: value
        for name, value in selection.items()
        if name not in {"overlapPolicy", "maxCaseRetries"}
    }
    data.update(maxRetries=selection["maxCaseRetries"], triggerInput=input_data)
    plan.next_sequence += 1
    plan.updated_by = queue.actor
    plan.save(update_fields=["next_sequence", "updated_by"])
    if overlap and policy == "SKIP":
        run = queue.skip(data, key, fingerprint, runtimes[0].location)
    else:
        run = queue.create(data, key, fingerprint, runtimes=runtimes)
    if run.state == "FINISHED":
        record_run_finished(queue.alias, queue.actor, queue.workspace, run)
    record_domain_audit(
        queue.alias,
        queue.actor,
        "execution_plan.triggered",
        run.business_id,
        actor_id=queue.initiator,
        workspace_id=workspace_id,
    )
    return run, "SKIPPED" if run.outcome == "SKIPPED" else "ENQUEUED"

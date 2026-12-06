"""Device execution settlement is bounded by the current attempt and the original job fence.

It writes capacity, case outcomes, run summary, and plan notification uniformly.
"""

from dataclasses import dataclass
from datetime import datetime
from typing import Any

from srv.config.settings import Settings
from srv.execution.models import AttemptRow, CaseExecutionRow, JobRow, RunRow
from srv.execution.services.capacity_orm import (
    quarantine_attempt_capacity,
    release_attempt_capacity,
    reservations_match,
)
from srv.execution.services.results import aggregate
from srv.notifications.notification_write_orm import record_run_transition
from srv.workspaces.models import WorkspaceRow


def finished_fields(outcome: str, actor: str) -> dict[str, Any]:
    """Record the shared terminal state for a job and its case execution."""
    return {
        "state": "FINISHED",
        "has_outcome": True,
        "outcome_value": outcome,
        "updated_by": actor,
    }


def has_execution_record(attempt: AttemptRow) -> bool:
    """Attempts with an activation time, execution source, event, or completion receipt have real activity evidence.

    Reclamation must not misjudge them as never started.
    """
    return (
        attempt.has_activated_at
        or attempt.execution_provenance is not None
        or attempt.last_sequence != 0
        or attempt.has_finish_hash
        or attempt.finish_receipt is not None
    )


def unactivated_lease(job: JobRow, attempt: AttemptRow) -> bool:
    """Treat the claim as unactivated only under two conditions.

    An active attempt with the same fence must still hold capacity and lack any execution or
    completion evidence.
    """
    return (
        job.active_attempt_id == attempt.business_id
        and job.fence == attempt.fencing_token
        and job.state in {"LEASED", "CANCEL_REQUESTED"}
        and attempt.phase == "LEASED"
        and attempt.capacity_state == "HELD"
        and not has_execution_record(attempt)
        and not attempt.has_finished_at
        and not attempt.has_outcome
        and not attempt.facts
    )


def aggregate_run(alias: str, actor: str, workspace: WorkspaceRow, run: RunRow) -> None:
    """Reduce results uniformly after all cases of the current run finish.

    State and the notification audience matching permissions at that time settle in one original
    settlement transaction.
    """
    cases = list(
        CaseExecutionRow.objects.using(alias).filter(
            workspace_id=workspace.business_id, run_id=run.business_id
        )
    )
    if all(case.state == "FINISHED" for case in cases):
        previous = run.state
        run.state, run.outcome_value, run.has_outcome, run.updated_by = (
            "FINISHED",
            aggregate([case.outcome or "INCOMPLETE" for case in cases]),
            True,
            actor,
        )
        run.save(using=alias, update_fields=["state", "outcome_value", "has_outcome", "updated_by"])
        record_run_transition(alias, actor, workspace, run, previous)


def aggregate_job(
    alias: str, actor: str, workspace: WorkspaceRow, job: JobRow, attempt: AttemptRow
) -> None:
    """Reduce the case using the job and workspace attempt history.

    A case that once had a non-passing result is marked unstable only when a retry passes.
    """
    if job.has_case_execution_id:
        execution = CaseExecutionRow.objects.using(alias).get(
            workspace_id=workspace.business_id, business_id=job.case_execution_id
        )
        outcome = attempt.outcome
        if outcome == "PASSED" and (
            AttemptRow.objects.using(alias)
            .filter(
                workspace_id=workspace.business_id,
                job_id=job.business_id,
                attempt_no__lt=attempt.attempt_no,
            )
            .exclude(has_outcome=True, outcome_value="PASSED")
            .exists()
        ):
            outcome = "UNSTABLE"
        execution.state, execution.outcome_value, execution.has_outcome, execution.updated_by = (
            "FINISHED",
            outcome or "",
            outcome is not None,
            actor,
        )
        execution.save(
            using=alias, update_fields=["state", "outcome_value", "has_outcome", "updated_by"]
        )
        job.outcome_value, job.has_outcome = execution.outcome_value, execution.has_outcome
    job.updated_by = actor
    job.save(using=alias, update_fields=["state", "outcome_value", "has_outcome", "updated_by"])
    if job.has_run_id:
        run = RunRow.objects.using(alias).get(
            workspace_id=workspace.business_id, business_id=job.run_id
        )
        aggregate_run(alias, actor, workspace, run)


@dataclass(frozen=True)
class LeaseSettlement:
    """Keep expiration and capacity writes on the authorized installation and workspace."""

    alias: str
    actor: str
    settings: Settings
    workspace: WorkspaceRow


def expire_lease(
    scope: LeaseSettlement,
    job: JobRow,
    attempt: AttemptRow,
    current: datetime,
) -> bool:
    """Release an expired attempt only when it is unactivated and the capacity ledger is consistent.

    Otherwise keep physical isolation and end the current fence's logical job.
    """
    alias, actor = scope.alias, scope.actor
    unactivated = unactivated_lease(job, attempt) and reservations_match(
        alias, scope.settings, job, attempt, "HELD"
    )
    attempt.phase, attempt.outcome_value, attempt.has_outcome = "FINISHED", "ERROR", True
    if not attempt.has_finished_at:
        attempt.finished_at_value, attempt.has_finished_at = current, True
    attempt.facts = {
        "business": "UNKNOWN",
        "cleanup": "NOT_REQUIRED" if unactivated else "UNKNOWN",
        "evidence": "INCOMPLETE",
        "errorCode": "UNACTIVATED_CLAIM_CLOSED" if unactivated else "WORKER_LOST",
    }
    if unactivated:
        release_attempt_capacity(alias, attempt, actor)
    else:
        quarantine_attempt_capacity(alias, attempt, actor)
    attempt.updated_by = actor
    attempt.save(
        using=alias,
        update_fields=[
            "phase",
            "outcome_value",
            "has_outcome",
            "finished_at_value",
            "has_finished_at",
            "facts",
            "capacity_state",
            "updated_by",
        ],
    )
    if job.active_attempt_id == attempt.business_id and job.fence == attempt.fencing_token:
        job.state, job.outcome_value, job.has_outcome = "FINISHED", "ERROR", True
        aggregate_job(alias, actor, scope.workspace, job, attempt)
    return unactivated

"""Agent background follow batches claim tasks in the current MySQL transaction.

They advance state by authorized run facts and record audits.
"""

from datetime import datetime, timedelta

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.accounts.models import EmployeeRow
from srv.agent.models import AgentSessionRow, AgentTaskRow
from srv.ai.models import AiGenerationRow
from srv.core.problem import Problem
from srv.execution.models import RunRow
from srv.operations.audit_context import audit_actor
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.persistence.optional_values import ABSENT_TIME
from srv.workspaces.services.access_orm import member_workspaces, workspace_actor

_CHECK_DELAY = timedelta(seconds=3)
_ANALYSIS_DEADLINE = timedelta(seconds=90)


def save_task_progress(alias: str, task: AgentTaskRow, *, with_analysis: bool = False) -> None:
    """Save the new state, retry deadline and error under the worker's current audit actor."""
    columns = [
        "state",
        "next_check_at",
        "has_next_check_at",
        "error_code_value",
        "has_error_code",
        "updated_by",
    ]
    if with_analysis:
        columns.append("analysis")
    task.updated_by = audit_actor()
    task.save(using=alias, update_fields=columns)


def _current_run(alias: str, owner: AgentSessionRow, run_id: str) -> RunRow | None:
    """Background tasks reuse the original employee's current workspace view permission and valid session.

    Archived sessions no longer produce run or model requests.
    """
    if (
        owner.archived
        or not EmployeeRow.objects.using(alias)
        .filter(business_id=owner.user_id, disabled=False)
        .exists()
    ):
        return None
    workspace = (
        member_workspaces(alias, owner.user_id).filter(business_id=owner.workspace_id).first()
    )
    if workspace is None:
        return None
    try:
        Authorization.require(
            workspace_actor(owner.user_id, workspace),
            WorkspaceScope(owner.workspace_id),
            Permission.VIEW,
        )
    except Problem:
        return None
    return (
        RunRow.objects.using(alias)
        .filter(workspace_id=owner.workspace_id, business_id=run_id)
        .only("state")
        .first()
    )


def _refresh_task(
    alias: str,
    owner: AgentSessionRow | None,
    task: AgentTaskRow,
    observed: datetime,
    analyze: bool,
) -> tuple[str, datetime | None, str | None]:
    """Expired analysis seals existing reservations.

    Other tasks complete only when their final run is readable; if the budget window is insufficient,
    they wait for the next batch.
    """
    if task.state == "ANALYZING" and task.has_analysis_attempt_id:
        if owner is not None:
            AiGenerationRow.objects.using(alias).filter(
                business_id=task.analysis_attempt_id,
                workspace_id=owner.workspace_id,
                actor_id=owner.user_id,
                status="RUNNING",
            ).update(status="FAILED", updated_by=audit_actor())
        return "COMPLETED", None, "AGENT_ANALYSIS_EXPIRED"
    run = _current_run(alias, owner, task.run_id) if owner is not None else None
    if run is None:
        return "FAILED", None, "AGENT_TASK_UNAVAILABLE"
    if run.state == "FINISHED":
        if not task.analysis_requested:
            return "COMPLETED", None, task.error_code
        if analyze:
            return "ANALYZING", observed + _ANALYSIS_DEADLINE, task.error_code
    return "FOLLOWING", observed + _CHECK_DELAY, task.error_code


def take_due(alias: str, analysis_slots: int) -> tuple[int, list[tuple[str, datetime]]]:
    """Lock bounded pending tasks in stable order and commit state with the domain audit.

    Hand out analysis claims with a deadline afterward.
    """
    observed = database_utc(alias)
    tasks = list(
        AgentTaskRow.objects.using(alias)
        .filter(has_next_check_at=True, next_check_at__lte=observed)
        .order_by("next_check_at", "business_id")
        .select_for_update(skip_locked=True)[:16]
    )
    claimed: list[tuple[str, datetime]] = []
    for task in tasks:
        owner = (
            AgentSessionRow.objects.using(alias)
            .filter(business_id=task.session_id)
            .only("user_id", "workspace_id", "archived")
            .first()
        )
        previous = task.state
        task.state, next_check_at, error_code = _refresh_task(
            alias, owner, task, observed, len(claimed) < analysis_slots
        )
        task.error_code_value, task.has_error_code = (
            error_code or "",
            error_code is not None,
        )
        task.next_check_at, task.has_next_check_at = (
            next_check_at or ABSENT_TIME,
            next_check_at is not None,
        )
        save_task_progress(alias, task)
        if task.state != previous:
            outcome = "failed" if error_code else task.state.lower()
            record_domain_audit(
                alias,
                audit_actor(),
                f"agent.task_worker_{outcome}",
                task.business_id,
                actor_id=owner.user_id if owner else None,
                workspace_id=owner.workspace_id if owner else None,
            )
        if task.state == "ANALYZING" and next_check_at is not None:
            claimed.append((task.business_id, next_check_at))
    return len(tasks), claimed

"""Write background follow tasks scoped by the original private session and request identity."""

from dataclasses import dataclass
from uuid import uuid4

from django.db.models import Count, Q, QuerySet

from srv.agent.models import AgentSessionRow, AgentTaskRow
from srv.agent.services.agent_tasks import (
    ACTIVE_TASK_STATES,
    MAX_ACTIVE_TASKS_PER_USER,
    MAX_ACTIVE_TASKS_PER_WORKSPACE,
)
from srv.core.problem import Problem
from srv.execution.models import RunRow
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.persistence.optional_values import ABSENT_TIME


def _require_capacity(alias: str, session: AgentSessionRow, active: QuerySet[AgentTaskRow]) -> None:
    sessions = AgentSessionRow.objects.using(alias).filter(workspace_id=session.workspace_id)
    counts = active.filter(session_id__in=sessions.values("business_id")).aggregate(
        workspace=Count("id"),
        employee=Count(
            "id",
            filter=Q(session_id__in=sessions.filter(user_id=session.user_id).values("business_id")),
        ),
    )
    if (
        counts["workspace"] >= MAX_ACTIVE_TASKS_PER_WORKSPACE
        or counts["employee"] >= MAX_ACTIVE_TASKS_PER_USER
    ):
        raise Problem(429, "AGENT_TASK_LIMIT", "Too many active background tasks")


@dataclass(frozen=True)
class FollowRequest:
    """The request identity, follow mode and explicit analysis choice."""

    request_id: str
    mode: str
    analyze: bool


def create_follow_task(
    alias: str,
    actor: str,
    session: AgentSessionRow,
    run: RunRow,
    follow: FollowRequest,
) -> AgentTaskRow:
    """Register an authorized same-workspace run, checking request identity and task concurrency limits."""
    workspace_id = session.workspace_id
    tasks = AgentTaskRow.objects.using(alias)
    owned_tasks = tasks.filter(session_id=session.business_id)
    existing = owned_tasks.filter(request_id=follow.request_id, mode=follow.mode).first()
    if existing is not None:
        if existing.run_id != run.business_id or existing.analysis_requested != follow.analyze:
            raise Problem(
                409, "IDEMPOTENCY_CONFLICT", "This request ID already follows a different Run"
            )
        return existing
    active = tasks.filter(state__in=ACTIVE_TASK_STATES)
    if active.filter(session_id=session.business_id, run_id=run.business_id).exists():
        raise Problem(
            409, "AGENT_TASK_ALREADY_FOLLOWING", "This session is already following the Run"
        )
    terminal = run.state == "FINISHED" and not follow.analyze
    if not terminal:
        _require_capacity(alias, session, active)
    observed = database_utc(alias)
    task = tasks.create(
        business_id=str(uuid4()),
        session_id=session.business_id,
        run_id=run.business_id,
        request_id=follow.request_id,
        mode=follow.mode,
        state="COMPLETED" if terminal else "QUEUED",
        created_at=observed,
        next_check_at=ABSENT_TIME if terminal else observed,
        has_next_check_at=not terminal,
        analysis_requested=follow.analyze,
        created_by=actor,
        updated_by=actor,
    )

    record_domain_audit(
        alias,
        actor,
        "agent.task_created",
        task.business_id,
        actor_id=session.user_id,
        workspace_id=workspace_id,
    )
    return task

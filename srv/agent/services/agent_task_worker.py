"""Agent 后台跟踪批次在当前 MySQL 事务中认领任务，按授权运行事实推进状态并记录审计。"""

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


def _current_run(alias: str, owner: AgentSessionRow, run_id: str) -> RunRow | None:
    """后台任务沿用原员工的当前工作区查看权限和有效会话，归档会话不再产生运行或模型请求。"""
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
    """过期分析封存已有预留，其他任务仅在有权读取终态运行时完成，预算窗口不足时留待下一批。"""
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
    """按稳定顺序锁定有界待处理任务，将状态与领域审计一并提交，再交出有截止时间的分析领取。"""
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
        task.updated_by = audit_actor()
        task.save(
            using=alias,
            update_fields=[
                "state",
                "next_check_at",
                "has_next_check_at",
                "error_code_value",
                "has_error_code",
                "updated_by",
            ],
        )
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

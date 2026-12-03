"""在领域事务内写入通知事件、即时受众和收件箱版本，使其他节点只读取与已提交业务相符的状态。"""

from collections.abc import Iterable
from datetime import datetime, timedelta
from typing import Any
from uuid import uuid4

from django.db.models import F
from django.db.models.functions import Now

from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.role_policy import RolePolicy
from srv.execution.models import ExecutionPlanRow, RunRow
from srv.notifications.models import InboxRow, NotificationEventRow, NotificationRow
from srv.persistence.django_orm import database_utc
from srv.workspaces.models import MemberRow, WorkspaceRow


def invalidate_member_inbox(alias: str, actor: str, user_id: str) -> None:
    """在业务事务内推进相关成员已存在的收件箱版本，通知其他节点的订阅者重新读取当前可见范围。"""
    InboxRow.objects.using(alias).filter(user_id=user_id).update(
        revision=F("revision") + 1, updated_by=actor
    )


def publish_immediate_notification(
    alias: str,
    actor: str,
    workspace_id: str,
    kind: str,
    subject_id: str,
    payload: dict[str, Any],
    recipients: Iterable[str],
) -> None:
    """调用方持有安装锁时登记新事件、当时的受众以及各自的通知序号，重复同一来源时复用已有记录。"""
    events = NotificationEventRow.objects.using(alias)
    if events.filter(workspace_id=workspace_id, kind=kind, subject_id=subject_id).exists():
        return
    occurred_at: datetime = (
        WorkspaceRow.objects.using(alias)
        .filter(business_id=workspace_id)
        .annotate(observed=Now())
        .values_list("observed", flat=True)
        .get()
    )
    event_id = str(uuid4())
    events.create(
        business_id=event_id,
        workspace_id=workspace_id,
        kind=kind,
        subject_id=subject_id,
        occurred_at=occurred_at,
        payload=payload,
        created_by=actor,
        updated_by=actor,
    )
    user_ids = sorted(set(recipients))
    if not user_ids:
        return
    states = InboxRow.objects.using(alias)
    audience = states.filter(user_id__in=user_ids)
    sequences = dict(
        audience.select_for_update().order_by("user_id").values_list("user_id", "sequence")
    )
    states.bulk_create(
        [
            InboxRow(user_id=user_id, sequence=0, revision=0, created_by=actor, updated_by=actor)
            for user_id in user_ids
            if user_id not in sequences
        ],
        batch_size=500,
    )
    NotificationRow.objects.using(alias).bulk_create(
        [
            NotificationRow(
                business_id=str(uuid4()),
                event_id=event_id,
                user_id=user_id,
                sequence=sequences.get(user_id, 0) + 1,
                has_sequence=True,
                deliver_at=occurred_at,
                created_by=actor,
                updated_by=actor,
            )
            for user_id in user_ids
        ],
        batch_size=500,
    )
    audience.update(sequence=F("sequence") + 1, revision=F("revision") + 1, updated_by=actor)


def record_agent_reply(
    alias: str,
    actor: str,
    workspace_id: str,
    employee_id: str,
    session_id: str,
    turn_id: str,
    reply: str | None,
) -> None:
    """将已结算回复登记为私人待投递事件，使用数据库 UTC 留出客户端确认已看到回复的时间。"""
    if not reply:
        return
    events = NotificationEventRow.objects.using(alias)
    if events.filter(workspace_id=workspace_id, kind="AGENT_REPLY", subject_id=turn_id).exists():
        return
    event = events.create(
        business_id=str(uuid4()),
        workspace_id=workspace_id,
        kind="AGENT_REPLY",
        subject_id=turn_id,
        occurred_at=database_utc(alias),
        payload={
            "sessionId": session_id,
            "preview": " ".join(reply[:480].split())[:120],
        },
        created_by=actor,
        updated_by=actor,
    )
    NotificationRow.objects.using(alias).create(
        business_id=str(uuid4()),
        event_id=event.business_id,
        user_id=employee_id,
        deliver_at=event.occurred_at + timedelta(seconds=2),
        sequence=0,
        has_sequence=False,
        created_by=actor,
        updated_by=actor,
    )


def record_run_finished(alias: str, actor: str, workspace: WorkspaceRow, run: RunRow) -> None:
    """计划运行的终态随当时具有查看权限的接收范围一起提交，通知内容保留已归约的运行结论。"""
    _record_run_event(alias, actor, workspace, run, "RUN_FINISHED")


def record_run_transition(
    alias: str, actor: str, workspace: WorkspaceRow, run: RunRow, previous: str
) -> None:
    """计划首次领取和到达终态时写入对应通知，业务状态与当时的接收范围通过同一 MySQL 事务落账。"""
    if previous == run.state:
        return
    if run.state == "RUNNING" and previous == "QUEUED":
        _record_run_event(alias, actor, workspace, run, "RUN_STARTED")
    elif run.state == "FINISHED":
        record_run_finished(alias, actor, workspace, run)


def _record_run_event(
    alias: str, actor: str, workspace: WorkspaceRow, run: RunRow, kind: str
) -> None:
    if not run.has_plan_id:
        return
    plan_name = (
        ExecutionPlanRow.objects.using(alias)
        .filter(workspace_id=workspace.business_id, business_id=run.plan_id)
        .values_list("name", flat=True)
        .first()
    )
    if plan_name is None:
        return
    roles = [
        role
        for role, grants in RolePolicy.load(workspace.role_policy).by_role.items()
        if Permission.VIEW in grants
    ]
    recipients = (
        MemberRow.objects.using(alias)
        .filter(
            workspace_id=workspace.business_id,
            status="ACTIVE",
            role__in=roles,
            user__disabled=False,
        )
        .values_list("user_id", flat=True)
    )
    publish_immediate_notification(
        alias,
        actor,
        workspace.business_id,
        kind,
        run.business_id,
        {"planName": plan_name, "outcome": run.outcome if kind == "RUN_FINISHED" else None},
        recipients,
    )

"""在领域事务内写即时通知与收件箱版本。"""

from collections.abc import Iterable
from datetime import datetime
from typing import Any
from uuid import uuid4

from django.db.models import F
from django.db.models.functions import Now
from rest_framework.request import Request

from .auth.authorization import Permission
from .auth.role_policy import RolePolicy
from .control_orm import (
    ExecutionPlanRow,
    InboxRow,
    MemberRow,
    NotificationEventRow,
    NotificationRow,
    RunRow,
    WorkspaceRow,
)
from .native_control import native_state


def publish_immediate_notification(
    request: Request,
    workspace_id: str,
    kind: str,
    subject_id: str,
    payload: dict[str, Any],
    recipients: Iterable[str],
) -> None:
    """调用方持有安装锁。事件、受众和每个受众的序号一并提交。"""
    state = native_state(request)
    alias, actor = state.alias, state.actor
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


def record_run_finished(request: Request, workspace: WorkspaceRow, run: RunRow) -> None:
    """计划运行的终态和当时具有查看权限的接收范围一起提交。"""
    if not run.has_plan_id:
        return
    alias = native_state(request).alias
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
        request,
        workspace.business_id,
        "RUN_FINISHED",
        run.business_id,
        {"planName": plan_name, "outcome": run.outcome},
        recipients,
    )

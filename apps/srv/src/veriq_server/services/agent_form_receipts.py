"""来自私有轮次的表单请求在验证员工、空间与领域权限后随业务事务保存精简回执，普通请求不关联对话。"""

import re
from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import WorkspaceScope
from ..db import AgentFormReceipt, AgentSession, AgentTurn, User
from ..service import Problem, now, stamp
from .agent_capabilities import authorize_workspace_form

FORM_ORIGIN_HEADER = "X-VeriQ-Agent-Form"
MAX_TURN_FORM_RECEIPTS = 10
_UUID = re.compile(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}")


async def record_form_receipt(
    session: AsyncSession,
    origin: str | None,
    user: User,
    workspace_id: str,
    *,
    action: str,
    target_id: str,
    capability: str,
    revision: int | None = None,
) -> None:
    """确认当前员工拥有活跃会话和准确的已保存表单，将业务事实记录在调用方现有的写事务中。"""
    if origin is None:
        return
    if not _UUID.fullmatch(origin):
        raise Problem(404, "AGENT_FORM_NOT_FOUND", "Workspace form not found")
    source = await session.scalar(
        select(AgentTurn.id)
        .join(AgentSession, AgentTurn.session_id == AgentSession.id)
        .where(
            AgentTurn.id == origin.lower(),
            AgentTurn.status == "COMPLETED",
            AgentTurn.workspace_capability == capability,
            AgentSession.workspace_id == workspace_id,
            AgentSession.user_id == user.id,
            AgentSession.archived.is_(False),
        )
        .with_for_update()
    )
    if source is None:
        raise Problem(404, "AGENT_FORM_NOT_FOUND", "Workspace form not found")
    await authorize_workspace_form(
        session, WorkspaceScope(workspace_id), user, capability, opening=True
    )
    session.add(
        AgentFormReceipt(
            id=str(uuid4()),
            turn_id=source,
            action=action,
            target_id=target_id,
            revision=revision,
            created_at=now(),
        )
    )


async def list_form_receipts(
    session: AsyncSession,
    scope: WorkspaceScope,
    user: User,
    turn: AgentTurn,
    *,
    for_model: bool = False,
) -> list[dict[str, Any]]:
    """调用方须先验证会话归属，此处再次检查当前领域权限，仅返回已完成表单轮次的有限条近期回执并按时间正序排列。"""
    capability = turn.workspace_capability
    if turn.status != "COMPLETED" or not capability:
        return []
    try:
        await authorize_workspace_form(session, scope, user, capability, opening=False)
    except Problem:
        return []
    rows = (
        await session.scalars(
            select(AgentFormReceipt)
            .where(AgentFormReceipt.turn_id == turn.id)
            .order_by(AgentFormReceipt.created_at.desc(), AgentFormReceipt.id.desc())
            .limit(3 if for_model else MAX_TURN_FORM_RECEIPTS)
        )
    ).all()

    return [
        form_receipt_dto(
            row.id,
            row.action,
            row.target_id,
            row.revision,
            row.created_at,
            capability,
            for_model=for_model,
        )
        for row in reversed(rows)
    ]


def form_receipt_dto(
    identifier: str,
    action: str,
    target_id: str,
    revision: int | None,
    created_at: datetime,
    capability: str,
    *,
    for_model: bool = False,
) -> dict[str, Any]:
    item: dict[str, Any] = {
        "action": action,
        "capability": capability,
        "createdAt": stamp(created_at),
    }
    if not for_model:
        item["id"] = identifier
    if not for_model or capability in {"ENVIRONMENT", "FIXTURE", "HTTP_DATASET"}:
        item["targetId"] = target_id
        if revision is not None:
            item["revision"] = revision
    return item

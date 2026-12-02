"""REST 和 MCP 共享执行计划及设备查询，在工作区授权范围内由后端完成筛选和分页。"""

from collections.abc import Sequence
from typing import Any

from sqlalchemy import case, false, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import Actor, Permission
from ..db import ExecutionPlan, Runtime, RuntimeBinding, RuntimeGrant, User
from ..pagination import Page
from ..service import now
from .agent_context import safe_plan
from .execution_plan import plan_dto
from .runtime import RUNTIME_ONLINE_WINDOW, RuntimeService, runtime_status

RUNTIME_STATUSES = {"PENDING", "ONLINE", "OFFLINE", "REVOKED"}


def execution_plan_summary(plan: ExecutionPlan) -> dict[str, Any]:
    """在供操作者选择的计划摘要中加入计划标识和归档状态，执行选择投影排除变量及未登记字段。"""
    return {"planId": plan.id, "archived": plan.archived, **safe_plan(plan)}


async def list_execution_plans(
    session: AsyncSession,
    workspace_id: str,
    page: Page,
    *,
    archived: bool | None = None,
    name: str | None = None,
    summary: bool = False,
) -> dict[str, Any]:
    """先按已授权工作区、归档状态和精确名称限定计划，再按稳定标识分页并根据调用界面选择响应投影。"""
    query = select(ExecutionPlan).where(ExecutionPlan.workspace_id == workspace_id)
    if archived is not None:
        query = query.where(ExecutionPlan.archived.is_(archived))
    if name is not None:
        query = query.where(ExecutionPlan.name == name)
    policy = ExecutionPlan.selection["overlapPolicy"].as_string()
    rows, total = await page.rows(
        session,
        query.order_by(ExecutionPlan.id),
        ExecutionPlan.name,
        ExecutionPlan.revision,
        policy,
        case({"QUEUE": "排队", "SKIP": "跳过", "REJECT": "拒绝"}, value=policy),
        case((ExecutionPlan.archived, "归档 Archived"), else_="启用 Active"),
    )
    dto = execution_plan_summary if summary else plan_dto
    return page.result([dto(plan) for (plan,) in rows], total)


async def list_runtimes(
    session: AsyncSession,
    user: User,
    member: Actor,
    page: Page,
    *,
    excluded: Sequence[str] = (),
    summary: bool = False,
) -> dict[str, Any]:
    """先按绑定范围、所有权、共享状态或员工授予筛选设备，按同一观察时刻处理在线状态后分页。"""
    workspace_id = member.workspace_id
    grants = select(RuntimeGrant.runtime_id).where(
        RuntimeGrant.workspace_id == workspace_id, RuntimeGrant.user_id == user.id
    )
    service_owned = (
        Runtime.has_owner_service_account_id.is_(True)
        if member.allows(Permission.MANAGE_WORKSPACE)
        else false()
    )
    query = (
        select(Runtime, RuntimeBinding)
        .join(RuntimeBinding, RuntimeBinding.runtime_id == Runtime.id)
        .where(
            RuntimeBinding.workspace_id == workspace_id,
            or_(
                service_owned,
                (Runtime.has_owner_user_id.is_(True) & (Runtime.owner_user_id_value == user.id)),
                RuntimeBinding.shared_with_workspace.is_(True),
                Runtime.id.in_(grants),
            ),
        )
    )
    observed = now()
    if excluded:
        status = case(
            (Runtime.trust_status == "REVOKED", "REVOKED"),
            (Runtime.last_seen_at > observed - RUNTIME_ONLINE_WINDOW, "ONLINE"),
            else_="OFFLINE",
        )
        query = query.where(status.not_in(excluded))
    rows, total = await page.rows(
        session,
        query.order_by(Runtime.id),
        Runtime.id,
        Runtime.name,
        Runtime.location,
        Runtime.trust_status,
    )
    if summary:
        return page.result(
            [
                {
                    "id": runtime.id,
                    "name": runtime.name,
                    "location": runtime.location,
                    "status": runtime_status(runtime, observed),
                    "browsers": runtime.capabilities.get("browsers", []),
                    "allowCredentialDelivery": (
                        binding.active
                        and binding.allow_credential_delivery
                        and runtime.trust_status == "MANAGED"
                    ),
                }
                for runtime, binding in rows
            ],
            total,
        )
    service = RuntimeService(session)
    return page.result(
        [await service.dto(runtime, binding, user, observed=observed) for runtime, binding in rows],
        total,
    )

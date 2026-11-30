"""在草案预览和提交时复核已发布资产、计划修订、角色及授权设备，防止重复执行沿用失效选择。"""

from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import WorkspaceScope
from ..db import ExecutionPlan, ResourceVersion, User
from ..repositories.resource import ResourceRepository
from ..service import Problem
from .agent_context import safe_plan
from .execution_plan import ExecutionPlanService
from .runtime import RuntimeService
from .runs import selected_axes


def invalid_selection() -> Problem:
    """向调用方返回统一的选择校验错误，复核授权候选时避免向模型暴露员工当前无权访问的资源版本或执行设备是否存在。"""
    return Problem(
        422,
        "AGENT_SELECTION_INVALID",
        "Choose published assets, roles and Runtimes from the available list",
    )


def check_selection(
    selection: dict[str, Any] | None,
    assets: dict[str, dict[str, Any]],
    runtimes: dict[str, dict[str, Any]],
) -> None:
    """逐项匹配环境角色、发布类型、设备位置和浏览器能力，标识合法但未在本次授权候选中出现时同样拒绝。"""
    if not isinstance(selection, dict):
        raise invalid_selection()
    env = assets.get(selection["environmentVersionId"], {})
    if env.get("kind") != "ENVIRONMENT" or not set(selection["roleKeys"]) <= set(env["roleKeys"]):
        raise invalid_selection()
    if (
        "suiteVersionId" in selection
        and assets.get(selection["suiteVersionId"], {}).get("kind") != "SUITE"
    ):
        raise invalid_selection()
    if any(
        assets.get(cid, {}).get("kind") != "CASE" for cid in selection.get("caseVersionIds", [])
    ):
        raise invalid_selection()
    devices = [runtimes[rid] for rid in selection["runtimeIds"] if rid in runtimes]
    if len(devices) != len(selection["runtimeIds"]) or len({d["location"] for d in devices}) != 1:
        raise invalid_selection()
    if (
        selection.get("executionLocation")
        and selection["executionLocation"] != devices[0]["location"]
    ):
        raise invalid_selection()
    if not set(selection["browsers"]) <= {b for d in devices for b in d["browsers"]}:
        raise invalid_selection()


async def _require_workload(
    s: AsyncSession,
    scope: WorkspaceScope,
    selection: dict[str, Any],
    variants: list[dict[str, Any]],
) -> None:
    """按不可变用例版本取角色键并逐条交叉匹配，不把不同套件条目的角色与浏览器拼成一个并不存在的可运行组合。"""
    ids = {v["versionId"] for v in variants}
    query = select(
        ResourceVersion.id, ResourceVersion.document_json["document"]["roleKey"].as_string()
    ).where(
        ResourceVersion.workspace_id == scope.workspace_id,
        ResourceVersion.kind == "CASE",
        ResourceVersion.id.in_(ids),
    )
    roles = dict((await s.execute(query)).tuples().all())
    for variant in variants:
        role = roles.get(variant["versionId"])
        if role and all(selected_axes(variant, role, selection)):
            return
    raise Problem(
        422,
        "AGENT_NO_MATCHING_CASE",
        "No published case matches this role and browser combination. Choose a different role, browser or suite.",
    )


async def current_selection(
    s: AsyncSession, scope: WorkspaceScope, user: User, proposal: dict[str, Any]
) -> ExecutionPlan | None:
    """重新解析确认所用的确切版本并读取服务端变量，套件和环境归档、计划修订变化或撤销设备授权都阻止执行。"""
    plan = None
    if "planId" in proposal:
        plan = await ExecutionPlanService(s, user).get(scope.workspace_id, proposal["planId"])
        revision = (
            proposal["plan"]["revision"]
            if proposal["type"] == "SAVE_PLAN"
            else proposal["planRevision"]
        )
        if plan.archived or plan.revision != revision:
            raise Problem(
                409,
                "PLAN_REVISION_CONFLICT",
                "Review the latest active plan revision before confirming",
            )
    selection = proposal.get("plan") or proposal.get("selection")
    if not selection:
        if plan is None:
            raise invalid_selection()
        selection = safe_plan(plan)
    repo = ResourceRepository(s, scope)
    assets = {}
    ids = [selection["environmentVersionId"], *selection.get("caseVersionIds", [])]
    if "suiteVersionId" in selection:
        ids.append(selection["suiteVersionId"])
    variants = [{"versionId": cid} for cid in selection.get("caseVersionIds", [])]
    for vid in ids:
        version = await repo.version(vid)
        if (await repo.resource(version.resource_id)).status == "ARCHIVED":
            raise Problem(409, "RESOURCE_ARCHIVED", "A selected published resource was archived")
        roles = (
            version.document_json["document"].get("roles", [])
            if version.kind == "ENVIRONMENT"
            else []
        )
        if version.kind == "SUITE":
            variants = version.document_json["document"]["cases"]
        assets[vid] = {"kind": version.kind, "roleKeys": [r["roleKey"] for r in roles]}
    devices = {}
    for rid in selection["runtimeIds"]:
        runtime = await RuntimeService(s).require_dispatch(user, scope.workspace_id, rid)
        devices[rid] = {
            "location": runtime.location,
            "browsers": runtime.capabilities.get("browsers", []),
        }
    check_selection(selection, assets, devices)
    await _require_workload(s, scope, selection, variants)
    return plan

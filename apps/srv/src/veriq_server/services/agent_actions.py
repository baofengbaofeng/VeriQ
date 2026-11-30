"""将模型返回的有限选择转换为员工可审阅的公开提议；在确认事务里按冻结修订重新取数并调用现有业务服务。"""

from typing import Any

from jsonschema import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import Permission, WorkspaceScope
from ..db import AgentSession, AgentTurn, User
from ..service import Problem
from ..settings import Settings
from ..validation import validate_api
from .agent_selection import check_selection, current_selection, invalid_selection
from .agent_context import safe_plan
from .agent_resource_batch import RESOURCE_BATCH_ACTION, save_resource_batch
from .agent_resource_drafts import RESOURCE_ACTION, save_resource_draft
from .agent_resource_lifecycle import (
    RESOURCE_LIFECYCLE_ACTIONS,
    apply_resource_lifecycle,
    authorize_resource_lifecycle,
)
from .agent_run_operations import RUN_ACTIONS, apply_run_operation
from .agent_tasks import follow_run
from .execution_plan import ExecutionPlanService, TriggerService
from .runs import RunService
from .workspace import WorkspaceRepository


async def proposal_preview(
    s: AsyncSession, scope: WorkspaceScope, user: User, value: Any, context: dict[str, Any]
) -> dict[str, Any]:
    """以调用前送出的真实基准补全差量字段，只允许模型指出所需变更，回显原配置与完整提议均由控制面构造。"""
    if not isinstance(value, dict) or "previousPlan" in value:
        raise invalid_selection()
    proposal = dict(value)
    base = None
    kind = proposal.get("type")
    if "planId" in proposal:
        offered = next((p for p in context["plans"] if p["id"] == proposal["planId"]), None)
        if offered is None:
            raise invalid_selection()
        row = await ExecutionPlanService(s, user).get(scope.workspace_id, proposal["planId"])
        if row.archived or row.revision != offered["revision"]:
            raise Problem(409, "PLAN_REVISION_CONFLICT", "Review the current active plan revision")
        base = safe_plan(row)
        # 在合并前比较模型所选修订与实际发给模型的修订；不能把一个陈旧或缺少修订的增量自动升级。
        if kind == "SAVE_PLAN":
            patch = proposal.get("plan")
            if not isinstance(patch, dict) or patch.get("revision") != base["revision"]:
                raise invalid_selection()
            # 当模型回传完整表单时，脱敏占位同样表示基准值；实际合并须保留未曾交给供应商的原有配置。
            changes = {k: v for k, v in patch.items() if v != offered.get(k)}
            proposal.update(plan={**base, **changes}, previousPlan=base)
        elif proposal.get("planRevision") != base["revision"]:
            raise invalid_selection()
        elif kind == "RUN_ONCE":
            patch = proposal.get("selection")
            if not isinstance(patch, dict):
                raise invalid_selection()
            base_selection = {
                k: v
                for k, v in base.items()
                if k not in {"name", "revision", "overlapPolicy", "maxCaseRetries"}
            }
            if "caseVersionIds" in patch:
                base_selection.pop("suiteVersionId")
            proposal["selection"] = {
                **base_selection,
                "maxRetries": base["maxCaseRetries"],
                **patch,
            }
    try:
        validate_api("AgentProposal", proposal)
        if kind == "RUN_ONCE":
            validate_api("RunCreate", proposal["selection"])
    except ValidationError:
        raise invalid_selection() from None
    selection = proposal.get("plan") or proposal.get("selection") or base
    check_selection(
        selection,
        {a["versionId"]: a for a in context["assets"]},
        {r["id"]: r for r in context["runtimes"]},
    )
    return proposal


async def apply_proposal(
    s: AsyncSession, scope: WorkspaceScope, user: User, turn: AgentTurn, settings: Settings
) -> dict[str, Any]:
    """以具体提议轮次的稳定身份应用操作，先验证当前权限再复用回执；首次确认与领域变更在调用方同一事务提交。"""
    action = turn.proposal or turn.receipt
    if turn.status != "COMPLETED" or not action:
        raise Problem(409, "AGENT_NO_PROPOSAL", "There is no reviewed action to confirm")
    kind = action["type"]
    if kind in RESOURCE_LIFECYCLE_ACTIONS:
        await authorize_resource_lifecycle(s, scope, user, action)
    else:
        permission = (
            Permission.EDIT
            if kind in {"SAVE_PLAN", RESOURCE_ACTION, RESOURCE_BATCH_ACTION}
            else Permission.EXECUTE
        )
        await WorkspaceRepository(s, scope).authorize(user, permission, write=True)
    if turn.receipt:
        return turn.receipt
    if kind == RESOURCE_ACTION:
        receipt = await save_resource_draft(s, scope, user, action)
    elif kind == RESOURCE_BATCH_ACTION:
        receipt = await save_resource_batch(s, scope, user, action)
    elif kind in RESOURCE_LIFECYCLE_ACTIONS:
        receipt = await apply_resource_lifecycle(s, scope, user, action, settings)
    elif kind in RUN_ACTIONS:
        receipt = await apply_run_operation(s, scope, user, turn.id, action)
    else:
        receipt = await _apply_execution(s, scope, user, turn.id, action)
    validate_api("AgentReceipt", receipt)
    turn.receipt = receipt
    turn.related_run_id = receipt.get("runId")
    if kind in {"RUN_ONCE", "TRIGGER_PLAN", "RERUN_RUN"} and turn.related_run_id:
        await _follow_confirmed_run(s, user, turn, action)
    return receipt


async def _follow_confirmed_run(
    s: AsyncSession, user: User, turn: AgentTurn, action: dict[str, Any]
) -> None:
    """员工审阅过的委派方式优先于模型建议，自动跟踪达到当前容量上限时，仍提交已经获准的真实运行回执。"""
    mode = turn.delegation_mode
    if mode in {None, "MAIN"} or (mode == "AUTO" and action.get("delegateRun") is False):
        return
    owner = await s.get(AgentSession, turn.session_id)
    if owner is None or turn.related_run_id is None:
        raise invalid_selection()
    # 先把父运行写入当前事务，再插入跟踪任务。手动运行和计划触发均以此顺序满足外键约束，并保持提交的原子性。
    await s.flush()
    try:
        await follow_run(
            s,
            owner,
            user,
            turn.id,
            turn.related_run_id,
            "MANUAL" if mode == "SUBAGENT" else "AUTO",
            analyze=action.get("analyzeRun", False),
            from_turn=True,
        )
    except Problem as problem:
        if problem.code != "AGENT_TASK_ALREADY_FOLLOWING" and (
            mode != "AUTO" or problem.code != "AGENT_TASK_LIMIT"
        ):
            raise


async def _apply_execution(
    s: AsyncSession, scope: WorkspaceScope, user: User, turn_id: str, action: dict[str, Any]
) -> dict[str, Any]:
    """计划和运行继续经各自领域服务保存或排队，稳定轮次标识用于执行端幂等，模型不传入计划内部变量。"""
    kind = action["type"]
    plan = await current_selection(s, scope, user, action)
    variables = plan.selection.get("variables", {}) if plan else {}
    key = f"agent-turn:{turn_id}"
    if kind == "SAVE_PLAN":
        saved = await ExecutionPlanService(s, user).write(
            scope.workspace_id, {**action["plan"], "variables": variables}, action.get("planId")
        )
        receipt = {"type": kind, "planId": saved.id, "planRevision": saved.revision}
    elif kind == "TRIGGER_PLAN":
        if plan is None:
            raise invalid_selection()
        triggered = await TriggerService(s, user).trigger(
            scope, plan.id, action.get("triggerInput", {}), key
        )
        receipt = {
            "type": kind,
            "planId": plan.id,
            "planRevision": plan.revision,
            "decision": triggered["decision"],
            "runId": triggered["runId"],
        }
    else:
        run = await RunService(s, user).create(
            scope.workspace_id, key, {**action["selection"], "variables": variables}
        )
        receipt = {"type": kind, "runId": run["id"]}
    return receipt

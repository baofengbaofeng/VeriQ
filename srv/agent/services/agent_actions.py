"""以原来获准的计划与发布版本构造差量提议，将可审阅的准确选择交给员工进行明确确认。"""

from __future__ import annotations

from typing import Any, TYPE_CHECKING

from jsonschema import ValidationError

from srv.agent.services.agent_context import safe_plan
from srv.core.problem import Problem
from srv.core.validation import validate_api
from srv.execution.services.selection import check_selection, invalid_selection

if TYPE_CHECKING:
    from srv.execution.models import ExecutionPlanRow


def compose_plan_proposal(
    value: Any, context: dict[str, Any], row: ExecutionPlanRow | None
) -> dict[str, Any]:
    """用已持久化的计划和发给模型的差量基准构造公开提议，按当时真实修订保留未被选择的字段。"""
    if not isinstance(value, dict) or "previousPlan" in value:
        raise invalid_selection()
    proposal = dict(value)
    base = None
    kind = proposal.get("type")
    if "planId" in proposal:
        offered = next((p for p in context["plans"] if p["id"] == proposal["planId"]), None)
        if offered is None or row is None:
            raise invalid_selection()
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

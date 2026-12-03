"""执行计划的精确读取和目录按工作区约束，供员工 REST 与 MCP 以不同字段范围呈现同一数据。"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from django.db.models import Case, CharField, Q, QuerySet, Value, When
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast, Lower

from srv.core.problem import Problem
from srv.transport.pagination import Page

if TYPE_CHECKING:
    from srv.execution.models import ExecutionPlanRow


def plan_representation(plan: ExecutionPlanRow) -> dict[str, Any]:
    """保留 REST 执行计划的公开标识、修订和归档状态，执行选择与写入时使用相同的冻结字段。"""
    return {
        "id": plan.business_id,
        "workspaceId": plan.workspace_id,
        "name": plan.name,
        "revision": plan.revision,
        "archived": plan.archived,
        **plan.selection,
    }


def workspace_plans(alias: str, workspace_id: str) -> QuerySet[ExecutionPlanRow]:
    """以已授权的工作区限定计划目录与精确编号查询，避免业务编号越过当前租户数据范围。"""
    from srv.execution.models import ExecutionPlanRow

    return ExecutionPlanRow.objects.using(alias).filter(workspace_id=workspace_id)


def get_workspace_plan(alias: str, workspace_id: str, plan_id: str) -> ExecutionPlanRow:
    """在已获授权工作区中加载一个执行计划，拒绝不存在的标识以及其他成员工作区的计划标识。"""
    plan = workspace_plans(alias, workspace_id).filter(business_id=plan_id).first()
    if plan is None:
        raise Problem(404, "PLAN_NOT_FOUND", "Execution plan not found")
    return plan


def plan_page(
    alias: str,
    workspace_id: str,
    page: Page,
    *,
    archived: bool | None = None,
    name: str | None = None,
) -> tuple[list[ExecutionPlanRow], int]:
    """按一致的名称、归档与多字段字面搜索条件计算匹配数，再按计划业务编号一次读取请求页。"""
    plans = workspace_plans(alias, workspace_id)
    if archived is not None:
        plans = plans.filter(archived=archived)
    if name is not None:
        plans = plans.filter(name=name)
    if page.q:
        term = page.q.lower()
        policy = Cast(KeyTextTransform("overlapPolicy", "selection"), CharField())
        labels = Case(
            When(policy_text="QUEUE", then=Value("排队")),
            When(policy_text="SKIP", then=Value("跳过")),
            When(policy_text="REJECT", then=Value("拒绝")),
            output_field=CharField(),
        )
        state = Case(
            When(archived=True, then=Value("归档 Archived")),
            default=Value("启用 Active"),
            output_field=CharField(),
        )
        plans = (
            plans.alias(policy_text=policy)
            .alias(
                folded_name=Lower("name"),
                folded_revision=Cast("revision", CharField()),
                folded_policy=Lower(policy),
                policy_label=labels,
                folded_state=Lower(state),
            )
            .filter(
                Q(folded_name__contains=term)
                | Q(folded_revision__contains=term)
                | Q(folded_policy__contains=term)
                | Q(policy_label__contains=term)
                | Q(folded_state__contains=term)
            )
        )
    count = plans.count()
    offset = (page.page - 1) * page.size
    ordered = plans.order_by("business_id")
    return (list(ordered[offset : offset + page.size]) if offset < count else []), count

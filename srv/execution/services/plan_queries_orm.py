"""Exact execution plan reads and the catalog are scoped by workspace.

Employee REST and MCP present the same data with different field scopes.
"""

from __future__ import annotations

from typing import Any

from django.db.models import Case, CharField, Q, QuerySet, Value, When
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast, Lower

from srv.execution.models import ExecutionPlanRow
from srv.core.problem import Problem
from srv.transport.pagination import Page

MAX_PLAN_REVISION = 2147483646


def plan_representation(plan: ExecutionPlanRow) -> dict[str, Any]:
    """Keep the REST execution plan's public ID, revision, and archive state.

    Execution selection and writes use the same frozen fields.
    """
    return {
        "id": plan.business_id,
        "workspaceId": plan.workspace_id,
        "name": plan.name,
        "revision": plan.revision,
        "archived": plan.archived,
        **plan.selection,
    }


def workspace_plans(alias: str, workspace_id: str) -> QuerySet[ExecutionPlanRow]:
    """Limit the plan catalog and exact-ID queries to the authorized workspace.

    A business ID must not cross the current tenant's data scope.
    """

    return ExecutionPlanRow.objects.using(alias).filter(workspace_id=workspace_id)


def get_workspace_plan(alias: str, workspace_id: str, plan_id: str) -> ExecutionPlanRow:
    """Load one execution plan in the authorized workspace.

    Non-existent IDs and plan IDs from other members' workspaces are rejected.
    """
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
    overlap_policies: list[str] | None = None,
) -> tuple[list[ExecutionPlanRow], int]:
    """Count matches using name, archive, overlap policy, and multi-field literal search conditions.

    Read the requested page once, ordered by plan business ID.
    """
    plans = workspace_plans(alias, workspace_id)
    if archived is not None:
        plans = plans.filter(archived=archived)
    if name is not None:
        plans = plans.filter(name=name)
    policy = Cast(KeyTextTransform("overlapPolicy", "selection"), CharField())
    if overlap_policies or page.q:
        plans = plans.alias(policy_text=policy)
    if overlap_policies:
        plans = plans.filter(policy_text__in=overlap_policies)
    if page.q:
        term = page.q.lower()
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
        plans = plans.alias(
            folded_name=Lower("name"),
            folded_revision=Cast("revision", CharField()),
            folded_policy=Lower(policy),
            policy_label=labels,
            folded_state=Lower(state),
        ).filter(
            Q(folded_name__contains=term)
            | Q(folded_revision__contains=term)
            | Q(folded_policy__contains=term)
            | Q(policy_label__contains=term)
            | Q(folded_state__contains=term)
        )
    count = plans.count()
    offset = (page.page - 1) * page.size
    ordered = plans.order_by("business_id")
    return (list(ordered[offset : offset + page.size]) if offset < count else []), count

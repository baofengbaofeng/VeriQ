"""Exact execution plan reads and the catalog are scoped by workspace.

Employee REST and MCP present the same data with different field scopes.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from django.db.models import Case, CharField, OuterRef, Q, QuerySet, Subquery, Value, When
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast, JSONObject, Lower

from srv.execution.models import ExecutionPlanRow
from srv.core.problem import Problem
from srv.resources.models import ResourceVersionRow
from srv.transport.pagination import Page

MAX_PLAN_REVISION = 2147483646


def plan_representation(plan: ExecutionPlanRow) -> dict[str, Any]:
    """Keep the REST execution plan's public ID, revision, and archive state.

    Execution selection and writes use the same frozen fields.
    """
    environment_version = getattr(plan, "environment_version", None)
    return {
        "id": plan.business_id,
        "workspaceId": plan.workspace_id,
        "name": plan.name,
        "revision": plan.revision,
        "archived": plan.archived,
        **plan.selection,
        **({"environmentVersion": environment_version} if environment_version is not None else {}),
        **({"suiteVersionNo": plan.suite_version_no} if hasattr(plan, "suite_version_no") else {}),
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


@dataclass(frozen=True, kw_only=True)
class PlanFilters:
    """Validated plan list criteria shared by the employee and MCP projections."""

    archived: bool | None = None
    name: str | None = None
    suite_resource_id: str | None = None
    overlap_policies: list[str] | None = None


def plan_page(
    alias: str,
    workspace_id: str,
    page: Page,
    filters: PlanFilters,
) -> tuple[list[ExecutionPlanRow], int]:
    """Count matches using name, archive, overlap policy, and multi-field literal search conditions.

    Read the requested page once, ordered by plan business ID.
    """
    plans = workspace_plans(alias, workspace_id)
    if filters.suite_resource_id is not None:
        versions = ResourceVersionRow.objects.using(alias).filter(
            workspace_id=workspace_id, resource_id=filters.suite_resource_id, kind="SUITE"
        )
        environment = ResourceVersionRow.objects.using(alias).filter(
            workspace_id=workspace_id,
            resource__workspace_id=workspace_id,
            kind="ENVIRONMENT",
            business_id=OuterRef("selected_environment_id"),
        )
        plans = (
            plans.alias(
                selected_suite_id=KeyTextTransform("suiteVersionId", "selection"),
                selected_environment_id=KeyTextTransform("environmentVersionId", "selection"),
            )
            .filter(selected_suite_id__in=versions.values("business_id"))
            .annotate(
                suite_version_no=Subquery(
                    versions.filter(business_id=OuterRef("selected_suite_id")).values("version_no")[
                        :1
                    ]
                ),
                environment_version=Subquery(
                    environment.annotate(
                        summary=JSONObject(resourceName="resource__name", versionNo="version_no")
                    ).values("summary")[:1]
                ),
            )
        )
    if filters.archived is not None:
        plans = plans.filter(archived=filters.archived)
    if filters.name is not None:
        plans = plans.filter(name=filters.name)
    policy = Cast(KeyTextTransform("overlapPolicy", "selection"), CharField())
    if filters.overlap_policies or page.q or page.sort:
        plans = plans.alias(policy_text=policy)
    if filters.overlap_policies:
        plans = plans.filter(policy_text__in=filters.overlap_policies)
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
    ordered = plans.order_by(*page.ordering())
    return (list(ordered[offset : offset + page.size]) if offset < count else []), count

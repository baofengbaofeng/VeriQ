"""Validate and write workspace execution plans in the caller's current transaction.

REST and approval submission share revision and frozen-selection boundaries.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import uuid4

from django.db.models import BinaryField, F, Func

from srv.execution.services.dispatch_orm import check_runtime_dispatch
from srv.operations.domain_audit_orm import record_domain_audit
from srv.resources.models import ResourceRow, ResourceVersionRow
from srv.core.clock import now
from srv.core.problem import Problem
from srv.execution.services.plan_queries_orm import MAX_PLAN_REVISION, workspace_plans

if TYPE_CHECKING:
    from srv.execution.models import ExecutionPlanRow
    from srv.workspaces.models import WorkspaceRow


def _check_resource_versions(alias: str, workspace_id: str, data: dict[str, Any]) -> None:

    versions = ResourceVersionRow.objects.using(alias).filter(workspace_id=workspace_id)
    resources = ResourceRow.objects.using(alias).filter(workspace_id=workspace_id)
    for field, kind in (("suiteVersionId", "SUITE"), ("environmentVersionId", "ENVIRONMENT")):
        version = versions.filter(business_id=data[field]).first()
        if version is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        resource = resources.filter(business_id=version.resource_id).first()
        if resource is None:
            raise Problem(404, "RESOURCE_NOT_FOUND", "Resource not found")
        if resource.status == "ARCHIVED":
            raise Problem(409, "RESOURCE_ARCHIVED", "Plan requires an active published resource")
        if version.kind != kind:
            raise Problem(
                422, "INVALID_SELECTION", "Published resource kind differs from plan selection"
            )
        if kind == "ENVIRONMENT" and not set(data["roleKeys"]) <= {
            role["roleKey"] for role in version.document_json["document"]["roles"]
        }:
            raise Problem(422, "ROLE_UNAVAILABLE", "Selected role is absent from Environment")


def check_plan_write(
    alias: str,
    employee: str,
    workspace: WorkspaceRow,
    data: dict[str, Any],
    current: ExecutionPlanRow | None,
) -> None:
    """After confirming edit permission, check the expected revision and active publish sources.

    Also check the current employee's dispatch eligibility for the selected devices.
    """

    if not data["name"].strip():
        raise Problem(400, "INVALID_REQUEST", "Plan name must contain non-whitespace characters")
    workspace_id = workspace.business_id
    if current is not None and (
        current.archived
        or data.get("revision") != current.revision
        or current.revision >= MAX_PLAN_REVISION
    ):
        raise Problem(409, "PLAN_REVISION_CONFLICT", "Current active plan revision required")
    if current is None and "revision" in data:
        raise Problem(400, "INVALID_REVISION", "New plan must not specify revision")
    _check_resource_versions(alias, workspace_id, data)
    check_runtime_dispatch(alias, employee, workspace, data["runtimeIds"])


# HTTP, MCP and Agent share the same writer, with exact-match resolution on approved proposals.
def write_workspace_plan(  # pylint: disable=too-many-arguments
    alias: str,
    employee: str,
    workspace: WorkspaceRow,
    data: dict[str, Any],
    current: ExecutionPlanRow | None,
    *,
    resolve: bool = False,
) -> ExecutionPlanRow:
    """Save the still-usable plan selection and latest revision.

    Resolution must be able to reuse a fully matching, still-active saved plan.
    """

    check_plan_write(alias, employee, workspace, data, current)
    editor, workspace_id = "USER:" + employee, workspace.business_id
    original = current
    selection = {key: value for key, value in data.items() if key not in {"name", "revision"}}
    plans = workspace_plans(alias, workspace_id)
    if resolve:
        name_binary = Func(F("name"), template="BINARY %(expressions)s", output_field=BinaryField())
        exact = (
            plans.alias(exact_name=name_binary)
            .filter(archived=False, exact_name=data["name"].encode(), selection=selection)
            .order_by("business_id")
            .first()
        )
        if exact is not None:
            return exact
    if current is None:
        current = plans.create(
            business_id=str(uuid4()),
            workspace_id=workspace_id,
            name=data["name"],
            selection=selection,
            revision=1,
            next_sequence=0,
            archived=False,
            initiator_user_id=employee,
            created_at=now(),
            created_by=editor,
            updated_by=editor,
        )
    else:
        current.name = data["name"]
        current.selection = selection
        current.revision += 1
        current.updated_by = editor
        current.save(update_fields=["name", "selection", "revision", "updated_by"])
    action = "execution_plan.updated" if original is not None else "execution_plan.created"
    record_domain_audit(
        alias, editor, action, current.business_id, actor_id=employee, workspace_id=workspace_id
    )
    return current


def archive_workspace_plan(
    alias: str, employee: str, plan: ExecutionPlanRow, revision: int
) -> ExecutionPlanRow:
    """Archive the original revision under the caller-verified employee identity.

    Earlier run records are retained and the audit is written in the same transaction.
    """

    editor = "USER:" + employee
    if revision != plan.revision or plan.revision >= MAX_PLAN_REVISION:
        raise Problem(409, "PLAN_REVISION_CONFLICT", "Current plan revision required")
    plan.archived = True
    plan.revision += 1
    plan.updated_by = editor
    plan.save(update_fields=["archived", "revision", "updated_by"])
    record_domain_audit(
        alias,
        editor,
        "execution_plan.archived",
        plan.business_id,
        actor_id=employee,
        workspace_id=plan.workspace_id,
    )
    return plan

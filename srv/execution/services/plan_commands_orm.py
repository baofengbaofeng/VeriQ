"""在调用方当前事务校验并书写工作区执行计划，REST 和审批提交共享修订与冻结选择边界。"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import uuid4

from django.db.models import BinaryField, F, Func

from srv.core.clock import now
from srv.core.problem import Problem
from srv.execution.services.plan_queries_orm import workspace_plans

if TYPE_CHECKING:
    from srv.execution.models import ExecutionPlanRow
    from srv.workspaces.models import WorkspaceRow

_MAX_REVISION = 2147483646


def _check_resource_versions(alias: str, workspace_id: str, data: dict[str, Any]) -> None:
    from srv.resources.models import ResourceRow, ResourceVersionRow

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
    """在已确认编辑权限后核对期望修订、活动发布来源以及当前员工对选定设备的派发资格。"""
    from srv.execution.services.dispatch_orm import check_runtime_dispatch

    workspace_id = workspace.business_id
    if current is not None and (
        current.archived
        or data.get("revision") != current.revision
        or current.revision >= _MAX_REVISION
    ):
        raise Problem(409, "PLAN_REVISION_CONFLICT", "Current active plan revision required")
    if current is None and "revision" in data:
        raise Problem(400, "INVALID_REVISION", "New plan must not specify revision")
    _check_resource_versions(alias, workspace_id, data)
    check_runtime_dispatch(alias, employee, workspace, data["runtimeIds"])


def write_workspace_plan(
    alias: str,
    employee: str,
    workspace: WorkspaceRow,
    data: dict[str, Any],
    current: ExecutionPlanRow | None,
    *,
    resolve: bool = False,
) -> ExecutionPlanRow:
    """保存仍可使用的计划选择和最新修订，要求解析时可复用完全匹配且仍活动的已保存计划。"""
    from srv.operations.domain_audit_orm import record_domain_audit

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
    """以调用方已核验的员工身份归档原修订，保留此前的运行记录并在同一事务写入审计。"""
    from srv.operations.domain_audit_orm import record_domain_audit

    editor = "USER:" + employee
    if revision != plan.revision or plan.revision >= _MAX_REVISION:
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

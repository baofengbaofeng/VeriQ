"""处理资源草稿、冻结验证输入及事务内表单回执。"""

from typing import Any

from rest_framework.request import Request

from srv.accounts.auth.authorization import Permission
from srv.agent.native_receipts import record_workspace_form_receipt
from srv.agent.services.agent_form_receipts import FORM_ORIGIN_HEADER
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.resources.models import (
    ResourceDraftRow,
    ResourceRow,
)
from srv.resources.services.draft_commands_orm import create_resource_draft, save_resource_draft
from srv.resources.services.resource_queries import get_workspace_draft, get_workspace_resource
from srv.transport.native_control import (
    native_employee,
    native_state,
)
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace


def workspace_resource(request: Request, workspace_id: str, resource_id: str) -> ResourceRow:
    """通过当前 Django 请求的数据库别名读取已授权工作区内的目标资源，拒绝其他空间的相同编号。"""
    return get_workspace_resource(native_state(request).alias, workspace_id, resource_id)


def workspace_resource_draft(
    request: Request, workspace_id: str, resource_id: str
) -> ResourceDraftRow:
    """通过当前 Django 请求的数据库别名读取已授权工作区内资源的可编辑草稿，保留原修订和编辑者。"""
    return get_workspace_draft(native_state(request).alias, workspace_id, resource_id)


def record_resource_form(
    request: Request, row: ResourceDraftRow, action: str, *, previous_http: bool = False
) -> None:
    """将实际提交关联到合法的私有表单来源。"""
    if FORM_ORIGIN_HEADER not in request.headers:
        return
    kind = row.document_json["kind"]
    if kind == "DATASET" and (
        previous_http or row.document_json["document"].get("source", {}).get("kind") == "HTTP"
    ):
        kind = "HTTP_DATASET"
    if kind in {"ENVIRONMENT", "FIXTURE", "HTTP_DATASET"}:
        record_workspace_form_receipt(
            request,
            row.workspace_id,
            action,
            row.resource_id,
            capability=kind,
            revision=row.revision,
        )


def editable_resource(
    request: Request,
    workspace_id: str,
    resource_id: str,
    permission: Permission = Permission.EDIT,
) -> tuple[WorkspaceRow, ResourceRow]:
    """确认当前写权限以及资源的归档状态，环境资产额外校验专用权限。"""
    workspace = authorize_workspace(request, workspace_id, permission, write=True)
    resource = workspace_resource(request, workspace_id, resource_id)
    if resource.kind == "ENVIRONMENT":
        authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
    if resource.status == "ARCHIVED":
        raise Problem(409, "RESOURCE_ARCHIVED", "Resource is archived")
    return workspace, resource


def create_draft_resource(
    request: Request,
    workspace: WorkspaceRow,
    data: dict[str, Any],
    config: Settings | None,
    *,
    form_action: str = "resource.created",
) -> ResourceRow:
    """通过已授权员工写入资源和首版草稿，并仅在新建时关联当前浏览器的私有表单回执。"""
    resource, draft = create_resource_draft(
        native_state(request).alias,
        native_employee(request).business_id,
        workspace.business_id,
        data,
        config,
    )
    if draft is not None:
        record_resource_form(request, draft, form_action)
    return resource


def update_draft_resource(
    request: Request,
    workspace: WorkspaceRow,
    resource_id: str,
    expected_revision: int,
    content: dict[str, Any],
    config: Settings | None,
) -> ResourceDraftRow:
    """在员工当前编辑权限下保存草稿修订，由浏览器边界追加适用的私有表单回执及先前的连接分类。"""
    workspace_id = workspace.business_id
    resource = workspace_resource(request, workspace_id, resource_id)
    if resource.kind == "ENVIRONMENT":
        authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
    previous_http = (
        FORM_ORIGIN_HEADER in request.headers
        and resource.kind == "DATASET"
        and resource.status != "ARCHIVED"
        and workspace_resource_draft(request, workspace_id, resource_id)
        .document_json.get("document", {})
        .get("source", {})
        .get("kind")
        == "HTTP"
    )
    row = save_resource_draft(
        native_state(request).alias,
        native_employee(request).business_id,
        resource,
        expected_revision,
        content,
        config,
    )
    record_resource_form(request, row, "resource.draft_updated", previous_http=previous_http)
    return row

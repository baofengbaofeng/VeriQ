"""将已认证员工与现行工作区策略接入 HTTP 请求，在业务事务内登记已核验的工作区和领域审计。"""

from django.db.models import QuerySet
from rest_framework.request import Request

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.core.problem import Problem
from srv.operations.domain_audit_orm import record_domain_audit
from srv.transport.native_control import native_employee, native_state
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.services.access_orm import member_workspaces, workspace_actor


def workspace_memberships(request: Request) -> QuerySet[WorkspaceRow]:
    """查询当前已认证员工的有效成员工作区，集合授权和目标审计归属由具体处理器继续绑定。"""
    return member_workspaces(native_state(request).alias, native_employee(request).business_id)


def authorize_workspace(
    request: Request, workspace_id: str, permission: Permission, *, write: bool = False
) -> WorkspaceRow:
    """读取当前员工的目标成员关系并绑定已核验的审计范围，再检查工作区权限以及写入所需的活动状态。"""
    workspace = workspace_memberships(request).filter(business_id=workspace_id).first()
    if workspace is None:
        raise Problem(403, "WORKSPACE_FORBIDDEN", "Workspace permission required")
    native_state(request).workspace = workspace.business_id
    Authorization.require(
        workspace_actor(native_employee(request).business_id, workspace),
        WorkspaceScope(workspace.business_id),
        permission,
    )
    if write and workspace.archived:
        raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")
    return workspace


def record_workspace_audit(
    request: Request,
    workspace: WorkspaceRow,
    action: str,
    target_id: str | None = None,
    *,
    user_id: str | None = None,
    source_version_id: str | None = None,
) -> str:
    """以当前请求和已确认范围记录工作区事实，支持明确传入经过核验的员工主体、业务目标和来源版本。"""
    state = native_state(request)
    return record_domain_audit(
        state.alias,
        state.actor,
        action,
        target_id or workspace.business_id,
        actor_id=user_id or native_employee(request).business_id,
        workspace_id=workspace.business_id,
        source_version_id=source_version_id,
    )

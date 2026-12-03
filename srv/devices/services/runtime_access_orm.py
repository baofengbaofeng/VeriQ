"""校验现行设备绑定及其当前所有者的资格，分别核对员工的工作区执行权和服务账号的有效状态。"""

from django.db.models import QuerySet

from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.role_policy import RolePolicy
from srv.core.problem import Problem
from srv.devices.models import RuntimeBindingRow
from srv.workspaces.models import MemberRow, ServiceAccountRow, WorkspaceRow


def runtime_active_members(alias: str, workspace_id: str) -> QuerySet[MemberRow]:
    """查询指定工作区状态为有效且员工未停用的成员，供登记共享和设备所有者资格检查共同使用。"""
    return MemberRow.objects.using(alias).filter(
        workspace_id=workspace_id, status="ACTIVE", user__disabled=False
    )


def require_current_runtime_owner(
    alias: str, workspace: WorkspaceRow, binding: RuntimeBindingRow
) -> None:
    """拒绝已撤销设备和无效绑定，并按员工或服务账号身份复核工作区状态及所有者当前执行资格。"""
    runtime = binding.runtime
    if runtime.trust_status == "REVOKED" or not binding.active:
        raise Problem(401, "DEVICE_REVOKED", "Runtime authorization is revoked")
    if runtime.has_owner_service_account_id:
        owner = ServiceAccountRow.objects.using(alias).filter(
            business_id=runtime.owner_service_account_id,
            workspace_id=workspace.business_id,
            disabled=False,
        )
        if workspace.archived or not owner.exists():
            raise Problem(401, "DEVICE_REVOKED", "Service account authorization is inactive")
    else:
        if workspace.archived:
            raise Problem(401, "DEVICE_REVOKED", "Runtime owner or Workspace is inactive")
        role = (
            runtime_active_members(alias, workspace.business_id)
            .filter(user_id=runtime.owner_user_id)
            .values_list("role", flat=True)
            .first()
        )
        if role is None or Permission.EXECUTE not in RolePolicy.load(workspace.role_policy).grants(
            role
        ):
            raise Problem(401, "DEVICE_REVOKED", "Runtime owner authorization is inactive")

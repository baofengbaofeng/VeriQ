"""服务令牌的执行准入逐项核对有效期、工作区、显式计划操作与当前冻结设备的所有权或共享范围。"""

from dataclasses import dataclass

from django.db.models import QuerySet

from srv.core.clock import now
from srv.core.problem import Problem
from srv.devices.models import RuntimeBindingRow
from srv.devices.services.runtime_access_orm import require_current_runtime_owner
from srv.execution.models import ExecutionPlanRow
from srv.workspaces.models import ServiceAccountRow, ServiceTokenRow, WorkspaceRow


@dataclass(frozen=True)
class ExecutionBearer:
    """携带已验证的服务令牌与所属账号，后续按该机器主体的范围决定可执行的计划操作及设备资格。"""

    token: ServiceTokenRow
    account: ServiceAccountRow


def execution_bearer(alias: str, tokens: QuerySet[ServiceTokenRow]) -> ExecutionBearer:
    """从凭据范围定位未撤销且未过期的执行令牌并复查服务账号，返回当前机器主体用于后续授权。"""
    token = tokens.filter(purpose="EXECUTION", has_revoked_at=False, expires_at__gt=now()).first()
    account = (
        ServiceAccountRow.objects.using(alias)
        .filter(business_id=token.service_account_id, disabled=False)
        .first()
        if token is not None
        else None
    )
    if token is None or account is None:
        raise Problem(401, "SERVICE_TOKEN_INVALID", "Current execution token required")
    return ExecutionBearer(token, account)


def require_plan(
    alias: str, workspace: WorkspaceRow, bearer: ExecutionBearer, plan_id: str, operation: str
) -> ExecutionPlanRow:
    """在活动工作区核对令牌已授权的计划与具体操作，从该工作区只读取尚未归档的精确计划。"""
    if (
        workspace.archived
        or bearer.account.workspace_id != workspace.business_id
        or plan_id not in (bearer.token.plan_scopes or [])
        or operation not in (bearer.token.operation_scopes or [])
    ):
        raise Problem(
            403, "EXECUTION_SCOPE_FORBIDDEN", "Current explicit plan and operation scope required"
        )
    plan = (
        ExecutionPlanRow.objects.using(alias)
        .filter(workspace_id=workspace.business_id, business_id=plan_id, archived=False)
        .first()
    )
    if plan is None:
        raise Problem(
            403, "EXECUTION_SCOPE_FORBIDDEN", "Current explicit plan and operation scope required"
        )
    return plan


def require_plan_runtime(
    alias: str,
    workspace: WorkspaceRow,
    plan: ExecutionPlanRow,
    bearer: ExecutionBearer,
    binding: RuntimeBindingRow | None,
) -> None:
    """复核计划所选设备及当前绑定，要求设备属于该服务账号或已向所在工作区共享后才授权。"""
    if binding is None:
        raise Problem(404, "RUNTIME_NOT_FOUND", "Runtime is not bound to this Workspace")
    require_current_runtime_owner(alias, workspace, binding)
    runtime = binding.runtime
    owns_runtime = (
        runtime.has_owner_service_account_id
        and runtime.owner_service_account_id == bearer.account.business_id
    )
    if runtime.business_id not in plan.selection["runtimeIds"] or not (
        owns_runtime or binding.shared_with_workspace
    ):
        raise Problem(
            403,
            "PRIVATE_RUNTIME_FORBIDDEN",
            "Explicit service ownership or Workspace sharing required",
        )

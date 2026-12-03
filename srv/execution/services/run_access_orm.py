"""Service token execution admission checks validity, workspace, and explicit plan operation.

It also checks ownership or sharing scope of the currently frozen devices, item by item.
"""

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
    """Carry the verified service token and its account.

    Later plan operations and device eligibility are decided by that machine principal's scope.
    """

    token: ServiceTokenRow
    account: ServiceAccountRow


def execution_bearer(alias: str, tokens: QuerySet[ServiceTokenRow]) -> ExecutionBearer:
    """Locate an unrevoked, unexpired execution token in credential scope and recheck the service account.

    Return the current machine principal for later authorization.
    """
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
    """Check the token-authorized plan and concrete operation in the active workspace.

    Read only the exact not-yet-archived plan from that workspace.
    """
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
    """Recheck the plan's selected devices and current bindings.

    Authorize only when the device belongs to the service account or is already shared with its
    workspace.
    """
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

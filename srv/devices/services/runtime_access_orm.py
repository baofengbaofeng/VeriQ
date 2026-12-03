"""Verify the current device binding and its current owner's eligibility.

Checking the employee's workspace execution permission and the service account's active state separately.
"""

from django.db.models import QuerySet

from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.role_policy import RolePolicy
from srv.core.problem import Problem
from srv.devices.models import RuntimeBindingRow
from srv.workspaces.models import MemberRow, ServiceAccountRow, WorkspaceRow


def runtime_active_members(alias: str, workspace_id: str) -> QuerySet[MemberRow]:
    """Query members in the specified workspace who are in an active state and whose employee is not disabled.

    Shared by enrollment grants and device owner eligibility checks.
    """
    return MemberRow.objects.using(alias).filter(
        workspace_id=workspace_id, status="ACTIVE", user__disabled=False
    )


def require_current_runtime_owner(
    alias: str, workspace: WorkspaceRow, binding: RuntimeBindingRow
) -> None:
    """Reject revoked devices and invalid bindings, and re-check workspace state.

    The owner's current execution eligibility by employee or service account identity.
    """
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

"""Validate the current employee's plan and manual dispatch eligibility in the workspace."""

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.accounts.auth.role_policy import RolePolicy
from srv.accounts.models import EmployeeRow
from srv.core.problem import Problem
from srv.devices.models import RuntimeBindingRow, RuntimeGrantRow, RuntimeRow
from srv.workspaces.models import MemberRow, ServiceAccountRow, WorkspaceRow
from srv.workspaces.services.access_orm import workspace_actor


def check_runtime_dispatch(
    alias: str, actor_id: str, workspace: WorkspaceRow, runtime_ids: list[str]
) -> list[RuntimeRow]:
    """Confirm in the existing transaction that the employee may use the selected devices, preserving request order."""
    workspace_id = workspace.business_id
    scope = WorkspaceScope(workspace_id)
    actor = workspace_actor(actor_id, workspace)
    Authorization.require(actor, scope, Permission.EXECUTE)
    if workspace.archived:
        raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")
    Authorization.require(actor, scope, Permission.VIEW)
    policy = RolePolicy.load(workspace.role_policy)
    actor_manages_workspace = actor.allows(Permission.MANAGE_WORKSPACE)
    members = MemberRow.objects.using(alias).filter(
        workspace_id=workspace_id, status="ACTIVE", user__disabled=False
    )
    runtimes = RuntimeRow.objects.using(alias)
    bindings = RuntimeBindingRow.objects.using(alias).filter(workspace_id=workspace_id)
    accounts = ServiceAccountRow.objects.using(alias).filter(workspace_id=workspace_id)
    grants = RuntimeGrantRow.objects.using(alias).filter(
        workspace_id=workspace_id, user_id=actor_id
    )
    selected = []
    for runtime_id in runtime_ids:
        runtime = runtimes.filter(business_id=runtime_id).first()
        binding = bindings.filter(runtime_id=runtime_id).first()
        if runtime is None or binding is None:
            raise Problem(404, "RUNTIME_NOT_FOUND", "Runtime is not bound to this Workspace")
        account = (
            accounts.filter(business_id=runtime.owner_service_account_id).first()
            if runtime.has_owner_service_account_id
            else None
        )
        if not (
            (runtime.has_owner_user_id and runtime.owner_user_id == actor_id)
            or (account is not None and actor_manages_workspace)
            or binding.shared_with_workspace
            or grants.filter(runtime_id=runtime_id).exists()
        ):
            raise Problem(403, "PRIVATE_RUNTIME_FORBIDDEN", "Runtime owner consent required")
        if runtime.trust_status == "REVOKED" or not binding.active:
            raise Problem(401, "DEVICE_REVOKED", "Runtime authorization is revoked")
        if runtime.has_owner_service_account_id:
            if account is None or account.disabled:
                raise Problem(401, "DEVICE_REVOKED", "Service account authorization is inactive")
        else:
            if (
                not runtime.has_owner_user_id
                or not EmployeeRow.objects.using(alias)
                .filter(business_id=runtime.owner_user_id, disabled=False)
                .exists()
            ):
                raise Problem(401, "DEVICE_REVOKED", "Runtime owner or Workspace is inactive")
            owner = members.filter(user_id=runtime.owner_user_id).first()
            if owner is None or Permission.EXECUTE not in policy.grants(owner.role):
                raise Problem(401, "DEVICE_REVOKED", "Runtime owner authorization is inactive")
        selected.append(runtime)
    return selected

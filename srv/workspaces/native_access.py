"""Connect the authenticated employee and current workspace policy to HTTP requests.

The verified workspace and domain audit are recorded within the business transaction.
"""

from django.db.models import QuerySet
from rest_framework.request import Request

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.core.problem import Problem
from srv.operations.domain_audit_orm import record_domain_audit
from srv.transport.native_control import native_employee, native_state
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.services.access_orm import member_workspaces, workspace_actor


def workspace_memberships(request: Request) -> QuerySet[WorkspaceRow]:
    """Query workspaces where the authenticated employee has active membership.

    The concrete handler continues to bind collection authorization and target audit attribution.
    """
    return member_workspaces(native_state(request).alias, native_employee(request).business_id)


def authorize_workspace(
    request: Request, workspace_id: str, permission: Permission, *, write: bool = False
) -> WorkspaceRow:
    """Read the current employee's target membership and bind the verified audit scope.

    Workspace permission and the active state required for writes are then checked.
    """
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


# Domain callers supply the authenticated actor or source version when recording delegated operations.
def record_workspace_audit(  # pylint: disable=too-many-arguments
    request: Request,
    workspace: WorkspaceRow,
    action: str,
    target_id: str | None = None,
    *,
    user_id: str | None = None,
    source_version_id: str | None = None,
) -> str:
    """Record workspace facts using the current request and confirmed scope.

    A verified employee subject, business target, and source version may be passed explicitly.
    """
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

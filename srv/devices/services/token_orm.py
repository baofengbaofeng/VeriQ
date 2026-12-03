"""Verify the current-generation token, device.

Workspace binding by device credential digest within a MySQL transaction, and re-check current owner eligibility.
"""

from srv.core.clock import now
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.devices.models import RuntimeBindingRow, RuntimeTokenRow
from srv.devices.services.runtime_access_orm import require_current_runtime_owner
from srv.workspaces.models import WorkspaceRow


def _bearer_value(authorization: str) -> str:
    if not authorization.startswith("Bearer ") or not 43 <= len(authorization[7:]) <= 128:
        raise Problem(401, "DEVICE_UNAUTHORIZED", "Valid device authentication required")
    return authorization[7:]


def verify_device_token(
    alias: str, authorization: str
) -> tuple[RuntimeBindingRow, RuntimeTokenRow]:
    """Lock the unexpired, unrevoked device token row, find the binding by its device and workspace.

    Then re-check the current eligibility of the employee or service account.
    """
    secret = _bearer_value(authorization)
    token = (
        RuntimeTokenRow.objects.using(alias)
        .select_for_update()
        .filter(token_hash=digest(secret), revoked=False, expires_at__gt=now())
        .first()
    )
    if token is None:
        raise Problem(401, "DEVICE_UNAUTHORIZED", "Device credential is expired or revoked")
    binding = (
        RuntimeBindingRow.objects.using(alias)
        .select_related("runtime")
        .filter(runtime_id=token.runtime_id, workspace_id=token.workspace_id)
        .first()
    )
    if binding is None:
        raise Problem(404, "RUNTIME_NOT_FOUND", "Runtime is not bound to this Workspace")
    workspace = WorkspaceRow.objects.using(alias).filter(business_id=token.workspace_id).first()
    if workspace is None:
        raise Problem(401, "DEVICE_REVOKED", "Runtime owner or Workspace is inactive")
    require_current_runtime_owner(alias, workspace, binding)
    return binding, token

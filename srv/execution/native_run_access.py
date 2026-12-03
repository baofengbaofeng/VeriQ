"""Bind a verified employee session or plan execution token to run operations.

Machine reads and audit scope are bounded by current device eligibility.
"""

import json
from typing import Literal

from rest_framework.authentication import BaseAuthentication
from rest_framework.request import Request

from srv.accounts.auth.authorization import Permission
from srv.accounts.models import EmployeeRow, SessionRow
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.devices.models import RuntimeBindingRow
from srv.execution.models import RunRow
from srv.execution.services.run_access_orm import (
    ExecutionBearer,
    execution_bearer,
    require_plan,
    require_plan_runtime,
)
from srv.execution.services.run_queries_orm import get_workspace_run, workspace_runs
from srv.reports.models import ArtifactRow
from srv.transport.native_control import (
    EmployeeAuthentication,
    NativeAPIView,
    bind_native_machine,
    native_state,
)
from srv.workspaces.models import ServiceTokenRow, WorkspaceRow
from srv.workspaces.native_access import authorize_workspace


class _ExecutionAuthentication(BaseAuthentication):
    def authenticate(
        self, request: Request
    ) -> tuple[EmployeeRow, SessionRow] | tuple[ExecutionBearer, None]:
        state = native_state(request)
        header = request.headers.get("Authorization")
        if header is None or state.oauth_identity is not None:
            return EmployeeAuthentication().authenticate(request)
        if not header.startswith("Bearer ") or not 43 <= len(header[7:]) <= 128:
            raise Problem(401, "SERVICE_TOKEN_INVALID", "Execution Bearer token required")
        bearer = execution_bearer(
            state.alias,
            ServiceTokenRow.objects.using(state.alias).filter(token_hash=digest(header[7:])),
        )
        bind_native_machine(state, "SERVICE", bearer.account.business_id)
        return bearer, None


class ExecutionRunView(NativeAPIView):
    """Resolve an employee session or explicit service token in the installation transaction.

    Run operations separately check workspace capability and frozen plan scope.
    """

    authentication_classes = [_ExecutionAuthentication]
    execution_bearer = True
    lock_installation_on_read = True


def authorized_run(
    request: Request,
    workspace_id: str,
    run_id: str,
    *,
    operation: Literal["read", "cancel", "trigger"] = "read",
) -> tuple[WorkspaceRow, RunRow]:
    """Verify the workspace run for the current principal and given operation.

    Service accounts must also match current eligibility for the plan and frozen device selection.
    """
    state = native_state(request)
    bearer = request.user
    if not isinstance(bearer, ExecutionBearer):
        if operation == "cancel":
            authorize_workspace(request, workspace_id, Permission.EXECUTE, write=True)
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        return workspace, get_workspace_run(state.alias, workspace.business_id, run_id)

    run = (
        workspace_runs(state.alias, workspace_id)
        .filter(business_id=run_id, has_plan_id=True)
        .exclude(source="OFFLINE_IMPORT")
        .first()
    )
    if run is None:
        raise Problem(404, "RUN_NOT_FOUND", "Plan Run not found")
    workspace = WorkspaceRow.objects.using(state.alias).get(business_id=workspace_id)
    plan = require_plan(state.alias, workspace, bearer, run.plan_id, operation)
    snapshot = (
        ArtifactRow.objects.using(state.alias)
        .filter(workspace_id=workspace_id, sha256=run.snapshot_hash, has_content=True)
        .values_list("content", flat=True)
        .first()
    )
    if snapshot is None:
        raise Problem(409, "RUN_SNAPSHOT_MISSING", "Frozen plan selection is unavailable")
    runtime_ids: list[str] = json.loads(snapshot)["request"]["runtimeIds"]
    bindings = {
        row.runtime_id: row
        for row in RuntimeBindingRow.objects.using(state.alias)
        .select_related("runtime")
        .filter(workspace_id=workspace_id, runtime_id__in=runtime_ids)
    }
    for runtime_id in runtime_ids:
        require_plan_runtime(state.alias, workspace, plan, bearer, bindings.get(runtime_id))
    bind_native_machine(state, "SERVICE", bearer.account.business_id, workspace_id=workspace_id)
    return workspace, run

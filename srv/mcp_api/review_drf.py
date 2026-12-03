"""Web approval decides pending work from the current employee session, domain permission, and frozen digest.

Actual business submission still belongs to the original MCP authorization.
"""

from collections.abc import Callable, Mapping
from datetime import datetime
from hmac import compare_digest
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.core.problem import Problem
from srv.mcp_api.approval_rules import (
    AWAITING_APPROVAL,
    ApprovalBinding,
    approval_preview_fields,
    approval_status,
    approval_view,
    decision_status,
    require_approval_binding,
)
from srv.mcp_api.models import McpReviewRow
from srv.persistence.django_orm import database_utc
from srv.resources.models import ResourceRow
from srv.transport.native_control import NativeAPIView, native_employee, native_state
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit


class _Decision(RequestSerializer[Any]):
    decision = serializers.ChoiceField(choices=("APPROVE", "REJECT"))
    payloadHash = serializers.CharField(trim_whitespace=False)


def _operation(
    request: Request, workspace_id: str, operation_id: str
) -> tuple[WorkspaceRow, McpReviewRow]:
    workspace = authorize_workspace(request, workspace_id.lower(), Permission.VIEW)
    row = (
        McpReviewRow.objects.using(native_state(request).alias)
        .select_for_update()
        .filter(
            business_id=operation_id.lower(),
            workspace_id=workspace.business_id,
            employee_id=native_employee(request).business_id,
        )
        .first()
    )
    if row is None:
        raise Problem(404, "OPERATION_NOT_FOUND", "Operation not found")
    return workspace, row


def _save(request: Request, row: McpReviewRow, *fields: str) -> None:
    state = native_state(request)
    row.updated_by = state.actor
    row.save(using=state.alias, update_fields=["status", "updated_by", *fields])


class McpReview(NativeAPIView):
    """Review only the employee's own workspace operations using the browser session.

    A decision must match the frozen digest and is written with the domain audit in one transaction.
    """

    lock_installation_on_read = True
    reject_authorization = (
        401,
        "WEB_SESSION_REQUIRED",
        "Sign in to VeriQ Web to review the operation",
    )
    bindings: Mapping[str, ApprovalBinding] | None = None
    decision: dict[str, Any]

    def initial(self, request: Request, *args: Any, **kwargs: Any) -> None:
        """Validate the decision body before the generic DRF authentication flow.

        The platform then checks the request by browser session and write-request origin.
        """
        if request.method == "POST":
            self.decision = self.body(request, "McpOperationDecision", _Decision)
        super().initial(request, *args, **kwargs)

    def _authorize_pending(
        self, request: Request, workspace: WorkspaceRow, row: McpReviewRow
    ) -> None:
        assert self.bindings is not None
        args = row.payload["args"]
        if args["workspaceId"] != workspace.business_id:
            raise Problem(404, "OPERATION_NOT_FOUND", "Operation not found")
        binding = require_approval_binding(
            self.bindings, row.tool_name, row.operation_name, row.contract_version, args
        )
        policy = binding.operation.approval
        assert policy is not None
        access = policy.access(args)
        authorize_workspace(request, workspace.business_id, access.permission, write=True)
        kind = access.kind
        resource = None
        if access.resource_id is not None:
            resource = (
                ResourceRow.objects.using(native_state(request).alias)
                .filter(workspace_id=workspace.business_id, business_id=access.resource_id)
                .only("kind", "status")
                .first()
            )
            if resource is None:
                raise Problem(404, "RESOURCE_NOT_FOUND", "Resource not found")
            kind = resource.kind
        if kind is not None:
            permission = access.resource_permission(kind)
            if permission != access.permission:
                authorize_workspace(request, workspace.business_id, permission, write=True)
        if access.active_resource and resource is not None and resource.status == "ARCHIVED":
            raise Problem(409, "RESOURCE_ARCHIVED", "Resource is archived")

    def _status(
        self, request: Request, workspace: WorkspaceRow, row: McpReviewRow, clock: datetime
    ) -> str:
        status = approval_status(
            row.status, row.expires_at, row.applied_at if row.has_applied_at else None, clock
        )
        if status in AWAITING_APPROVAL:
            self._authorize_pending(request, workspace, row)
        if row.status != status:
            row.status = status
            _save(request, row)
        return status

    def get(self, request: Request, workspace_id: str, operation_id: str) -> Response:
        """Read the employee's workspace approval records and settle validity.

        Pending items are rechecked under current domain permission before returning the frozen digest
        and redacted diffs.
        """
        workspace, row = _operation(request, workspace_id, operation_id)
        status = self._status(request, workspace, row, database_utc(native_state(request).alias))
        return Response(
            {
                **approval_view(row.business_id, row.expires_at, row.payload, status),
                **approval_preview_fields(row.payload),
                "payloadHash": row.payload_hash,
                "workspaceId": workspace.business_id,
                "workspaceName": workspace.name,
                "workspaceKey": workspace.key,
            }
        )

    def post(self, request: Request, workspace_id: str, operation_id: str) -> Response:
        """Compare the request digest with the frozen payload and recheck current permission.

        A valid approval or rejection and decision time are written, and public state is returned.
        """
        workspace, row = _operation(request, workspace_id, operation_id)
        if not compare_digest(row.payload_hash, self.decision["payloadHash"]):
            raise Problem(409, "OPERATION_STALE", "Operation summary has changed")
        clock = database_utc(native_state(request).alias)
        status = self._status(request, workspace, row, clock)
        if status in AWAITING_APPROVAL:
            next_status = decision_status(status, self.decision["decision"])
            if next_status != status:
                row.status = next_status
                row.decided_at, row.has_decided_at = clock, True
                _save(request, row, "decided_at", "has_decided_at")
                record_workspace_audit(
                    request, workspace, "mcp.operation_" + next_status.lower(), row.business_id
                )
        return Response(approval_view(row.business_id, row.expires_at, row.payload, row.status))


def mcp_review_views(
    bindings: Mapping[str, ApprovalBinding],
) -> dict[tuple[str, str], Callable[..., Response]]:
    """Assemble the Web read and decision methods for approval review.

    The same view reuses approval bindings, workspace permissions, and audit boundaries registered by
    the original protocol.
    """
    view = McpReview.as_view(bindings=bindings)
    return {("mcp-review", "GET"): view, ("mcp-decision", "POST"): view}

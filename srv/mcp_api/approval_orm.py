"""Freeze and apply employee-authorized approvals in an installation-locked Django transaction.

State, business result, and receipt commit together.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import replace
from datetime import datetime
from hashlib import sha256
from hmac import compare_digest
from json import loads
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

from jsonschema import Draft202012Validator

from srv.core.contracts import canonical_bytes, validate_schema
from srv.core.problem import Problem
from srv.mcp_api.approval_rules import (
    AWAITING_APPROVAL,
    PENDING_TTL,
    ApprovalBinding,
    approval_fingerprint,
    approval_payload,
    approval_preview_fields,
    approval_status,
    approval_view,
    require_approval_binding,
)
from srv.mcp_api.operations import JsonObject, OrmApprovalCall, StaleApproval
from srv.persistence.django_orm import database_utc

if TYPE_CHECKING:
    from srv.mcp_api.models import McpReviewRow


def _grant_key(call: OrmApprovalCall) -> str:
    if call.grant.client_id is None or call.grant.user_id != call.employee_id:
        raise Problem(403, "MCP_GRANT_REQUIRED", "Original employee MCP authorization required")
    return call.grant.key


def _view(row: McpReviewRow) -> JsonObject:
    result = approval_view(row.business_id, row.expires_at, row.payload, row.status)
    if row.status == "APPLIED":
        result["receipt"] = row.receipt
    return result


class OrmApprovals:
    """Created by the tool dispatcher holding the installation lock.

    A single Django transaction rechecks the original approval authorization, workspace, and
    domain-operation requirements.
    """

    def __init__(self, call: OrmApprovalCall, bindings: Mapping[str, ApprovalBinding]):
        self.call = call
        self.bindings = bindings
        self.editor = "USER:" + call.employee_id

    def _clock(self) -> datetime:
        return database_utc(self.call.alias)

    def _load(self, args: JsonObject) -> McpReviewRow:
        from srv.mcp_api.models import McpReviewRow
        from srv.workspaces.services.access_orm import authorize_workspace_member

        call = self.call
        grant = _grant_key(call)
        workspace = authorize_workspace_member(call.alias, call.employee_id, args["workspaceId"])
        row = (
            McpReviewRow.objects.using(call.alias)
            .select_for_update()
            .filter(
                business_id=args["operationId"],
                employee_id=call.employee_id,
                workspace_id=workspace.business_id,
                grant_key=grant,
            )
            .first()
        )
        if row is None:
            raise Problem(404, "OPERATION_NOT_FOUND", "Operation not found")
        return row

    def _status(self, row: McpReviewRow, status: str) -> None:
        if status != row.status:
            row.status = status
            row.updated_by = self.editor
            row.save(update_fields=["status", "updated_by"])

    def _reconcile(self, row: McpReviewRow) -> ApprovalBinding | None:
        status = approval_status(
            row.status,
            row.expires_at,
            row.applied_at if row.has_applied_at else None,
            self._clock(),
        )
        self._status(row, status)
        if status in AWAITING_APPROVAL:
            return require_approval_binding(
                self.bindings,
                row.tool_name,
                row.operation_name,
                row.contract_version,
                row.payload["args"],
            )
        return None

    def _audit(self, row: McpReviewRow, action: str) -> None:
        from srv.operations.domain_audit_orm import record_domain_audit

        record_domain_audit(
            self.call.alias,
            self.editor,
            action,
            row.business_id,
            actor_id=self.call.employee_id,
            workspace_id=row.workspace_id,
        )

    def get(self, args: JsonObject) -> JsonObject:
        """Read approval state and settle expiry under verified original employee authorization.

        Applied operations project receipts only within the retention window.
        """
        row = self._load(args)
        self._reconcile(row)
        return _view(row)

    def prepare(self, tool: str, args: JsonObject, client_request_id: str) -> JsonObject:
        """Deduplicate the same request ID by workspace, employee, and original authorization.

        First preparation writes only the frozen preview, application baseline, and audit.
        """
        from srv.mcp_api.models import McpReviewRow

        call = self.call
        binding = self.bindings[tool]
        operation = binding.operation
        if validate_schema("Id", client_request_id) or not binding.accepts(args):
            raise Problem(400, "INVALID_ARGUMENTS", "Arguments do not match the tool schema")
        client_request_id = str(UUID(client_request_id))
        grant = _grant_key(call)
        operation.approval.authorize(call, args)
        clock = self._clock()
        frozen = canonical_bytes(args)
        input_hash = sha256(frozen).hexdigest()
        rows = McpReviewRow.objects.using(call.alias)
        key = {
            "workspace_id": args["workspaceId"],
            "employee_id": call.employee_id,
            "grant_key": grant,
            "tool_name": tool,
            "client_request_id": client_request_id,
        }
        row = rows.select_for_update().filter(**key).first()
        if row is not None:
            if not compare_digest(row.input_hash, input_hash):
                raise Problem(409, "IDEMPOTENCY_CONFLICT", "Request ID already has different input")
            self._reconcile(row)
        else:
            approved_args = loads(frozen)
            payload = approval_payload(
                approved_args, operation.approval.preview(call, approved_args)
            )
            row = rows.create(
                **key,
                business_id=str(uuid4()),
                operation_name=operation.operation_id,
                contract_version=operation.contract_version,
                input_hash=input_hash,
                payload_hash=approval_fingerprint(payload),
                payload=payload,
                status="PENDING_APPROVAL",
                created_at=clock,
                expires_at=clock + PENDING_TTL,
                created_by=self.editor,
                updated_by=self.editor,
            )
            self._audit(row, "mcp.operation_prepared")
        return {**_view(row), **approval_preview_fields(row.payload)}

    def commit(self, args: JsonObject) -> JsonObject:
        """Apply the approved Django change and write the verified receipt.

        The receipt becomes visible only after the actual business result and approval state commit
        together.
        """
        row = self._load(args)
        binding = self._reconcile(row)
        if binding is None:
            return _view(row)
        operation = binding.operation
        call = self.call
        policy = operation.approval
        frozen_args = row.payload["args"]
        policy.authorize(call, frozen_args)
        if row.status == "PENDING_APPROVAL":
            return _view(row)
        base = row.payload["baseRevisions"]
        try:
            current = policy.is_current(call, frozen_args, base)
        except StaleApproval as stale:
            self._status(row, "STALE")
            return {**_view(row), "staleCode": stale.code, "staleMessage": stale.message}
        if not current:
            self._status(row, "STALE")
            return _view(row)
        result = policy.execute(
            replace(call, operation_id=row.business_id, approval_base=base), frozen_args
        )
        receipt = {key: result[key] for key in policy.receipt_schema["properties"] if key in result}
        if not Draft202012Validator(policy.receipt_schema).is_valid(receipt):
            raise Problem(500, "UNAVAILABLE", "Operation receipt is unavailable")
        row.receipt = receipt
        row.applied_at = self._clock()
        row.has_applied_at = True
        row.status = "APPLIED"
        row.updated_by = self.editor
        row.save(update_fields=["receipt", "applied_at", "has_applied_at", "status", "updated_by"])
        self._audit(row, "mcp.operation_applied")
        return _view(row)

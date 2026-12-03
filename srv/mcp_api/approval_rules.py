"""The persistent state machine separates trusted Web approval decisions from MCP submission.

Idempotent state and application receipts are retained.
"""

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256

from jsonschema import Draft202012Validator

from srv.core.clock import stamp
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.mcp_api.operations import ApprovalPreview, JsonObject, OrmApprovalOperation

PENDING_TTL = timedelta(minutes=30)
_RECEIPT_TTL = timedelta(days=7)
AWAITING_APPROVAL = {"PENDING_APPROVAL", "APPROVED"}


@dataclass(frozen=True)
class ApprovalBinding:
    """Keep the published tool name and domain operation, binding a tighten-only input contract.

    Old requests compare against the current catalog during approval and submission.
    """

    name: str
    operation: OrmApprovalOperation
    input_schema: JsonObject | None = None

    def accepts(self, args: JsonObject) -> bool:
        """Validate frozen parameters against the input contract filtered by the current manifest.

        Nodes can then process only operations resolvable under the original approval version and
        current constraints.
        """
        return Draft202012Validator(self.input_schema or self.operation.input_schema).is_valid(args)


def approval_fingerprint(data: JsonObject) -> str:
    """Compute a digest over canonical JSON bytes of the approval payload.

    The approval side can still compare the same frozen payload when field order changes.
    """
    return sha256(canonical_bytes(data)).hexdigest()


def _binding_unavailable() -> Problem:
    return Problem(
        503, "OPERATION_BINDING_UNAVAILABLE", "No compatible approval binding on this instance"
    )


def approval_status(
    status: str, expires_at: datetime, applied_at: datetime | None, clock: datetime
) -> str:
    """Pending or approved requests use the preview expiry time.

    Applied operations compute receipt retention separately from the actual submission time.
    """
    if status == "APPLIED":
        if applied_at is None or applied_at + _RECEIPT_TTL <= clock:
            raise Problem(410, "OPERATION_EXPIRED", "Operation receipt has expired")
    elif status in AWAITING_APPROVAL and expires_at <= clock:
        return "EXPIRED"
    return status


def approval_view(
    operation_id: str, expires_at: datetime, payload: JsonObject, status: str
) -> JsonObject:
    """Project the operation ID, action, current state, and preview validity from the frozen record.

    Web and protocol share the same public state.
    """
    return {
        "operationId": operation_id,
        "action": payload["action"],
        "status": status,
        "expiresAt": stamp(expires_at),
    }


def _safe_diff(changes: list[JsonObject]) -> list[JsonObject]:
    """Diff records allow only fixed fields; when marked redacted, before/after values are dropped.

    This keeps both the frozen record and previews on either side to safe fields only.
    """
    result = []
    for change in changes:
        if change.keys() - {"path", "changeType", "redacted", "before", "after"}:
            raise Problem(500, "UNAVAILABLE", "Operation returned an invalid change summary")
        result.append(
            {
                k: v
                for k, v in change.items()
                if not change.get("redacted") or k not in {"before", "after"}
            }
        )
    return result


def approval_preview_fields(payload: JsonObject) -> JsonObject:
    """Read the digest and public references from the frozen payload.

    Changes marked redacted are filtered per the diff contract for the operation review UI.
    """
    return {
        "summary": payload["summary"],
        "diff": _safe_diff(payload["diff"]),
        "referenceIds": payload["referenceIds"],
    }


def approval_payload(args: JsonObject, preview: ApprovalPreview) -> JsonObject:
    """Freeze verified parameters, the domain baseline, and redacted diffs.

    Both the Web decision and application restore the original review from this payload.
    """
    return {
        "args": args,
        "baseRevisions": preview.base_revisions,
        "action": preview.action,
        "summary": preview.summary,
        "diff": _safe_diff(preview.diff),
        "referenceIds": preview.reference_ids,
    }


def require_approval_binding(
    bindings: Mapping[str, ApprovalBinding],
    tool_name: str,
    operation_name: str,
    contract_version: int,
    args: JsonObject,
) -> ApprovalBinding:
    """Compare the frozen tool, operation version, and parameters with the current approved catalog.

    Requests continue only when the applicable binding and input contract remain valid.
    """
    binding = bindings.get(tool_name)
    if binding is None:
        raise _binding_unavailable()
    operation = binding.operation
    if (
        (operation.operation_id, operation.contract_version) != (operation_name, contract_version)
        or not operation.mcp_eligible
        or not binding.accepts(args)
    ):
        raise _binding_unavailable()
    return binding


def decision_status(status: str, decision: str) -> str:
    """Map a valid decision to approved or rejected state.

    Repeated approval keeps the original state; changing an approved operation to rejected reports a
    conflict.
    """
    if status == "APPROVED" and decision != "APPROVE":
        raise Problem(409, "OPERATION_ALREADY_DECIDED", "Operation was already approved")
    return "APPROVED" if decision == "APPROVE" else "REJECTED"

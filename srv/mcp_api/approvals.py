"""Define public fields for MCP approval preview, status query, and submission.

The model can obtain operation state and receipts only through original employee authorization.
"""

from srv.mcp_api.operations import ApprovalLifecycleOperation, COMMIT_MCP_OPERATION
from srv.mcp_api.queries import IDENTIFIER, WORKSPACE, object_schema

GET_MCP_OPERATION = "getMcpOperation"
_STATUS = {"enum": ["PENDING_APPROVAL", "APPROVED", "APPLIED", "REJECTED", "EXPIRED", "STALE"]}
_STATE = {
    "operationId": IDENTIFIER,
    "action": {"type": "string"},
    "status": _STATUS,
    "expiresAt": {"type": "string"},
    "receipt": {"type": "object"},
}
APPROVAL_PREVIEW_SCHEMA = object_schema(
    {
        **_STATE,
        "summary": {"type": "string", "maxLength": 2000},
        "diff": {
            "type": "array",
            "maxItems": 100,
            "items": object_schema(
                {
                    "path": {"type": "string", "maxLength": 500},
                    "changeType": {"type": "string", "maxLength": 40},
                    "before": {},
                    "after": {},
                    "redacted": {"type": "boolean"},
                },
                ("path", "changeType"),
            ),
        },
        "referenceIds": {"type": "array", "maxItems": 100, "items": IDENTIFIER},
        "approvalUrl": {"type": "string"},
    },
    (
        "operationId",
        "action",
        "status",
        "expiresAt",
        "summary",
        "diff",
        "referenceIds",
        "approvalUrl",
    ),
)


def approval_operations() -> list[ApprovalLifecycleOperation]:
    """Register the two protocol contracts for approval status and actual application.

    The original employee's Django installation transaction decides approved changes and receipts.
    """
    inputs = object_schema({**WORKSPACE, "operationId": IDENTIFIER}, ("workspaceId", "operationId"))
    outputs = object_schema(_STATE)
    return [
        ApprovalLifecycleOperation(
            operation_id=GET_MCP_OPERATION,
            effect="query",
            input_schema=inputs,
            output_schema=outputs,
            allowed_output_fields=frozenset(_STATE),
            mcp_eligible=True,
        ),
        ApprovalLifecycleOperation(
            operation_id=COMMIT_MCP_OPERATION,
            effect="approval",
            input_schema=inputs,
            output_schema=outputs,
            allowed_output_fields=frozenset(_STATE),
            mcp_eligible=True,
        ),
    ]

"""MCP 审批状态与原授权提交的协议接口。"""

from sqlalchemy.ext.asyncio import AsyncSession

from ..services.mcp_operations import (
    COMMIT_MCP_OPERATION,
    BusinessOperation,
    EmployeeCall,
    JsonObject,
)
from ..service import Problem
from .queries import IDENTIFIER, object_schema, query_operation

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


async def _approval_dispatch(
    _session: AsyncSession, _call: EmployeeCall, _args: JsonObject
) -> JsonObject:
    """审批协议由分派器在绑定当前目录的事务内处理。"""
    raise Problem(503, "UNAVAILABLE", "Approval dispatcher is unavailable")


def approval_operations() -> list[BusinessOperation]:
    status = query_operation(
        GET_MCP_OPERATION,
        _approval_dispatch,
        inputs={"operationId": IDENTIFIER},
        required=("operationId",),
        outputs=_STATE,
    )
    return [
        status,
        BusinessOperation(
            operation_id=COMMIT_MCP_OPERATION,
            effect="approval",
            input_schema=status.input_schema,
            output_schema=status.output_schema,
            allowed_output_fields=status.allowed_output_fields,
            authorize=status.authorize,
            execute=_approval_dispatch,
            mcp_eligible=True,
        ),
    ]

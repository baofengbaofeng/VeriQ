"""以当前员工身份验证 MCP 工具参数，在授权快照内执行已登记操作。"""

from dataclasses import dataclass
from logging import WARNING
from urllib.parse import urlencode

from jsonschema import Draft202012Validator
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.oauth import OAuthIdentity, resolve_employee
from ..db import Database
from ..log import log
from ..service import Problem, lock_installation, now
from ..services.mcp_approval import ApprovalBinding, ApprovalService
from ..services.mcp_operations import COMMIT_MCP_OPERATION, EmployeeCall, JsonObject
from .approvals import APPROVAL_PREVIEW_SCHEMA, GET_MCP_OPERATION
from .catalog import Tool


@dataclass(frozen=True)
class McpCaller:
    """HTTP 层已验证的授权与数据库会话，不由模型参数构造。"""

    identity: OAuthIdentity
    session_id: str


def _failure(request_id: str, code: str, message: str, retryable: bool = False) -> JsonObject:
    """工具错误仅带受控字段，不回显原请求或未验证的异常。"""
    return {
        "requestId": request_id,
        "error": {"code": code, "message": message, "retryable": retryable},
    }


async def dispatch_tool(
    name: str,
    args: JsonObject,
    caller: McpCaller,
    *,
    tools: dict[str, Tool],
    approvals: dict[str, ApprovalBinding],
    public_url: str,
    db: Database,
    request_id: str,
) -> JsonObject:
    """在只读快照或审批事务内执行当前已发布工具。"""
    tool = tools.get(name)
    if tool is None:
        return _failure(request_id, "TOOL_NOT_FOUND", "Tool is not available")
    if not Draft202012Validator(tool.input_schema).is_valid(args):
        return _failure(request_id, "INVALID_ARGUMENTS", "Arguments do not match the tool schema")
    if tool.operation.effect == "async" and tool.operation.operation_id != "validateResource":
        return _failure(request_id, "TOOL_NOT_AVAILABLE", "The operation is not available")
    write = tool.operation.effect != "query" or tool.operation.operation_id == GET_MCP_OPERATION
    try:
        async with db.sessions.begin() if write else db.page_sessions() as session:
            if write:
                await lock_installation(session)
            user, employee_session = await resolve_employee(
                session, caller.identity, caller.session_id
            )
            call = EmployeeCall(user, request_id, caller.identity)
            response = await _invoke(session, tool, call, args, approvals, public_url)
            result = {"requestId": request_id, "data": tool.project(response)}
            if tool.operation.operation_id == COMMIT_MCP_OPERATION:
                result = _commit_result(request_id, result, response)
            if not Draft202012Validator(tool.output_schema).is_valid(result):
                raise ValueError("Operation returned an invalid projection")
        db.record_session_activity(employee_session.id, now())
        return result
    except Problem as problem:
        return _failure(
            request_id,
            problem.code,
            problem.message,
            problem.status == 429 or problem.status >= 500,
        )
    except (SQLAlchemyError, KeyError, TypeError, ValueError):
        log("_undef", "mcp.tool_failed", level=WARNING, tool=name)
        return _failure(request_id, "UNAVAILABLE", "Tool result is unavailable", True)


async def _invoke(
    session: AsyncSession,
    tool: Tool,
    call: EmployeeCall,
    args: JsonObject,
    approvals: dict[str, ApprovalBinding],
    public_url: str,
) -> JsonObject:
    operation = tool.operation
    state = ApprovalService(session, approvals)
    if operation.operation_id == GET_MCP_OPERATION:
        return await state.get_operation(call, args["workspaceId"], args["operationId"])
    if operation.operation_id == COMMIT_MCP_OPERATION:
        return await state.commit_operation(call, args["workspaceId"], args["operationId"])
    if operation.effect == "approval":
        payload = {key: value for key, value in args.items() if key != "clientRequestId"}
        preview = await state.prepare_operation(
            call, approvals[tool.manifest.name], payload, args["clientRequestId"]
        )
        query = urlencode(
            {"workspaceId": args["workspaceId"], "operationId": preview["operationId"]}
        )
        result = {**preview, "approvalUrl": f"{public_url}/integrations/mcp/review?{query}"}
        if not Draft202012Validator(APPROVAL_PREVIEW_SCHEMA).is_valid(result):
            raise ValueError("Operation returned an invalid approval preview")
        return result
    await operation.authorize(session, call.user, args)
    return await operation.execute(session, call, args)


def _commit_result(request_id: str, output: JsonObject, response: JsonObject) -> JsonObject:
    """通过返回值报告拒绝状态，让过期或基准失效可以在当前事务保存。"""
    status = response["status"]
    if status == "APPLIED":
        return output
    code, message = {
        "PENDING_APPROVAL": ("APPROVAL_REQUIRED", "Approve the operation in VeriQ Web first"),
        "EXPIRED": ("OPERATION_EXPIRED", "Operation approval has expired"),
        "REJECTED": ("OPERATION_REJECTED", "Operation was rejected"),
        "STALE": ("OPERATION_STALE", "Prepare a new operation using the current state"),
    }[status]
    return _failure(
        request_id, response.get("staleCode", code), response.get("staleMessage", message)
    )

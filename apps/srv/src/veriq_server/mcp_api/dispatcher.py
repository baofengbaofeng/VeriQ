"""分派器以当前员工身份调用已发布工具，先验证入参，再于授权事务内校验输出投影和回执结构。"""

from asyncio import CancelledError
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from logging import WARNING
from urllib.parse import urlencode

from jsonschema import Draft202012Validator
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from ..audit_context import (
    audit_actor,
    audit_request,
    authorized_audit_workspace,
    bind_authenticated_actor,
)
from ..auth.oauth import OAuthIdentity, resolve_employee
from ..db import Database
from ..log import log
from ..operation_audit import mcp_operation_event
from ..service import Problem, lock_installation, now
from ..services.mcp_approval import ApprovalBinding, ApprovalService
from ..services.mcp_operations import COMMIT_MCP_OPERATION, EmployeeCall, JsonObject
from ..services.operation_audit import record_operation_audit
from .approvals import APPROVAL_PREVIEW_SCHEMA, GET_MCP_OPERATION
from .catalog import Tool


@dataclass(frozen=True)
class McpCaller:
    """携带 HTTP 层已验证的 OAuth 身份和内部会话标识，供分派器在业务事务中重新解析当前员工。"""

    identity: OAuthIdentity
    session_id: str


@dataclass(frozen=True)
class McpDispatchContext:
    """保存由同一个 MCP 应用创建的目录、审批绑定和数据库句柄，让请求参数只携带当前工具和员工身份。"""

    tools: dict[str, Tool]
    approvals: dict[str, ApprovalBinding]
    public_url: str
    db: Database


def _failure(request_id: str, code: str, message: str, retryable: bool = False) -> JsonObject:
    """工具错误始终带请求标识、稳定错误码和可重试标记，消息由服务端提供以避免回显原始请求。"""
    return {
        "requestId": request_id,
        "error": {"code": code, "message": message, "retryable": retryable},
    }


async def dispatch_tool(
    name: str,
    args: JsonObject,
    caller: McpCaller,
    *,
    context: McpDispatchContext,
    request_id: str,
) -> JsonObject:
    """在分派和业务事务结束后追加 MCP 操作记录，关联原有结构化工具响应。"""
    tool = context.tools.get(name)
    with audit_request():
        bind_authenticated_actor("USER", caller.identity.user_id)
        status = 500
        try:
            result, status = await _dispatch_tool(tool, args, caller, context, request_id)
            return result
        except CancelledError:
            status = 499
            raise
        finally:
            requested = args.get("workspaceId")
            scope = authorized_audit_workspace(requested) if isinstance(requested, str) else None
            await record_operation_audit(
                context.db,
                mcp_operation_event(
                    request_id=request_id,
                    actor=audit_actor(),
                    operation=tool.operation.operation_id if tool else "unknown",
                    workspace_id=scope,
                    status=status,
                ),
            )


async def _dispatch_tool(
    tool: Tool | None,
    args: JsonObject,
    caller: McpCaller,
    context: McpDispatchContext,
    request_id: str,
) -> tuple[JsonObject, int]:
    """普通查询使用只读快照，审批查询等可能保存状态的操作使用安装锁保护的写事务并复核员工身份。"""
    if tool is None:
        return _failure(request_id, "TOOL_NOT_FOUND", "Tool is not available"), 404
    if not Draft202012Validator(tool.input_schema).is_valid(args):
        return (
            _failure(request_id, "INVALID_ARGUMENTS", "Arguments do not match the tool schema"),
            400,
        )
    if tool.operation.effect == "async" and tool.operation.operation_id != "validateResource":
        return _failure(request_id, "TOOL_NOT_AVAILABLE", "The operation is not available"), 409
    try:
        async with _tool_transaction(context.db, tool) as session:
            user, employee_session = await resolve_employee(
                session, caller.identity, caller.session_id
            )
            bind_authenticated_actor("USER", user.id)
            call = EmployeeCall(user, request_id, caller.identity)
            result = _project_response(
                tool,
                request_id,
                await _invoke(
                    ApprovalService(session, context.approvals),
                    tool,
                    call,
                    args,
                    context.public_url,
                ),
            )
        context.db.record_session_activity(employee_session.id, now())
        return result, 409 if "error" in result else 200
    except Problem as problem:
        return (
            _failure(
                request_id,
                problem.code,
                problem.message,
                problem.status == 429 or problem.status >= 500,
            ),
            problem.status,
        )
    except (SQLAlchemyError, KeyError, TypeError, ValueError):
        log("_undef", "mcp.tool_failed", level=WARNING, tool=tool.manifest.name)
        return _failure(request_id, "UNAVAILABLE", "Tool result is unavailable", True), 500


@asynccontextmanager
async def _tool_transaction(db: Database, tool: Tool) -> AsyncIterator[AsyncSession]:
    """可能写入的工具先取得安装锁，已复核的员工身份一直保留到提交。"""
    write = tool.operation.effect != "query" or tool.operation.operation_id == GET_MCP_OPERATION
    async with db.sessions.begin() if write else db.page_sessions() as session:
        if write:
            await lock_installation(session)
        yield session


def _project_response(tool: Tool, request_id: str, response: JsonObject) -> JsonObject:
    """在提交事务前按照已发布工具清单裁剪响应，同时检验成功数据和审批未生效时返回的标准错误信封。"""
    result = {"requestId": request_id, "data": tool.project(response)}
    if tool.operation.operation_id == COMMIT_MCP_OPERATION:
        result = _commit_result(request_id, result, response)
    if not Draft202012Validator(tool.output_schema).is_valid(result):
        raise ValueError("Operation returned an invalid projection")
    return result


async def _invoke(
    state: ApprovalService,
    tool: Tool,
    call: EmployeeCall,
    args: JsonObject,
    public_url: str,
) -> JsonObject:
    operation = tool.operation
    if operation.operation_id == GET_MCP_OPERATION:
        return await state.get_operation(call, args["workspaceId"], args["operationId"])
    if operation.operation_id == COMMIT_MCP_OPERATION:
        return await state.commit_operation(call, args["workspaceId"], args["operationId"])
    if operation.effect == "approval":
        payload = {key: value for key, value in args.items() if key != "clientRequestId"}
        preview = await state.prepare_operation(
            call, state.bindings[tool.manifest.name], payload, args["clientRequestId"]
        )
        query = urlencode(
            {"workspaceId": args["workspaceId"], "operationId": preview["operationId"]}
        )
        result = {**preview, "approvalUrl": f"{public_url}/integrations/mcp/review?{query}"}
        if not Draft202012Validator(APPROVAL_PREVIEW_SCHEMA).is_valid(result):
            raise ValueError("Operation returned an invalid approval preview")
        return result
    await operation.authorize(state.session, call.user, args)
    return await operation.execute(state.session, call, args)


def _commit_result(request_id: str, output: JsonObject, response: JsonObject) -> JsonObject:
    """将等待审批、过期或基准失效转换成错误响应并正常返回，让事务能够持久化相应的审批状态。"""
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

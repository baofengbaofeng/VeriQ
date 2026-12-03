"""分派器以当前员工身份调用已发布工具，先验证入参，再于授权事务内校验输出投影和回执结构。"""

from asyncio import CancelledError
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from logging import WARNING
from urllib.parse import urlencode

from django.db import DatabaseError
from jsonschema import Draft202012Validator

from srv.operations.audit_context import (
    audit_actor,
    audit_request,
    authorized_audit_workspace,
    bind_authenticated_actor,
)
from srv.accounts.auth.oauth import OAuthIdentity
from srv.persistence.db import Database
from srv.core.log import log
from srv.operations.operation_audit import mcp_operation_event
from srv.core.clock import now
from srv.core.problem import Problem
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.mcp_api.approval_rules import ApprovalBinding
from srv.mcp_api.approval_orm import OrmApprovals
from srv.mcp_api.operations import (
    COMMIT_MCP_OPERATION,
    JsonObject,
    OrmApprovalCall,
    OrmApprovalOperation,
    OrmQueueOperation,
    OrmReadOperation,
)
from srv.operations.services.operation_audit import record_operation_audit
from srv.mcp_api.approvals import APPROVAL_PREVIEW_SCHEMA, GET_MCP_OPERATION
from srv.mcp_api.catalog import Tool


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
    """在工具分派及业务事务结束后追加操作审计，以已核验员工和工作区归属关联原请求及结果状态。"""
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
        result, session_id = await _orm_tool(tool, args, caller, context, request_id)
        context.db.record_session_activity(session_id, now())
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
    except (DatabaseError, KeyError, TypeError, ValueError):
        log("_undef", "mcp.tool_failed", level=WARNING, tool=tool.manifest.name)
        return _failure(request_id, "UNAVAILABLE", "Tool result is unavailable", True), 500


async def _orm_tool(
    tool: Tool,
    args: JsonObject,
    caller: McpCaller,
    context: McpDispatchContext,
    request_id: str,
) -> tuple[JsonObject, str]:
    """在 Django 事务中同时复核员工授权、执行业务和验证工具响应，作业队列只在成功提交后发出唤醒。"""
    alias = orm_alias(context.db.settings)
    from srv.accounts.oauth_orm import resolve_native_oauth

    operation = tool.operation
    after_commit: list[Callable[[], Awaitable[None]]] = []

    def execute() -> tuple[JsonObject, str, Callable[[], None] | None]:
        employee, session = resolve_native_oauth(alias, caller.identity, caller.session_id)
        bind_authenticated_actor("USER", employee.business_id)
        wake = None
        if isinstance(operation, OrmQueueOperation):
            data, wake = operation.enqueue(alias, employee.business_id, context.db, args)
        elif isinstance(operation, OrmReadOperation):
            data = operation.read(alias, employee.business_id, args)
        else:
            state = OrmApprovals(
                OrmApprovalCall(
                    alias, employee.business_id, caller.identity, context.db, after_commit.append
                ),
                context.approvals,
            )
            data = _orm_approval(state, tool, args, context.public_url)
        return _project_response(tool, request_id, data), session.business_id, wake

    response = await run_orm_transaction(
        alias,
        execute,
        lock_installation=not isinstance(operation, OrmReadOperation),
    )
    result, session_id, wake = response
    if wake is not None:
        wake()
    for callback in after_commit:
        await callback()
    return result, session_id


def _orm_approval(state: OrmApprovals, tool: Tool, args: JsonObject, public_url: str) -> JsonObject:
    if tool.operation.operation_id == GET_MCP_OPERATION:
        return state.get(args)
    if tool.operation.operation_id == COMMIT_MCP_OPERATION:
        return state.commit(args)
    assert isinstance(tool.operation, OrmApprovalOperation)
    payload = {key: value for key, value in args.items() if key != "clientRequestId"}
    preview = state.prepare(tool.manifest.name, payload, args["clientRequestId"])
    return _preview_link(public_url, args["workspaceId"], preview)


def _project_response(tool: Tool, request_id: str, response: JsonObject) -> JsonObject:
    """在提交事务前按照已发布工具清单裁剪响应，同时检验成功数据和审批未生效时返回的标准错误信封。"""
    result = {"requestId": request_id, "data": tool.project(response)}
    if tool.operation.operation_id == COMMIT_MCP_OPERATION:
        result = _commit_result(request_id, result, response)
    if not Draft202012Validator(tool.output_schema).is_valid(result):
        raise ValueError("Operation returned an invalid projection")
    return result


def _preview_link(public_url: str, workspace_id: str, preview: JsonObject) -> JsonObject:
    query = urlencode({"workspaceId": workspace_id, "operationId": preview["operationId"]})
    result = {**preview, "approvalUrl": f"{public_url}/integrations/mcp/review?{query}"}
    if not Draft202012Validator(APPROVAL_PREVIEW_SCHEMA).is_valid(result):
        raise ValueError("Operation returned an invalid approval preview")
    return result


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

"""以当前员工身份验证 MCP 工具参数，在授权快照内执行已登记操作。"""

from dataclasses import dataclass
from logging import WARNING

from jsonschema import Draft202012Validator
from sqlalchemy.exc import SQLAlchemyError

from ..auth.oauth import OAuthIdentity, resolve_employee
from ..db import Database
from ..log import log
from ..service import Problem, now
from ..services.mcp_operations import EmployeeCall, JsonObject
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
    db: Database,
    request_id: str,
) -> JsonObject:
    """只执行已经实现且明确公开的查询，写入留待相应审批或作业路径接通。"""
    tool = tools.get(name)
    if tool is None:
        return _failure(request_id, "TOOL_NOT_FOUND", "Tool is not available")
    if not Draft202012Validator(tool.input_schema).is_valid(args):
        return _failure(request_id, "INVALID_ARGUMENTS", "Arguments do not match the tool schema")
    if tool.operation.effect != "query":
        return _failure(request_id, "TOOL_NOT_AVAILABLE", "The operation is not available")
    try:
        async with db.page_sessions() as session:
            user, employee_session = await resolve_employee(
                session, caller.identity, caller.session_id
            )
            call = EmployeeCall(user, request_id, caller.identity)
            await tool.operation.authorize(session, call, args)
            data = tool.project(await tool.operation.execute(session, call, args))
            result = {"requestId": request_id, "data": data}
            if not Draft202012Validator(tool.output_schema).is_valid(result):
                raise ValueError("Operation returned an invalid projection")
        db.record_session_activity(employee_session.id, now())
        return result
    except Problem as problem:
        return _failure(request_id, problem.code, problem.message, problem.status >= 500)
    except (SQLAlchemyError, KeyError, TypeError, ValueError):
        log("_undef", "mcp.tool_failed", level=WARNING, tool=name)
        return _failure(request_id, "UNAVAILABLE", "Tool result is unavailable", True)

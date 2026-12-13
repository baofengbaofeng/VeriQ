"""The dispatcher calls published tools under the current employee identity.

It validates arguments first, then checks the output projection and receipt shape in the authorized
transaction.
"""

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
from srv.mcp_api.operations import (
    COMMIT_MCP_OPERATION,
    ExternalOperation,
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
    """Carry the OAuth identity verified at the HTTP layer and the internal session ID.

    The dispatcher resolves the current employee again within the business transaction.
    """

    identity: OAuthIdentity
    session_id: str
    refresh: Callable[[], Awaitable[OAuthIdentity]] | None = None


@dataclass(frozen=True)
class McpDispatchContext:
    """Store the catalog, approval bindings, and database handle created by the same MCP app.

    Request parameters then carry only the current tool and employee identity.
    """

    tools: dict[str, Tool]
    approvals: dict[str, ApprovalBinding]
    public_url: str
    db: Database


def _failure(request_id: str, code: str, message: str, retryable: bool = False) -> JsonObject:
    """Tool errors always carry a request ID, stable error code, and retryable flag.

    Messages come from the server to avoid echoing the original request.
    """
    return {
        "requestId": request_id,
        "error": {"code": code, "message": message, "retryable": retryable},
    }


async def dispatch_tool(
    name: str,
    args: JsonObject | None,
    caller: McpCaller,
    *,
    context: McpDispatchContext,
    request_id: str,
) -> JsonObject:
    """Append an operation audit after tool dispatch and the business transaction finish.

    The verified employee and workspace ownership correlate the original request and result status.
    """
    tool = context.tools.get(name)
    with audit_request():
        bind_authenticated_actor("USER", caller.identity.user_id)
        status = 500
        try:
            if args is None:
                status = 400
                return _failure(request_id, "INVALID_ARGUMENTS", "Dataset input is invalid")
            result, status = await _dispatch_tool(tool, args, caller, context, request_id)
            return result
        except CancelledError:
            status = 499
            raise
        finally:
            requested = args.get("workspaceId") if args is not None else None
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
    """Ordinary queries use a read-only snapshot.

    Operations that may persist state, such as approval queries, use an installation-locked write
    transaction and recheck employee identity.
    """
    if tool is None:
        return _failure(request_id, "TOOL_NOT_FOUND", "Tool is not available"), 404
    if not Draft202012Validator(tool.input_schema).is_valid(args):
        return (
            _failure(request_id, "INVALID_ARGUMENTS", "Arguments do not match the tool schema"),
            400,
        )
    if (
        tool.operation.effect == "async"
        and not isinstance(tool.operation, ExternalOperation)
        and tool.operation.operation_id != "validateResource"
    ):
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
    """Recheck employee authorization, execute business logic, and validate the tool response in one transaction.

    The job queue wakes only after a successful commit.
    """
    alias = orm_alias(context.db.settings)
    # Both services bind Django models after the installation alias initializes the registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.accounts.oauth_orm import resolve_native_oauth

    operation = tool.operation
    if isinstance(operation, ExternalOperation):
        data, session_id = await operation.perform(
            context.db, caller.identity, caller.session_id, args, caller.refresh
        )
        return _project_response(tool, request_id, data), session_id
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
            data = _orm_approval(
                OrmApprovalCall(
                    alias, employee.business_id, caller.identity, context.db, after_commit.append
                ),
                context,
                tool,
                args,
            )
        return _project_response(tool, request_id, data), session.business_id, wake

    result, session_id, wake = await run_orm_transaction(
        alias,
        execute,
        lock_installation=not isinstance(operation, OrmReadOperation),
    )
    if wake is not None:
        wake()
    for callback in after_commit:
        await callback()
    return result, session_id


def _orm_approval(
    call: OrmApprovalCall, context: McpDispatchContext, tool: Tool, args: JsonObject
) -> JsonObject:
    # The application registry is ready inside the business transaction.
    from srv.mcp_api.approval_orm import OrmApprovals  # pylint: disable=import-outside-toplevel

    state = OrmApprovals(call, context.approvals)
    if tool.operation.operation_id == GET_MCP_OPERATION:
        return state.get(args)
    if tool.operation.operation_id == COMMIT_MCP_OPERATION:
        return state.commit(args)
    assert isinstance(tool.operation, OrmApprovalOperation)
    payload = {key: value for key, value in args.items() if key != "clientRequestId"}
    preview = state.prepare(tool.manifest.name, payload, args["clientRequestId"])
    return _preview_link(context.public_url, args["workspaceId"], preview)


def _project_response(tool: Tool, request_id: str, response: JsonObject) -> JsonObject:
    """Trim the response per the published tool manifest before committing.

    Success data and the standard error envelope returned when approval is not yet effective are both
    validated.
    """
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
    """Convert pending approval, expiry, or stale baseline into an error response and return normally.

    The transaction can then persist the corresponding approval state.
    """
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

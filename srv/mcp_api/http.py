"""Employee OAuth-protected stateless Streamable HTTP entry point.

It reuses the SDK's messages, negotiation, and request body limits.
"""

import json
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from contextvars import ContextVar
from time import monotonic
from typing import Protocol, cast
from uuid import uuid4
from urllib.parse import urlsplit

from asgiref.sync import sync_to_async
from django.db import DatabaseError
from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.server.transport_security import TransportSecuritySettings
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.types import Message, Receive, Scope, Send

from srv.operations.audit_context import audit_actor, audit_request, bind_authenticated_actor
from srv.accounts.auth.oauth import OAuthIdentity, OAuthVerifier
from srv.persistence.db import Database
from srv.core.log import log
from srv.core.logging_context import inbound_trace, use_trace
from srv.operations.operation_audit import mcp_operation_event
from srv.core.problem import Problem
from srv.mcp_api.operations import JsonObject
from srv.operations.services.operation_audit import record_operation_audit
from srv.execution.services.server_compilation import embedded_compilers
from srv.config.settings import Settings
from srv.mcp_api.configuration import approval_bindings, configured_tools
from srv.mcp_api.dispatcher import McpCaller, McpDispatchContext, dispatch_tool
from srv.persistence.django_orm import orm_alias
from srv.resources.datasets.numbers import dataset_decimal

_OAUTH_RESOURCE_DISCOVERY = "/.well-known/oauth-protected-resource/mcp"

type _ListToolsHandler = Callable[[types.ListToolsRequest], Awaitable[types.ListToolsResult]]
type _CallToolHandler = Callable[[str, JsonObject], Awaitable[types.CallToolResult]]


class _ToolRegistration(Protocol):
    """The pinned SDK's two tool decorators return callbacks unchanged after registration.

    Only the async signatures this service actually uses are declared here.
    """

    def list_tools(self) -> Callable[[_ListToolsHandler], _ListToolsHandler]:
        """Declare the registration signature of the verified tool catalog.

        A concrete request object identifies client discovery and distinguishes SDK internal refresh.
        """
        ...

    def call_tool(self, *, validate_input: bool) -> Callable[[_CallToolHandler], _CallToolHandler]:
        """Register an async callback receiving the tool name and arguments.

        With SDK input validation disabled, the business dispatcher validates and returns structured
        errors.
        """
        ...


type _ProtocolAudit = Callable[[str, int, str | None], Awaitable[str]]


def _audited_send(send: Send, audit_protocol: _ProtocolAudit, actor_id: str) -> Send:
    start_message: Message | None = None

    async def with_audit(message: Message, operation: str, status: int) -> Message:
        request_id = await audit_protocol(operation, status, actor_id)
        return {
            **message,
            "headers": [
                *message.get("headers", ()),
                (b"x-request-id", request_id.encode("ascii")),
            ],
        }

    async def observed_send(message: Message) -> None:
        nonlocal start_message
        if message["type"] == "http.response.start":
            if message["status"] >= 400:
                message = await with_audit(message, "transport", message["status"])
            elif any(
                key.lower() == b"content-type" and value.startswith(b"application/json")
                for key, value in message.get("headers", ())
            ):
                start_message = message
                return
        if message["type"] == "http.response.body" and start_message is not None:
            body = message.get("body", b"")
            if len(body) <= 128 * 1024 and not message.get("more_body", False):
                try:
                    result = json.loads(body)
                except (ValueError, RecursionError):
                    result = None
                if (
                    isinstance(result, dict)
                    and result.get("jsonrpc") == "2.0"
                    and isinstance(result.get("error"), dict)
                ):
                    start_message = await with_audit(start_message, "protocol", 400)
            await send(start_message)
            start_message = None
        await send(message)

    return observed_send


class _DecimalToken(str):
    """Distinguish raw JSON decimal tokens from ordinary quoted strings."""


async def _valid_dataset_input(server: Server, arguments: JsonObject) -> bool:
    """Inspect the original bytes cached by the SDK under its 128 KiB request limit.

    The SDK has already converted decimal literals to floats. A rounded value must never become
    the frozen proposal, even when the tool is exposed under a configured alias.
    """
    change = arguments.get("change")
    content = change.get("content") if isinstance(change, dict) else None
    if not isinstance(content, dict) or content.get("kind") != "DATASET":
        return True
    request = server.request_context.request
    if not isinstance(request, Request):
        return False
    try:
        message = json.loads((await request.body()).decode("utf-8"), parse_float=_DecimalToken)
        # Only the proposed change is subject to the dataset contract. The JSON-RPC ID and
        # metadata belong to the transport and may have different numeric conventions.
        pending = [message["params"]["arguments"]["change"]]
        while pending:
            value = pending.pop()
            if isinstance(value, _DecimalToken):
                dataset_decimal(value)
            elif isinstance(value, dict):
                pending.extend(value.values())
            elif isinstance(value, list):
                pending.extend(value)
    except (KeyError, TypeError, ValueError, RecursionError):
        return False
    return True


def _register_tools(
    server: Server,
    dispatch_context: McpDispatchContext,
    selected_caller: ContextVar[McpCaller],
    audit_protocol: _ProtocolAudit,
) -> None:
    tools = dispatch_context.tools

    @cast(_ToolRegistration, server).list_tools()
    async def list_tools(request: types.ListToolsRequest) -> types.ListToolsResult:
        """Generate tool definitions from the same verified catalog.

        The business side-effect kind determines the read-only hint, keeping discovery and dispatch
        constraints aligned.
        """
        results = [
            types.Tool(
                name=name,
                description=tool.manifest.description,
                inputSchema=tool.input_schema,
                outputSchema=tool.output_schema,
                annotations=types.ToolAnnotations(readOnlyHint=tool.operation.effect == "query"),
            )
            for name, tool in tools.items()
        ]
        # At registration the SDK adapts the callback by concrete request type; internal refresh is
        # represented by an empty request, and only actual client discovery needs auditing.
        if request is not None:
            await audit_protocol("list-tools", 200, selected_caller.get().identity.user_id)
        return types.ListToolsResult(tools=results)

    @cast(_ToolRegistration, server).call_tool(validate_input=False)
    async def call_tool(name: str, arguments: JsonObject) -> types.CallToolResult:
        """Create an independent request ID for each tool call and let the shared dispatcher validate contracts.

        The returned structured result carries the same ID.
        """
        started = monotonic()
        caller, request_id = selected_caller.get(), str(uuid4())
        with use_trace(inbound_trace({}, request_id)):
            tool = tools.get(name)
            valid = (
                tool is None
                or tool.operation.operation_id not in {"createResource", "updateDraft"}
                or await _valid_dataset_input(server, arguments)
            )
            result = await dispatch_tool(
                name,
                arguments if valid else None,
                caller,
                context=dispatch_context,
                request_id=request_id,
            )
            log(
                "_undef",
                "mcp.tool_completed",
                tool=name if name in tools else "unknown",
                employee_id=caller.identity.user_id,
                outcome_code=result.get("error", {}).get("code", "OK"),
                duration_ms=round((monotonic() - started) * 1000),
            )
        return types.CallToolResult(
            content=[types.TextContent(type="text", text=json.dumps(result, ensure_ascii=False))],
            structuredContent=result,
            isError="error" in result,
        )


def _protocol_auditor(db: Database) -> _ProtocolAudit:
    async def audit_protocol(operation: str, status: int, actor_id: str | None = None) -> str:
        """Record discovery or pre-dispatch rejections with a fixed protocol name and result status.

        The audit correlates only the verified identity and independent request ID.
        """
        request_id = str(uuid4())
        with use_trace(inbound_trace({}, request_id)), audit_request():
            if actor_id is not None:
                bind_authenticated_actor("USER", actor_id)
            await record_operation_audit(
                db,
                mcp_operation_event(
                    request_id=request_id,
                    actor=audit_actor(),
                    operation=operation,
                    status=status,
                    workspace_id=None,
                ),
            )
        return request_id

    return audit_protocol


def _session_manager(
    settings: Settings,
    db: Database,
    selected_caller: ContextVar[McpCaller],
    audit_protocol: _ProtocolAudit,
    security: TransportSecuritySettings,
) -> StreamableHTTPSessionManager:
    tools = configured_tools(settings)
    dispatch_context = McpDispatchContext(tools, approval_bindings(tools), settings.public_url, db)
    server: Server = Server("VeriQ")

    _register_tools(server, dispatch_context, selected_caller, audit_protocol)

    return StreamableHTTPSessionManager(
        server,
        stateless=True,
        json_response=True,
        security_settings=security,
        max_request_body_size=128 * 1024,
    )


def create_mcp_app(settings: Settings, db: Database) -> Starlette:
    """Assemble the standalone MCP ASGI service.

    It authenticates each request and manages this process's local compilation workers.
    """
    profile = settings.mcp
    if profile is None:
        raise ValueError("MCP is not configured")
    alias = orm_alias(settings)
    # OAuth binds registered employee models after orm_alias initializes Django.
    # pylint: disable-next=import-outside-toplevel
    from srv.accounts.oauth_orm import establish_native_oauth

    establish_employee = sync_to_async(establish_native_oauth, thread_sensitive=False)
    domain = urlsplit(profile.resource_url)
    origin = f"{domain.scheme}://{domain.netloc}"
    verifier = OAuthVerifier(profile.oauth, mcp_client_ids=profile.allowed_client_ids)
    selected_caller: ContextVar[McpCaller] = ContextVar("veriq_mcp_caller")
    audit_protocol = _protocol_auditor(db)
    manager = _session_manager(
        settings,
        db,
        selected_caller,
        audit_protocol,
        TransportSecuritySettings(allowed_hosts=[domain.netloc], allowed_origins=[origin]),
    )

    # The wrapper exposes a single entry point for protected requests.
    class ProtectedEndpoint:  # pylint: disable=too-few-public-methods
        """Handle MCP routes as an ASGI callable that preserves the raw channel.

        The raw send/receive channel and streaming response control the SDK needs are preserved.
        """

        async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
            """Validate Host, Origin, and employee authorization before handing off to the SDK.

            The employee identity is cleared from the context after this request.
            """
            request = Request(scope, receive)

            async def reject(
                status: int, code: str, extra_headers: dict[str, str] | None = None
            ) -> None:
                request_id = await audit_protocol("transport", status, None)
                await JSONResponse(
                    {"error": code},
                    status_code=status,
                    headers={**(extra_headers or {}), "X-Request-Id": request_id},
                )(scope, receive, send)

            if request.headers.get("host") != domain.netloc or (
                (observed := request.headers.get("origin")) is not None and observed != origin
            ):
                await reject(403, "INVALID_ORIGIN")
                return
            try:
                values = request.headers.getlist("authorization")
                identity = await verifier.verify(values[0] if len(values) == 1 else "")
                session_id = await establish_employee(alias, settings.session_hours, identity)
            except Problem as problem:
                headers = (
                    {
                        "WWW-Authenticate": f'Bearer resource_metadata="{origin}{_OAUTH_RESOURCE_DISCOVERY}"'
                    }
                    if problem.status == 401
                    else {}
                )
                await reject(problem.status, problem.code, headers)
                return
            except DatabaseError:
                await reject(503, "UNAVAILABLE")
                return

            async def refresh() -> OAuthIdentity:
                """Reconfirm the current employee grant between external operation phases."""
                current = await verifier.verify(values[0])
                if current.user_id != identity.user_id or current.key != identity.key:
                    raise Problem(
                        401, "EMPLOYEE_SESSION_REQUIRED", "Employee authorization changed"
                    )
                return current

            token = selected_caller.set(McpCaller(identity, session_id, refresh))
            try:
                await manager.handle_request(
                    scope, receive, _audited_send(send, audit_protocol, identity.user_id)
                )
            finally:
                selected_caller.reset(token)

    async def metadata(_request: Request) -> JSONResponse:
        """Resource discovery publishes only the canonical resource URL and login issuer.

        Employee scope and Bearer transport type are published too, letting clients establish
        authorization.
        """
        return JSONResponse(
            {
                "resource": profile.resource_url,
                "authorization_servers": [profile.oauth.issuer],
                "scopes_supported": [profile.oauth.scope],
                "bearer_methods_supported": ["header"],
            }
        )

    @asynccontextmanager
    async def lifespan(_app: Starlette) -> AsyncIterator[None]:
        """Start local compilation workers before accepting protocol sessions.

        Shutdown is reversed so claiming stops and running compilations are reclaimed only after
        sessions end.
        """

        async with embedded_compilers(db, settings), manager.run():
            yield

    return Starlette(
        routes=[
            Route("/mcp", ProtectedEndpoint(), methods=["POST", "GET", "DELETE"]),
            Route(_OAUTH_RESOURCE_DISCOVERY, metadata, methods=["GET"]),
        ],
        lifespan=lifespan,
    )

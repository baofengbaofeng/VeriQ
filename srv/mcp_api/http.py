"""员工 OAuth 保护的无状态 Streamable HTTP 入口，复用 SDK 的消息、协商与请求体上限。"""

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
from srv.accounts.auth.oauth import OAuthVerifier
from srv.persistence.db import Database
from srv.core.log import log
from srv.core.logging_context import inbound_trace, use_trace
from srv.operations.operation_audit import mcp_operation_event
from srv.core.problem import Problem
from srv.mcp_api.operations import JsonObject
from srv.operations.services.operation_audit import record_operation_audit
from srv.config.settings import Settings
from srv.mcp_api.configuration import approval_bindings, configured_tools
from srv.mcp_api.dispatcher import McpCaller, McpDispatchContext, dispatch_tool
from srv.persistence.django_orm import orm_alias

_OAUTH_RESOURCE_DISCOVERY = "/.well-known/oauth-protected-resource/mcp"

type _ListToolsHandler = Callable[[types.ListToolsRequest], Awaitable[types.ListToolsResult]]
type _CallToolHandler = Callable[[str, JsonObject], Awaitable[types.CallToolResult]]


class _ToolRegistration(Protocol):
    """锁定版 SDK 的两个工具装饰器注册后原样返回回调，此处仅声明本服务实际使用的异步签名。"""

    def list_tools(self) -> Callable[[_ListToolsHandler], _ListToolsHandler]:
        """声明已验证工具目录的注册签名，以具体请求对象识别客户端发现并区分 SDK 内部刷新。"""
        ...

    def call_tool(self, *, validate_input: bool) -> Callable[[_CallToolHandler], _CallToolHandler]:
        """注册接收工具名和参数的异步回调，关闭 SDK 输入验证时由业务分派器校验并给出结构化错误。"""
        ...


def create_mcp_app(settings: Settings, db: Database) -> Starlette:
    """装配独立的 MCP ASGI 服务，逐次认证请求并管理该进程的本地编译 Worker。"""
    profile = settings.mcp
    if profile is None:
        raise ValueError("MCP is not configured")
    alias = orm_alias(settings)
    from srv.accounts.oauth_orm import establish_native_oauth

    establish_employee = sync_to_async(establish_native_oauth, thread_sensitive=False)
    domain = urlsplit(profile.resource_url)
    origin = f"{domain.scheme}://{domain.netloc}"
    verifier = OAuthVerifier(profile.oauth, mcp_client_ids=profile.allowed_client_ids)
    tools = configured_tools(settings)
    dispatch_context = McpDispatchContext(tools, approval_bindings(tools), settings.public_url, db)
    selected_caller: ContextVar[McpCaller] = ContextVar("veriq_mcp_caller")
    server: Server = Server("VeriQ")

    async def audit_protocol(operation: str, status: int, actor_id: str | None = None) -> str:
        """以固定协议名和结果状态登记发现或分派前的拒绝，审计只关联已核验身份及独立请求编号。"""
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

    @cast(_ToolRegistration, server).list_tools()
    async def list_tools(request: types.ListToolsRequest) -> types.ListToolsResult:
        """从同一份已验证目录生成工具定义，并由业务副作用类型确定只读提示，避免发现结果与分派约束分离。"""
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
        # SDK 注册时依据具体请求类型适配回调，内部刷新以空请求表示，只有实际客户端发现需要审计。
        if request is not None:
            await audit_protocol("list-tools", 200, selected_caller.get().identity.user_id)
        return types.ListToolsResult(tools=results)

    @cast(_ToolRegistration, server).call_tool(validate_input=False)
    async def call_tool(name: str, arguments: JsonObject) -> types.CallToolResult:
        """为每次工具调用建立独立的请求标识，交由共用分派器验证契约，并返回携带相同标识的结构化结果。"""
        started = monotonic()
        caller, request_id = selected_caller.get(), str(uuid4())
        with use_trace(inbound_trace({}, request_id)):
            result = await dispatch_tool(
                name,
                arguments,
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

    manager = StreamableHTTPSessionManager(
        server,
        stateless=True,
        json_response=True,
        security_settings=TransportSecuritySettings(
            allowed_hosts=[domain.netloc], allowed_origins=[origin]
        ),
        max_request_body_size=128 * 1024,
    )

    class ProtectedEndpoint:
        """以 ASGI 可调用对象承接 MCP 路由，保留 SDK 所需的原始收发通道及流响应控制权。"""

        async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
            """先校验 Host、Origin 和员工授权再交给 SDK，完成本次请求后清除上下文中的员工身份。"""
            request = Request(scope, receive)

            async def reject(
                status: int, code: str, extra_headers: dict[str, str] | None = None
            ) -> None:
                request_id = await audit_protocol("transport", status)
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

            start_message: Message | None = None

            async def with_audit(message: Message, operation: str, status: int) -> Message:
                request_id = await audit_protocol(operation, status, identity.user_id)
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

            token = selected_caller.set(McpCaller(identity, session_id))
            try:
                await manager.handle_request(scope, receive, observed_send)
            finally:
                selected_caller.reset(token)

    async def metadata(_request: Request) -> JSONResponse:
        """资源发现只公布规范资源地址、登录签发方、员工作用域与 Bearer 传输方式，供客户端建立授权。"""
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
        """先启动本地编译 Worker 再接收协议会话，逆序退出确保会话结束后才停止领取和回收正在运行的编译。"""
        from srv.execution.services.server_compilation import embedded_compilers

        async with embedded_compilers(db, settings), manager.run():
            yield

    return Starlette(
        routes=[
            Route("/mcp", ProtectedEndpoint(), methods=["POST", "GET", "DELETE"]),
            Route(_OAUTH_RESOURCE_DISCOVERY, metadata, methods=["GET"]),
        ],
        lifespan=lifespan,
    )

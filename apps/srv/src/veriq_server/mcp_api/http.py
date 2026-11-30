"""员工 OAuth 保护的无状态 Streamable HTTP 入口，复用 SDK 的消息、协商与请求体上限。"""

import json
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from contextvars import ContextVar
from time import monotonic
from typing import Protocol, cast
from uuid import uuid4
from urllib.parse import urlsplit

from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.server.transport_security import TransportSecuritySettings
from sqlalchemy.exc import SQLAlchemyError
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.types import Receive, Scope, Send

from ..auth.oauth import OAuthVerifier, establish_employee
from ..db import Database
from ..log import log
from ..logging_context import inbound_trace, use_trace
from ..service import Problem
from ..services.mcp_operations import JsonObject
from ..settings import Settings
from .configuration import approval_bindings, configured_tools
from .dispatcher import McpCaller, McpDispatchContext, dispatch_tool

_OAUTH_RESOURCE_DISCOVERY = "/.well-known/oauth-protected-resource/mcp"

type _ListToolsHandler = Callable[[], Awaitable[list[types.Tool]]]
type _CallToolHandler = Callable[[str, JsonObject], Awaitable[types.CallToolResult]]


class _ToolRegistration(Protocol):
    """锁定版 SDK 的两个工具装饰器注册后原样返回回调，此处仅声明本服务实际使用的异步签名。"""

    def list_tools(self) -> Callable[[_ListToolsHandler], _ListToolsHandler]:
        """以无需协议请求参数的回调提供已校验目录，由 SDK 将返回的工具定义转换成列表响应。"""
        ...

    def call_tool(self, *, validate_input: bool) -> Callable[[_CallToolHandler], _CallToolHandler]:
        """注册接收工具名和参数的异步回调，关闭 SDK 输入验证时由业务分派器校验并给出结构化错误。"""
        ...


def create_mcp_app(settings: Settings, db: Database) -> Starlette:
    """装配独立的 MCP ASGI 服务，逐次认证请求并管理该进程的本地编译 Worker。"""
    profile = settings.mcp
    if profile is None:
        raise ValueError("MCP is not configured")
    domain = urlsplit(profile.resource_url)
    origin = f"{domain.scheme}://{domain.netloc}"
    verifier = OAuthVerifier(profile.oauth, mcp_client_ids=profile.allowed_client_ids)
    tools = configured_tools(settings)
    dispatch_context = McpDispatchContext(tools, approval_bindings(tools), settings.public_url, db)
    selected_caller: ContextVar[McpCaller] = ContextVar("veriq_mcp_caller")
    server: Server = Server("VeriQ")

    @cast(_ToolRegistration, server).list_tools()
    async def list_tools() -> list[types.Tool]:
        """从同一份已验证目录生成工具定义，并由业务副作用类型确定只读提示，避免发现结果与分派约束分离。"""
        return [
            types.Tool(
                name=name,
                description=tool.manifest.description,
                inputSchema=tool.input_schema,
                outputSchema=tool.output_schema,
                annotations=types.ToolAnnotations(readOnlyHint=tool.operation.effect == "query"),
            )
            for name, tool in tools.items()
        ]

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
            if request.headers.get("host") != domain.netloc or (
                (observed := request.headers.get("origin")) is not None and observed != origin
            ):
                await JSONResponse({"error": "INVALID_ORIGIN"}, status_code=403)(
                    scope, receive, send
                )
                return
            try:
                values = request.headers.getlist("authorization")
                identity = await verifier.verify(values[0] if len(values) == 1 else "")
                session_id = await establish_employee(db, settings, identity)
            except Problem as problem:
                headers = (
                    {
                        "WWW-Authenticate": f'Bearer resource_metadata="{origin}{_OAUTH_RESOURCE_DISCOVERY}"'
                    }
                    if problem.status == 401
                    else {}
                )
                await JSONResponse(
                    {"error": problem.code}, status_code=problem.status, headers=headers
                )(scope, receive, send)
                return
            except SQLAlchemyError:
                await JSONResponse({"error": "UNAVAILABLE"}, status_code=503)(scope, receive, send)
                return
            token = selected_caller.set(McpCaller(identity, session_id))
            try:
                await manager.handle_request(scope, receive, send)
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
        from ..services.server_compilation import embedded_compilers

        async with embedded_compilers(db, settings), manager.run():
            yield

    return Starlette(
        routes=[
            Route("/mcp", ProtectedEndpoint(), methods=["POST", "GET", "DELETE"]),
            Route(_OAUTH_RESOURCE_DISCOVERY, metadata, methods=["GET"]),
        ],
        lifespan=lifespan,
    )

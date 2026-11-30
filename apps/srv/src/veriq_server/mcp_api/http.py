"""员工 OAuth 保护的无状态 Streamable HTTP 入口，复用 SDK 的消息、协商与请求体上限。"""

import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from contextvars import ContextVar
from pathlib import Path
from time import monotonic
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
from .catalog import load_catalog, manifest_entries
from .dispatcher import McpCaller, dispatch_tool
from .execution import execution_operations
from .reports import report_operations
from .resources import resource_operations
from .workspaces import workspace_operation


def create_mcp_app(settings: Settings, db: Database) -> Starlette:
    """装配单独的 MCP ASGI 服务，HTTP 请求逐次认证且不启动 Web 或后台队列。"""
    profile = settings.mcp
    if profile is None:
        raise ValueError("MCP is not configured")
    domain = urlsplit(profile.resource_url)
    origin = f"{domain.scheme}://{domain.netloc}"
    discovery = "/.well-known/oauth-protected-resource/mcp"
    verifier = OAuthVerifier(profile.oauth, mcp_client_ids=profile.allowed_client_ids)
    directory = Path(profile.tool_manifest_dir) if profile.tool_manifest_dir else None
    tools = load_catalog(
        manifest_entries(directory),
        [
            workspace_operation(), *resource_operations(settings), *execution_operations(),
            *report_operations(settings),
        ],
    )
    selected_caller: ContextVar[McpCaller] = ContextVar("veriq_mcp_caller")
    server: Server = Server("VeriQ")

    @server.list_tools()  # type: ignore[no-untyped-call, untyped-decorator]
    async def list_tools() -> list[types.Tool]:
        """由已经验证的目录发布各工具的机器可读契约。"""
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

    @server.call_tool(validate_input=False)  # type: ignore[untyped-decorator]
    async def call_tool(name: str, arguments: JsonObject) -> types.CallToolResult:
        """共用分派器校验参数及输出，错误与成功都携带结构化请求标识。"""
        started = monotonic()
        caller, request_id = selected_caller.get(), str(uuid4())
        with use_trace(inbound_trace({}, request_id)):
            result = await dispatch_tool(
                name, arguments, caller, tools=tools, db=db, request_id=request_id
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
        async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
            """认证在 SDK 处理请求前完成，SDK 同时负责协议和会话生命周期。"""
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
                    {"WWW-Authenticate": f'Bearer resource_metadata="{origin}{discovery}"'}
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
        """资源发现只返回客户端建立 OAuth 授权所需的公开元数据。"""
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
        """每个服务实例只拥有一个 SDK 流会话管理器。"""
        async with manager.run():
            yield

    return Starlette(
        routes=[
            Route("/mcp", ProtectedEndpoint(), methods=["POST", "GET", "DELETE"]),
            Route(discovery, metadata, methods=["GET"]),
        ],
        lifespan=lifespan,
    )

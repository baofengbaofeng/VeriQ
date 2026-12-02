"""只给离线协议回归挂载已退役的操作，其余实际请求交给生产 Django ASGI。"""

import asyncio
import re
from collections.abc import AsyncIterator, Iterable, Mapping, Sequence
from contextlib import AsyncExitStack, asynccontextmanager, nullcontext
from socket import socket
from typing import Any

import httpx
from tornado.httpserver import HTTPServer
from tornado.httputil import HTTPServerRequest
from tornado.iostream import StreamClosedError
from tornado.netutil import bind_sockets
from tornado.routing import PathMatches, Rule
from tornado.web import Application, RequestHandler

from control_fixture import listen_control
from legacy_handlers.base import API
from legacy_handlers.bundle import BundleAPI, NativeBundleAPI
from legacy_handlers.import_result import (
    ImportAPI,
    ImportUploadAPI,
    NativeImportAPI,
    NativeImportUploadAPI,
)
from veriq_server.db import Database
from veriq_server.log import log
from veriq_server.logging_context import use_trace
from veriq_server.settings import Settings

_OFFLINE_OPERATIONS: dict[str, tuple[str, type[API]]] = {
    "createBundle": ("bundles", BundleAPI),
    "getBundleManifest": ("bundle-manifest", BundleAPI),
    "downloadBundle": ("bundle-download", BundleAPI),
    "downloadDeviceBundle": ("native-bundle-download", NativeBundleAPI),
    "importOfflineResult": ("result-imports", ImportAPI),
    "importNativeOfflineResult": ("native-result-imports", NativeImportAPI),
    "reserveOfflineUpload": ("result-import-uploads", ImportUploadAPI),
    "uploadOfflineChunk": ("result-import-uploads", ImportUploadAPI),
    "reserveNativeOfflineUpload": ("native-result-import-uploads", NativeImportUploadAPI),
    "uploadNativeOfflineChunk": ("native-result-import-uploads", NativeImportUploadAPI),
}
_CONNECTION_HEADERS = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    }
)


def _request_log(handler: RequestHandler) -> None:
    """退役操作按动作名记录状态和耗时，现行操作沿用 Django 日志。"""
    if not isinstance(handler, API):
        return
    trace = getattr(handler, "trace", None)
    with use_trace(trace) if trace is not None else nullcontext():
        log(
            "_com_request_out",
            "request.finished",
            uri=getattr(handler, "action", "") or "unknown",
            errno=handler.get_status(),
            proc_time=round(handler.request.request_time(), 6),
        )


def _end_to_end(headers: Iterable[tuple[str, str]]) -> list[tuple[str, str]]:
    fields = list(headers)
    connection_fields = {
        token.strip().lower()
        for name, value in fields
        if name.lower() == "connection"
        for token in value.split(",")
    }
    excluded = _CONNECTION_HEADERS | connection_fields
    return [(name, value) for name, value in fields if name.lower() not in excluded]


class _OperationPath(PathMatches):
    def __init__(self, path: str, method: str) -> None:
        parts = re.split(r"\{[^{}]+\}", path)
        pattern = r"([0-9a-fA-F-]{36})".join(map(re.escape, parts))
        super().__init__(re.compile(pattern + r"\Z"))
        self.method = method

    def match(self, request: HTTPServerRequest) -> dict[str, Any] | None:
        if request.method == self.method:
            return super().match(request)
        return None


class _CurrentControl(RequestHandler):
    """同一测试端口透传生产请求，保留原 Cookie、路径、查询、响应字节及断开。"""

    def initialize(self, upstream: httpx.URL, transport: httpx.AsyncHTTPTransport) -> None:
        self.upstream = upstream
        self.transport = transport
        self.forwarding: asyncio.Task[Any] | None = None

    def check_xsrf_cookie(self) -> None:
        """当前请求的防伪检查由 Django 入口完成。"""

    def compute_etag(self) -> None:
        """透传 Django 已生成的缓存校验头。"""

    def on_connection_close(self) -> None:
        if self.forwarding is not None:
            self.forwarding.cancel()

    async def _forward(self) -> None:
        self.forwarding = asyncio.current_task()
        try:
            incoming = httpx.Request(
                self.request.method,
                self.upstream.copy_with(raw_path=self.request.uri.encode("ascii")),
                headers=_end_to_end(self.request.headers.get_all()),
                content=self.request.body,
            )
            upstream = await self.transport.handle_async_request(incoming)
            try:
                self.set_status(upstream.status_code)
                seen = set()
                for name, value in _end_to_end(upstream.headers.multi_items()):
                    if name in seen:
                        self.add_header(name, value)
                    else:
                        self.set_header(name, value)
                        seen.add(name)
                async for chunk in upstream.aiter_raw():
                    self.write(chunk)
                    await self.flush()
            finally:
                await upstream.aclose()
        except (asyncio.CancelledError, StreamClosedError):
            self._auto_finish = False
        finally:
            self.forwarding = None

    get = head = post = put = patch = delete = options = _forward


def _offline_routes(
    settings: Settings,
    db: Database,
    paths: Mapping[str, Mapping[str, dict[str, Any]]],
) -> list[Rule]:
    routes = []
    operations = set()
    for path, methods in paths.items():
        for method, operation in methods.items():
            operation_id = operation["operationId"]
            action, handler = _OFFLINE_OPERATIONS[operation_id]
            verb = method.upper()
            routes.append(
                Rule(
                    _OperationPath(path, verb),
                    handler,
                    {"config": settings, "db": db, "action": action, "methods": (verb,)},
                )
            )
            operations.add(operation_id)
    assert operations == _OFFLINE_OPERATIONS.keys() and len(routes) == len(operations)
    return routes


@asynccontextmanager
async def listen_legacy_control(
    settings: Settings,
    db: Database,
    sockets: Sequence[socket],
    *,
    paths: Mapping[str, Mapping[str, dict[str, Any]]],
) -> AsyncIterator[Application]:
    """前门复用物理离线测试预绑套接字，现行端点与退役操作共用授权配置和数据库。"""
    async with AsyncExitStack() as cleanup:
        for bound in sockets:
            cleanup.callback(bound.close)
        upstream_sockets = bind_sockets(0, "127.0.0.1")
        upstream_url = httpx.URL(f"http://127.0.0.1:{upstream_sockets[0].getsockname()[1]}")
        current = await cleanup.enter_async_context(listen_control(settings, db, upstream_sockets))
        transport = await cleanup.enter_async_context(httpx.AsyncHTTPTransport(trust_env=False))
        routes = _offline_routes(settings, db, paths)
        routes.append(
            Rule(
                PathMatches(r"/.*"),
                _CurrentControl,
                {"upstream": upstream_url, "transport": transport},
            )
        )
        application = Application(
            routes,
            xsrf_cookies=True,
            xsrf_cookie_kwargs={
                "secure": settings.environment == "production",
                "samesite": "Strict",
            },
            cookie_secret=settings.signing_key.get_secret_value(),
            employee_oauth_verifier=current.components["employee_oauth_verifier"],
            bundle_export_slots=asyncio.Semaphore(2),
            log_function=_request_log,
        )
        server = HTTPServer(application)
        try:
            server.add_sockets(list(sockets))
            yield application
        finally:
            server.stop()
            await server.close_all_connections()

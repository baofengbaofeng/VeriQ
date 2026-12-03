"""Django ASGI 接收控制面请求并分派原生 DRF 视图。"""

import asyncio
import re
import tempfile
from collections.abc import Callable, Mapping
from contextlib import ExitStack, nullcontext
from contextvars import ContextVar
from types import ModuleType
from typing import Any, cast
from uuid import uuid4

from django.core.exceptions import RequestAborted
from django.core.handlers.asgi import ASGIHandler, ASGIRequest
from django.http import HttpResponseBase, JsonResponse
from django.urls import URLPattern, re_path, resolve
from uvicorn import Config, Server

from srv.accounts.delivery import Delivery
from srv.config.django_setup import setup_django
from srv.config.published_http import respond_published, routing_error
from srv.config.published_site import SPA_PATHS, SPA_RESOURCE_DETAIL_PATTERN
from srv.config.routes import application_components, control_routes
from srv.config.settings import Settings
from srv.core.log import log
from srv.core.logging_context import inbound_trace, trace_headers, use_trace
from srv.operations.audit_context import UNATTRIBUTED, audit_request
from srv.operations.operation_audit import http_operation_event
from srv.operations.services.operation_audit import record_operation_audit
from srv.persistence.db import Database
from srv.transport.control_limits import MAX_HTTP_BODY_BYTES
from srv.transport.stream_transport import NativeStreamResponse

_limit: ContextVar[int] = ContextVar("control_body_limit", default=MAX_HTTP_BODY_BYTES)


class BodyTooLarge(Exception):
    """请求正文超过登记方法的传输上限。"""


def _wire_path(scope: Mapping[str, Any]) -> str:
    """绕过 ASGI 的提前解码，避免已登记和未知 URL 在迁移期间发生歧义。"""
    raw = scope.get("raw_path")
    return bytes(raw).decode("latin-1") if raw is not None else cast(str, scope["path"])


class ControlASGI(ASGIHandler):
    """Django 唯一 ASGI 入口保留独立应用上下文与操作绑定的流量限制。"""

    def __init__(
        self,
        components: dict[str, Any],
        urlconf: ModuleType,
        active_tasks: set[asyncio.Task[Any]],
        db: Database,
    ):
        self.components = components
        self.urlconf = urlconf
        self.active_tasks = active_tasks
        self.db = db
        super().__init__()

    def create_request(self, scope: Mapping[str, Any], body_file: Any) -> tuple[Any, Any]:
        request, error = super().create_request(scope, body_file)
        if request is not None:
            request.path_info = _wire_path(scope)
            setattr(request, "urlconf", self.urlconf)
        return request, error

    async def read_body(self, receive: Callable[..., Any]) -> Any:
        """按已登记路由的请求体上限缓冲输入，在正文完整接收后移交临时文件，超限或断开时立即关闭当前文件。"""
        with ExitStack() as resources:
            body = resources.enter_context(
                tempfile.SpooledTemporaryFile(max_size=1 << 20, mode="w+b")
            )
            total = 0
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    raise RequestAborted()
                chunk = message.get("body", b"")
                total += len(chunk)
                if total > _limit.get():
                    raise BodyTooLarge()
                body.write(chunk)
                if not message.get("more_body", False):
                    body.seek(0)
                    resources.pop_all()
                    return body

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await super().__call__(scope, receive, send)
            return
        route = resolve(_wire_path(scope), urlconf=cast(str, self.urlconf))
        body_limit: Callable[[str], int] = getattr(route.func, "body_limit")
        limit = _limit.set(body_limit(scope["method"]))
        try:
            await super().__call__(scope, receive, send)
        except BodyTooLarge:
            request_id = str(uuid4())
            trace = inbound_trace(
                {
                    name.decode("ascii"): value.decode("latin-1")
                    for name, value in scope.get("headers", ())
                    if name in {b"x-trace-id", b"x-cspanid"}
                },
                request_id,
            )
            response = JsonResponse(
                {
                    "code": "BODY_TOO_LARGE",
                    "message": "Request body exceeds operation limit",
                    "details": {},
                    "requestId": request_id,
                },
                headers={
                    "X-Request-Id": request_id,
                    "Cache-Control": "no-store",
                    **trace_headers(trace),
                },
                status=413,
            )
            try:
                await self.send_response(response, send)
            finally:
                if action := getattr(route.func, "action", ""):
                    with use_trace(trace), audit_request():
                        await record_operation_audit(
                            self.db,
                            http_operation_event(
                                request_id=request_id,
                                actor=UNATTRIBUTED,
                                operation=action,
                                method=scope["method"],
                                status=413,
                                workspace_id=None,
                                oauth=False,
                            ),
                        )
        finally:
            _limit.reset(limit)

    async def send_response(self, response: HttpResponseBase, send: Any) -> None:
        if isinstance(response, NativeStreamResponse):

            async def bounded(message: Mapping[str, Any]) -> None:
                await asyncio.wait_for(send(message), timeout=10)

            sent = False
            try:
                await super().send_response(response, bounded)
                sent = True
            finally:
                finishing = asyncio.create_task(response.finish(aborted=not sent))
                self.active_tasks.add(finishing)
                finishing.add_done_callback(self.active_tasks.discard)
                await asyncio.shield(finishing)
            return
        await super().send_response(response, send)

    async def close(self) -> None:
        """先在有限时间内等待已经开始的响应和审计收尾，再按照应用依赖顺序关闭持有数据库引用的后台服务。"""
        if self.active_tasks:
            try:
                async with asyncio.timeout(10):
                    await asyncio.gather(*self.active_tasks, return_exceptions=True)
            except TimeoutError:
                pass
        settings = self.components
        try:
            try:
                await settings["table_query_sweeper"].close()
            finally:
                await settings["notification_watcher"].close()
        finally:
            try:
                await settings["reset_dispatcher"].close()
            finally:
                await settings["readiness_monitor"].close()


def make_asgi_app(
    settings: Settings, db: Database, delivery: Delivery | None = None
) -> ControlASGI:
    """从同一份注册表装配所有现行路径，并运行真正的 Django ASGI 请求生命周期。"""
    setup_django()
    components = application_components(settings, db, delivery)
    urlconf = ModuleType("veriq_control_routes")
    active_tasks: set[asyncio.Task[Any]] = set()
    # Django 模型模块只能在应用注册完成后载入，生产启动和多节点测试都在当前实例装配时执行这一顺序。
    # pylint: disable-next=import-outside-toplevel
    from srv.config.native_views import build_native_views

    native_views = build_native_views(settings, db, components, active_tasks)
    registered = control_routes()
    native_views.verify_operations(registered)

    def pattern(path: str, view: Callable[..., Any]) -> URLPattern:
        return re_path("^" + path.removeprefix("/") + r"\Z", view)

    async def unknown_path(request: ASGIRequest) -> HttpResponseBase:
        return routing_error(request, status=404)

    setattr(unknown_path, "body_limit", lambda _: MAX_HTTP_BODY_BYTES)
    patterns = [
        pattern(path, native_views.operation_route(action, methods))
        for path, action, methods in registered
    ]
    patterns.append(pattern(r"/(?:api|internal)(?:/.*)?", unknown_path))
    site = components["published_site"]
    if site is not None:

        async def published(request: ASGIRequest, relative: str = "index.html") -> HttpResponseBase:
            return await respond_published(request, site, relative)

        setattr(published, "body_limit", lambda _: MAX_HTTP_BODY_BYTES)
        public_paths = "|".join(re.escape(path) for path in sorted(site.public_files))
        patterns.append(pattern(r"/(" + public_paths + r")", published))
        patterns.extend(pattern(re.escape(path), published) for path in SPA_PATHS)
        patterns.append(pattern(SPA_RESOURCE_DETAIL_PATTERN, published))
    patterns.append(pattern(r"/.*", unknown_path))
    setattr(urlconf, "urlpatterns", patterns)
    app = ControlASGI(components, urlconf, active_tasks, db)
    components["table_query_sweeper"].start()
    return app


class ControlServer(Server):
    """使用调用进程的信号管理，保证同一停止路径回收其他工作进程。"""

    def capture_signals(self) -> Any:
        return nullcontext()

    async def startup(self, sockets: Any = None) -> None:
        await super().startup(sockets=sockets)
        if self.started:
            log("_undef", "server.listening", port=self.config.port)


def control_server(app: ControlASGI, host: str, port: int) -> ControlServer:
    """构造 Django 控制面的 ASGI 监听器。"""
    return ControlServer(
        Config(
            app,
            host=host,
            port=port,
            lifespan="off",
            access_log=False,
            log_config=None,
            proxy_headers=False,
            timeout_graceful_shutdown=10,
        )
    )

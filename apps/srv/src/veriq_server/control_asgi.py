"""Django ASGI 接收控制面请求并分派原生 DRF 视图。"""

import asyncio
import os
import re
import tempfile
from collections.abc import Callable, Mapping
from contextlib import nullcontext
from contextvars import ContextVar
from logging import ERROR
from types import ModuleType
from typing import Any, cast
from uuid import uuid4

import django
from django.conf import settings as django_settings
from django.core.exceptions import RequestAborted
from django.core.handlers.asgi import ASGIHandler, ASGIRequest
from django.http import HttpResponseBase, JsonResponse
from django.urls import URLPattern, re_path, resolve
from uvicorn import Config, Server

from .app import application_components, control_routes
from .audit_contract import PROBE_ACTIONS
from .audit_context import UNATTRIBUTED, audit_request
from .db import Database
from .delivery import Delivery
from .control_limits import MAX_HTTP_BODY_BYTES
from .published_site import SPA_PATHS, SPA_RESOURCE_DETAIL_PATTERN
from .log import log
from .logging_context import inbound_trace, trace_headers, use_trace
from .operation_audit import http_operation_event
from .published_http import respond_published, routing_error
from .services.operation_audit import record_operation_audit
from .settings import Settings
from .stream_transport import NativeStreamResponse

_limit: ContextVar[int] = ContextVar("control_body_limit", default=MAX_HTTP_BODY_BYTES)


class BodyTooLarge(Exception):
    """请求正文超过登记方法的传输上限。"""


class ControlRoutes(ModuleType):
    """实例路由模块允许同一测试进程同时运行多个控制面。"""

    urlpatterns: list[URLPattern]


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
        body = tempfile.SpooledTemporaryFile(max_size=1 << 20, mode="w+b")
        try:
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
                    return body
        except BaseException:
            body.close()
            raise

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
    if not django_settings.configured:
        os.environ.setdefault("DJANGO_SETTINGS_MODULE", "veriq_server.control_django_settings")
        django.setup()
    components = application_components(settings, db, delivery)
    urlconf = ControlRoutes("veriq_control_routes")
    active_tasks: set[asyncio.Task[Any]] = set()
    from .account_drf import account_views
    from .admin_drf import admin_views
    from .agent_history_drf import agent_history_views
    from .agent_session_drf import agent_session_views
    from .agent_task_drf import agent_task_views
    from .agent_turn_drf import agent_turn_views
    from .ai_generation_drf import ai_generation_views
    from .ai_history_drf import ai_history_views
    from .ai_provider_drf import ai_provider_views
    from .attempt_drf import attempt_views
    from .audit_drf import audit_views
    from .auth_drf import auth_views
    from .bundle_metadata_drf import bundle_metadata_views
    from .capacity_drf import capacity_views
    from .ci_report_drf import ci_report_views
    from .claim_drf import claim_views
    from .compiled_source_drf import compiled_source_views
    from .control_routers import workspace_router_views
    from .credential_drf import credential_views
    from .dataset_copy_drf import dataset_copy_views
    from .device_drf import device_views
    from .enrollment_drf import enrollment_views
    from .examples_drf import example_views
    from .execution_plan_drf import execution_plan_views
    from .health_drf import health_views
    from .http_preview_drf import http_preview_views
    from .lease_maintenance_drf import lease_maintenance_views
    from .maintenance_drf import maintenance_views
    from .mcp_review_drf import mcp_review_views
    from .native_control import orm_alias
    from .notification_drf import notification_views
    from .operations_drf import operations_views
    from .report_drf import report_views
    from .report_evidence_drf import report_evidence_views
    from .report_stream_drf import report_stream_views
    from .resource_collection_drf import resource_collection_views
    from .resource_drf import resource_views
    from .resource_job_drf import resource_job_views
    from .resource_publish_drf import resource_publish_views
    from .run_cancel_drf import run_cancel_views
    from .run_drf import run_views
    from .run_dispatch_drf import run_dispatch_views
    from .runtime_completion_drf import runtime_completion_views
    from .runtime_dataset_drf import runtime_dataset_views
    from .runtime_drf import runtime_views
    from .runtime_upload_drf import runtime_upload_views
    from .service_account_drf import service_account_views
    from .table_query_drf import table_query_views
    from .version_option_drf import version_option_views

    from .native_control import NativeAPIView, respond_native

    alias = orm_alias(settings)
    watcher = components["notification_watcher"]
    watcher.native_database = alias
    native_views = {
        **account_views(secure_cookie=settings.environment == "production"),
        **admin_views(settings),
        **agent_history_views(),
        **agent_session_views(settings),
        **agent_task_views(settings),
        **agent_turn_views(settings, db, components["employee_oauth_verifier"], active_tasks),
        **ai_generation_views(settings, components["employee_oauth_verifier"]),
        **ai_history_views(settings),
        **ai_provider_views(settings),
        **attempt_views(),
        **audit_views(),
        **workspace_router_views(),
        **auth_views(settings, components["reset_dispatcher"]),
        **bundle_metadata_views(settings.bundle_issuer_path),
        **capacity_views(),
        **ci_report_views(),
        **claim_views(settings, db),
        **compiled_source_views(),
        **credential_views(settings),
        **dataset_copy_views(settings),
        **device_views(),
        **enrollment_views(),
        **example_views(),
        **execution_plan_views(),
        **health_views(monitor=components["readiness_monitor"], site=components["published_site"]),
        **http_preview_views(settings),
        **lease_maintenance_views(settings, db),
        **maintenance_views(settings, db),
        **operations_views(),
        **mcp_review_views(components["mcp_approval_bindings"]),
        **report_views(),
        **report_evidence_views(settings, components["employee_oauth_verifier"]),
        **report_stream_views(settings, components["employee_oauth_verifier"]),
        **resource_collection_views(),
        **resource_views(settings, db),
        **resource_job_views(),
        **resource_publish_views(settings),
        **run_cancel_views(),
        **run_views(),
        **run_dispatch_views(db),
        **runtime_views(),
        **runtime_completion_views(settings, db),
        **runtime_dataset_views(settings),
        **runtime_upload_views(settings),
        **service_account_views(),
        **table_query_views(),
        **version_option_views(),
        **notification_views(
            signing_key=settings.signing_key.get_secret_value(),
            watcher=watcher,
            verifier=components["employee_oauth_verifier"],
        ),
    }

    registered = control_routes()
    expected = {(action, method) for _, action, methods in registered for method in methods}
    if expected != native_views.keys():
        missing = ", ".join(
            f"{action} {method}" for action, method in sorted(expected - native_views.keys())
        )
        unknown = ", ".join(
            f"{action} {method}" for action, method in sorted(native_views.keys() - expected)
        )
        raise RuntimeError(f"Control operations mismatch. Missing: {missing}. Unknown: {unknown}.")

    def producer_done(task: asyncio.Task[Any]) -> None:
        active_tasks.discard(task)
        if not task.cancelled() and (error := task.exception()) is not None:
            log("_undef", "control.response_failed", level=ERROR, error_type=type(error).__name__)

    def operation_route(action: str, methods: tuple[str, ...]) -> Callable[..., Any]:
        views = {method: native_views[action, method] for method in methods}

        def body_limit(method: str) -> int:
            view = views.get(method)
            return int(getattr(getattr(view, "cls", None), "body_limit", NativeAPIView.body_limit))

        async def registered_view(request: ASGIRequest, *parts: str) -> HttpResponseBase:
            view = views.get(request.method)
            if view is None:
                response = routing_error(request, status=405)
                response["Allow"] = ", ".join(methods)
                if action not in PROBE_ACTIONS:
                    with audit_request():
                        await record_operation_audit(
                            db,
                            http_operation_event(
                                request_id=response["X-Request-Id"],
                                actor=UNATTRIBUTED,
                                operation=action,
                                method=request.method,
                                status=405,
                                workspace_id=None,
                                oauth=False,
                            ),
                        )
                return response
            response_task = respond_native(
                request,
                action,
                parts,
                view,
                settings,
                db,
                alias,
                components["employee_oauth_verifier"],
                components["mail_delivery"],
            )
            view_class = getattr(view, "cls", None)
            lock_on_read = getattr(view_class, "lock_installation_on_read", False)
            lock_on_write = getattr(view_class, "lock_installation_on_write", True)
            if (request.method == "GET" and not lock_on_read) or not lock_on_write:
                return await response_task
            job = asyncio.create_task(response_task)
            active_tasks.add(job)
            job.add_done_callback(producer_done)
            return await asyncio.shield(job)

        registered_view.methods = frozenset(methods)  # type: ignore[attr-defined]
        registered_view.native_methods = frozenset(views)  # type: ignore[attr-defined]
        registered_view.action = action  # type: ignore[attr-defined]
        registered_view.body_limit = body_limit  # type: ignore[attr-defined]
        return registered_view

    def pattern(path: str, view: Callable[..., Any]) -> URLPattern:
        return re_path("^" + path.removeprefix("/") + r"\Z", view)

    async def unknown_path(request: ASGIRequest) -> HttpResponseBase:
        return routing_error(request, status=404)

    unknown_path.body_limit = lambda _: MAX_HTTP_BODY_BYTES  # type: ignore[attr-defined]
    urlconf.urlpatterns = [
        pattern(path, operation_route(action, methods)) for path, action, methods in registered
    ]
    urlconf.urlpatterns.append(pattern(r"/(?:api|internal)(?:/.*)?", unknown_path))
    site = components["published_site"]
    if site is not None:

        async def published(request: ASGIRequest, relative: str = "index.html") -> HttpResponseBase:
            return await respond_published(request, site, relative)

        published.body_limit = lambda _: MAX_HTTP_BODY_BYTES  # type: ignore[attr-defined]
        public_paths = "|".join(re.escape(path) for path in sorted(site.public_files))
        urlconf.urlpatterns.append(pattern(r"/(" + public_paths + r")", published))
        urlconf.urlpatterns.extend(pattern(re.escape(path), published) for path in SPA_PATHS)
        urlconf.urlpatterns.append(pattern(SPA_RESOURCE_DETAIL_PATTERN, published))
    urlconf.urlpatterns.append(pattern(r"/.*", unknown_path))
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

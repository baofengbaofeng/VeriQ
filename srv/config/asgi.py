"""Django ASGI receives control-plane requests and dispatches native DRF views."""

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
from django.utils.cache import patch_vary_headers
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
    """The request body exceeds the transport limit of the registered method."""


def _wire_path(scope: Mapping[str, Any]) -> str:
    """Bypass ASGI's early decoding to avoid ambiguity between registered and unknown URLs during migration."""
    raw = scope.get("raw_path")
    return bytes(raw).decode("latin-1") if raw is not None else cast(str, scope["path"])


class ControlASGI(ASGIHandler):
    """The sole Django ASGI entry preserves a separate application context and operation-bound traffic limits."""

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
        """Buffer input according to the request body limit of the registered route.

        Hand over a temporary file after the body is fully received, and close the current file immediately on overflow
        or disconnect.
        """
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
        """First wait a bounded time for already-started responses and audit finishing.

        Then close background services holding database references in application dependency order.
        """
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


def _route_pattern(path: str, view: Callable[..., Any]) -> URLPattern:
    return re_path("^" + path.removeprefix("/") + r"\Z", view)


def _register_published(patterns: list[URLPattern], site: Any) -> None:
    """Append only inventoried production assets and the explicit SPA route set."""
    if site is not None:

        async def published(request: ASGIRequest, relative: str = "index.html") -> HttpResponseBase:
            return await respond_published(request, site, relative)

        setattr(published, "body_limit", lambda _: MAX_HTTP_BODY_BYTES)
        public_paths = "|".join(re.escape(path) for path in sorted(site.public_files))
        patterns.append(_route_pattern(r"/(" + public_paths + r")", published))
        patterns.extend(_route_pattern(re.escape(path), published) for path in SPA_PATHS)
        patterns.append(_route_pattern(SPA_RESOURCE_DETAIL_PATTERN, published))


def _is_unknown_browser_document(request: ASGIRequest) -> bool:
    """Send the console's 404 shell only for a document navigation to a page-shaped path."""
    segments = request.path_info.strip("/").split("/")
    return (
        request.method in {"GET", "HEAD"}
        and request.headers.get("Sec-Fetch-Mode") == "navigate"
        and request.headers.get("Sec-Fetch-Dest") == "document"
        and request.accepts("text/html")
        and segments[0] not in {"assets", "guides", "trace-viewer", "component-preview", "health"}
        and all(segment and "." not in segment for segment in segments)
    )


def make_asgi_app(
    settings: Settings, db: Database, delivery: Delivery | None = None
) -> ControlASGI:
    """Assemble all current paths from the same registry and run the real Django ASGI request lifecycle."""
    setup_django()
    components = application_components(settings, db, delivery)
    urlconf = ModuleType("veriq_control_routes")
    active_tasks: set[asyncio.Task[Any]] = set()
    # Django model modules can only be loaded after application registration completes; production startup and
    # multi-node tests both perform this order when assembling the current instance.
    # pylint: disable-next=import-outside-toplevel
    from srv.config.component_preview import preview_data

    # pylint: disable-next=import-outside-toplevel
    from srv.config.native_views import build_native_views

    native_views = build_native_views(settings, db, components, active_tasks)
    registered = control_routes()
    native_views.verify_operations(registered)

    async def unknown_path(request: ASGIRequest) -> HttpResponseBase:
        return routing_error(request, status=404)

    setattr(unknown_path, "body_limit", lambda _: MAX_HTTP_BODY_BYTES)
    patterns = [
        _route_pattern(path, native_views.operation_route(action, methods))
        for path, action, methods in registered
    ]
    setattr(preview_data, "body_limit", lambda _: 0)
    patterns.append(_route_pattern("/component-preview/data", preview_data))
    patterns.append(_route_pattern(r"/(?:api|internal)(?:/.*)?", unknown_path))
    site = components["published_site"]
    _register_published(patterns, site)

    async def unknown_page(request: ASGIRequest) -> HttpResponseBase:
        if site is not None and _is_unknown_browser_document(request):
            response = await respond_published(request, site, "index.html", error_status=404)
        else:
            response = routing_error(request, status=404)
        patch_vary_headers(response, ("Accept", "Sec-Fetch-Mode", "Sec-Fetch-Dest"))
        return response

    setattr(unknown_page, "body_limit", lambda _: MAX_HTTP_BODY_BYTES)
    patterns.append(_route_pattern(r"/.*", unknown_page))
    setattr(urlconf, "urlpatterns", patterns)
    application = ControlASGI(components, urlconf, active_tasks, db)
    components["table_query_sweeper"].start()
    return application


class ControlServer(Server):
    """Use signal management of the calling process to ensure other worker processes are reclaimed on the same stop.

    Path.
    """

    def capture_signals(self) -> Any:
        return nullcontext()

    async def startup(self, sockets: Any = None) -> None:
        await super().startup(sockets=sockets)
        if self.started:
            log("_undef", "server.listening", port=self.config.port)


def control_server(app: ControlASGI, host: str, port: int) -> ControlServer:
    """Construct the ASGI listener for the Django control plane."""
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

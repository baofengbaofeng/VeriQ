"""统一管理控制面请求的会话身份、请求关联与错误响应，在具体业务处理前验证请求来源及大小。"""

import json
import asyncio
from datetime import datetime
from logging import ERROR
from typing import Any, cast
from uuid import uuid4
from jsonschema import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.exc import IntegrityError
from tornado.web import HTTPError, OutputTransform, RequestHandler
from veriq_server.audit_contract import CLIENT_INGEST_ACTIONS, PROBE_ACTIONS
from veriq_server.audit_context import (
    UNATTRIBUTED,
    audit_actor,
    audit_request,
    authorized_audit_workspace,
    bind_authenticated_actor,
)
from veriq_server.control_limits import DEFAULT_BODY_BYTES
from veriq_server.db import SESSION_ACTIVITY_INTERVAL, Database, User, UserSession
from veriq_server.log import log
from veriq_server.logging_context import TraceContext, inbound_trace, trace_headers, use_trace
from veriq_server.operation_audit import http_operation_event
from veriq_server.service import Problem, digest, now
from veriq_server.services.operation_audit import record_operation_audit
from veriq_server.settings import Settings
from veriq_server.validation import validate_api
from veriq_server.auth.oauth import OAuthIdentity, OAuthVerifier, establish_employee, resolve_employee

_AUDIT_PUBLIC_OPERATIONS = frozenset(
    {"setup", "login", "reset-request", "reset-confirm", "accept-invitation", "enrollment-request"}
)


class API(RequestHandler):
    """Tornado 控制面请求基类：统一会话 Cookie 校验、操作级正文上限、同源 Origin 门禁与 JSON Problem 映射；
    所有浏览器态处理器应继承本基类以获得统一错误信封。
    """

    config: Settings
    db: Database
    action: str
    request_id: str
    trace: TraceContext
    _session_activity: tuple[str, datetime] | None

    body_limit = DEFAULT_BODY_BYTES

    def initialize(
        self,
        config: Settings,
        db: Database,
        action: str = "",
        methods: tuple[str, ...] | None = None,
    ) -> None:
        """注入 Settings、数据库句柄与路由 action，生成请求编号并验证入站链路标识。"""
        self.config, self.db, self.action = (config, db, action)
        if methods is not None:
            self.SUPPORTED_METHODS = methods
        self.request_id = str(uuid4())
        self.trace = inbound_trace(self.request.headers, self.request_id)
        self._session_activity = None
        self._oauth_identity: OAuthIdentity | None = None
        self._oauth_session_id = ""
        self._oauth_watch: asyncio.Task[None] | None = None
        self._oauth_failure: Problem | None = None

    def employee_bearer(self) -> bool:
        """只有员工生产业务入口才接受 OAuth，匿名引导、设备与内部协议保持各自原有认证，不因 Bearer 存在而扩权。"""
        return (
            "Authorization" in self.request.headers
            and self.request.path.startswith("/api/v1/")
            and self.action
            not in {
                "setup",
                "login",
                "reset-request",
                "reset-confirm",
                "accept-invitation",
                "enrollment-request",
                "enrollment-poll",
                "oauth-config",
            }
        )

    async def refresh_oauth(self) -> None:
        """流投递或外部模型调用结束后在数据库事务外重新验证上游授权，同一请求不能被刷新成另一个员工或授权家族。"""
        if self._oauth_identity is None:
            return
        verifier: OAuthVerifier = self.application.settings["employee_oauth_verifier"]
        current = await verifier.verify(self.request.headers["Authorization"])
        if current != self._oauth_identity:
            raise Problem(401, "OAUTH_TOKEN_INVALID", "Employee authorization changed")
        async with self.db.sessions() as session:
            await resolve_employee(session, current, self._oauth_session_id)

    async def _watch_oauth(self) -> None:
        """空闲事件流也定期核验原令牌，上游失效时关闭实际连接，不能依赖下一条业务事件才触发撤销检查。"""
        try:
            while not self._finished:
                await asyncio.sleep(5)
                await self.refresh_oauth()
        except Problem as problem:
            self._oauth_failure = problem
            self.close_oauth_connection()

    def close_oauth_connection(self) -> None:
        """流授权失效时关闭 HTTP 连接，避免继续交付未经复查的字节。"""
        close = getattr(self.request.connection, "close", None)
        if callable(close):
            close()
        elif not self._finished:
            self.finish()

    def send_error(self, status_code: int = 500, **kwargs: Any) -> None:
        """客户端断线后结束处理和审计，跳过已经无法送达的错误响应。"""
        if not getattr(self.request.connection, "client_disconnected", False):
            super().send_error(status_code, **kwargs)

    async def _execute(
        self, transforms: list[OutputTransform], *args: bytes, **kwargs: bytes
    ) -> None:
        # 在 Tornado 的方法、正文和 CSRF 检查之前绑定上下文，失败路径沿用同一份标识。
        with use_trace(self.trace), audit_request():
            self._set_correlation_headers()
            method = self.request.method
            log(
                "_com_request_in",
                "request.started",
                uri=self.action or "unknown",
                method=method if method in RequestHandler.SUPPORTED_METHODS else "UNKNOWN",
            )
            try:
                await super()._execute(transforms, *args, **kwargs)
            finally:
                try:
                    await self._audit_http_outcome()
                finally:
                    if self._oauth_watch is not None:
                        self._oauth_watch.cancel()
                        await asyncio.gather(self._oauth_watch, return_exceptions=True)

    async def _audit_http_outcome(self) -> None:
        """在业务事务结束后独立追加请求结果，保留错误和回滚的关联记录。"""
        if not self.action or self.action in PROBE_ACTIONS:
            return
        actor = audit_actor()
        status = self.get_status() if self._finished and not self._oauth_failure else 499
        if self._oauth_failure:
            status = self._oauth_failure.status
        if self.action in CLIENT_INGEST_ACTIONS and 200 <= status < 300:
            # 入站凭据异常仍有独立审计；成功运输不再生成第二条业务观察。
            return
        if (
            actor == UNATTRIBUTED
            and status < 400
            and (self.action not in _AUDIT_PUBLIC_OPERATIONS or self.request.method == "GET")
        ):
            return
        scope = (
            authorized_audit_workspace(self.path_args[0])
            if actor != UNATTRIBUTED
            and self.request.path.startswith("/api/v1/workspaces/")
            and self.path_args
            else None
        )
        event = http_operation_event(
            request_id=self.request_id,
            actor=actor,
            operation=self.action,
            method=self.request.method,
            status=status,
            workspace_id=scope,
            oauth=self._oauth_identity is not None,
        )
        await record_operation_audit(self.db, event)

    def _set_correlation_headers(self) -> None:
        self.set_header("X-Request-Id", self.request_id)
        for name, value in trace_headers(self.trace).items():
            self.set_header(name, value)

    def on_finish(self) -> None:
        """成功完成请求后才投递已认证观察值，失败响应与单纯会话探测不形成活动，当前事务无需等待活动写入。"""
        if self._session_activity and 200 <= self.get_status() < 300:
            self.db.record_session_activity(*self._session_activity)
        if self._oauth_watch:
            self._oauth_watch.cancel()

    def set_default_headers(self) -> None:
        """默认响应头强制 JSON、禁止缓存并收紧 MIME 嗅探与 Referrer 泄露面；这些头在子类 finish 前仍可按需覆盖
        Content-Type。
        """
        self.set_header("Content-Type", "application/json; charset=UTF-8")
        self.set_header("Cache-Control", "no-store")
        self.set_header("X-Content-Type-Options", "nosniff")
        self.set_header("Referrer-Policy", "no-referrer")
        self.set_header("Accept-CH", "Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version")

    async def prepare(self) -> None:
        """在业务逻辑前检查正文字节上限，并对非安全方法强制 Origin 等于 public_url；GET/HEAD/OPTIONS 跳过 Origin
        门禁以支持探测。
        """
        self.set_header("X-Request-Id", self.request_id)
        if len(self.request.body) > self.body_limit:
            raise Problem(413, "BODY_TOO_LARGE", "Request body exceeds operation limit")
        if self.employee_bearer():
            verifier = self.application.settings.get("employee_oauth_verifier")
            if verifier is None:
                raise Problem(401, "EMPLOYEE_SESSION_REQUIRED", "Employee OAuth is not configured")
            self._oauth_identity = await verifier.verify(self.request.headers["Authorization"])
            self._oauth_session_id = await establish_employee(
                self.db, self.config, self._oauth_identity
            )
            if self.action in {"agent-turn-stream", "report-stream", "notification-stream"}:
                self._oauth_watch = asyncio.create_task(self._watch_oauth())
            return
        if self.request.method not in {"GET", "HEAD", "OPTIONS"}:
            # 浏览器态写请求必须同源；原生设备入口会覆写 prepare 以放宽 Origin 规则。
            if self.request.headers.get("Origin") != self.config.public_url:
                raise Problem(403, "ORIGIN_FORBIDDEN", "Request origin is not allowed")

    def check_xsrf_cookie(self) -> None:
        """兼容 X-CSRF-Token 头并转写为 Tornado 期望的 X-Xsrftoken，再执行 Cookie CSRF 校验。"""
        if self.employee_bearer():
            return
        if token := self.request.headers.get("X-CSRF-Token"):
            self.request.headers["X-Xsrftoken"] = token
        super().check_xsrf_cookie()

    def body(self, schema: str) -> dict[str, Any]:
        """要求 application/json，按 OpenAPI 契约 schema 名校验正文，失败统一映射 INVALID_REQUEST。"""
        if self.request.headers.get("Content-Type", "").split(";")[0] != "application/json":
            raise Problem(415, "JSON_REQUIRED", "Content-Type must be application/json")
        try:
            value = json.loads(self.request.body)
            validate_api(schema, value)
            return cast(dict[str, Any], value)
        except (ValueError, ValidationError, RecursionError):
            raise Problem(400, "INVALID_REQUEST", "Request body is invalid") from None

    def respond(self, data: Any, status: int = 200) -> None:
        """以 {data, requestId} 信封写出成功响应，状态码由调用方按创建/接受语义指定；requestId 与错误路径 write_error
        使用同一字段名。
        """
        self.set_status(status)
        self.write({"data": data, "requestId": self.request_id})

    def write_error(self, status_code: int, **kwargs: Any) -> None:
        """错误响应恢复被请求框架清除的请求编号头，使其与错误信封使用相同标识，同时保持稳定错误码与脱敏消息。
        Tornado 在发送错误前清空响应头，因此不能仅依赖准备阶段设置的关联标识。
        """
        exc = kwargs.get("exc_info", (None, None, None))[1]
        if isinstance(exc, Problem):
            status_code, code, message = (exc.status, exc.code, exc.message)
        elif isinstance(exc, IntegrityError):
            status_code, code, message = (409, "CONFLICT", "Request conflicts with existing data")
        else:
            code = {
                400: "INVALID_REQUEST",
                403: "CSRF_FORBIDDEN",
                404: "NOT_FOUND",
                405: "METHOD_NOT_ALLOWED",
                413: "BODY_TOO_LARGE",
            }.get(status_code, "INTERNAL_ERROR")
            message = {
                400: "Request is invalid",
                403: "CSRF validation failed",
                404: "API endpoint not found",
                405: "Method not allowed",
                413: "Request body exceeds limit",
            }.get(status_code, "An unexpected error occurred")
        self.set_status(status_code)
        self._set_correlation_headers()
        self.finish({"code": code, "message": message, "details": {}, "requestId": self.request_id})

    def _handle_request_exception(self, e: BaseException) -> None:
        if isinstance(e, Problem):
            self.send_error(e.status, exc_info=(type(e), e, e.__traceback__))
        elif isinstance(e, IntegrityError):
            self.send_error(409, exc_info=(type(e), e, e.__traceback__))
        else:
            super()._handle_request_exception(e)

    def log_exception(self, typ: Any, value: Any, tb: Any) -> None:
        """仅为非预期异常或服务端错误记录异常类型，不展开异常消息与堆栈，避免请求正文、查询或凭据进入日志。"""
        if not isinstance(value, HTTPError) or value.status_code >= 500:
            log("_undef", "request.error", level=ERROR, error_type=typ.__name__)

    async def identity(self, s: AsyncSession, admin: bool = False) -> tuple[User, UserSession]:
        """已验证 OAuth 或 Cookie 统一解析当前员工和共享会话，显式授权失败不切换身份，系统管理入口另查管理员权限。"""
        token = self.get_cookie("veriq_session")
        observed = now()
        row = None
        if self._oauth_failure:
            raise self._oauth_failure
        if self._oauth_identity is not None:
            row = await resolve_employee(s, self._oauth_identity, self._oauth_session_id)
        elif "Authorization" in self.request.headers:
            raise Problem(401, "EMPLOYEE_SESSION_REQUIRED", "Employee identity required")
        elif token:
            row = (
                (
                    await s.execute(
                        select(User, UserSession)
                        .join(UserSession, UserSession.user_id == User.id)
                        .where(
                            UserSession.token_hash == digest(token),
                            UserSession.expires_at > observed,
                            User.disabled.is_(False),
                        )
                    )
                )
                .tuples()
                .first()
            )
        if not row:
            raise Problem(401, "AUTHENTICATION_REQUIRED", "Please sign in")
        user, session = row
        bind_authenticated_actor("USER", user.id)
        # 系统管理入口在会话有效后再次核对 system_admin，避免仅靠路由层门禁。
        if admin and (not user.system_admin):
            raise Problem(403, "ADMIN_REQUIRED", "System administrator permission required")
        # 列表与认证探测不刷新活动；已知当前时间尚未达到登记间隔时，跳过队列以避免重复申请数据库连接。
        if self.action not in {"session", "sessions"} and (
            session.last_active_at is None
            or session.last_active_at <= observed - SESSION_ACTIVITY_INTERVAL
        ):
            self._session_activity = (session.id, observed)
        return (user, session)

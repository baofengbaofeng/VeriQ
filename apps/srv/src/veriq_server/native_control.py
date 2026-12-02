"""生产 DRF 操作共享当前 HTTP 认证、错误信封、MySQL 数据和请求关联。"""

import asyncio
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
from hmac import compare_digest
import re
from secrets import token_bytes
from threading import Event
from time import monotonic, time
from typing import Any, Literal, cast
from uuid import uuid4

from asgiref.sync import sync_to_async
from django.db import IntegrityError, connections, transaction
from django.http import HttpRequest, HttpResponse, HttpResponseBase, JsonResponse, QueryDict
from jsonschema import ValidationError
from rest_framework import serializers
from rest_framework.authentication import BaseAuthentication
from rest_framework.exceptions import ParseError
from rest_framework.negotiation import BaseContentNegotiation
from rest_framework.parsers import BaseParser, JSONParser
from rest_framework.renderers import BaseRenderer, JSONRenderer
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError as DomainIntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.util import asbool

from .audit_contract import CLIENT_INGEST_ACTIONS, PROBE_ACTIONS
from .audit_context import (
    UNATTRIBUTED,
    audit_actor,
    audit_request,
    authorized_audit_workspace,
    bind_audit_workspace,
    bind_authenticated_actor,
    single_authorized_audit_workspace,
    use_audit_actor,
)
from .auth.oauth import OAuthIdentity, OAuthVerifier
from .control_orm import EmployeeRow, GrantRow, InstallationRow, SessionRow
from .db import SESSION_ACTIVITY_INTERVAL, Database
from .delivery import Delivery
from .control_limits import DEFAULT_BODY_BYTES
from .log import log
from .logging_context import inbound_trace, trace_headers, use_trace
from .oauth_orm import establish_native_oauth
from .operation_audit import http_operation_event
from .service import Problem, digest, lock_installation, now
from .services.operation_audit import record_operation_audit
from .settings import Settings
from .stream_transport import NativeStreamResponse
from .validation import validate_api


@dataclass
class NativeRequestState:
    """保存本次已验证的连接、员工和事务结果，线程中的业务只接收当前请求的实例。"""

    alias: str
    public_url: str = ""
    delivery: Delivery | None = None
    after_commit: Callable[[], Awaitable[HttpResponseBase | None]] | None = None
    oauth_identity: OAuthIdentity | None = None
    oauth_session: str = ""
    actor: str = UNATTRIBUTED
    workspace: str | None = None
    activity: tuple[str, datetime] | None = None
    disconnect: Event | None = None

    def check_connected(self) -> None:
        if self.disconnect is not None and self.disconnect.is_set():
            raise _UncommittedRequest


class _UncommittedRequest(Exception):
    """客户端断开时仍可安全回滚的原生事务。"""


class _NativeRequest(HttpRequest):
    veriq: NativeRequestState


class DjangoQueryArguments:
    """保留原请求中的所有参数值，共用分页和重复参数校验。"""

    def __init__(self, params: QueryDict) -> None:
        self.params = params

    def get_query_arguments(self, name: str, strip: bool = True) -> list[str]:
        values = self.params.getlist(name)
        return [value.strip() for value in values] if strip else values


def native_state(request: Request | HttpRequest) -> NativeRequestState:
    """获取绑定在 Django 底层请求上的身份作用域，普通 HTTP 头与查询不能赋值这些字段。"""
    raw = request._request if isinstance(request, Request) else request
    return cast(_NativeRequest, raw).veriq


def native_employee(request: Request) -> EmployeeRow:
    """领取已经由当前原生事务验证的员工行，保留 DRF 用户属性的实际业务类型。"""
    employee = request.user
    if not isinstance(employee, EmployeeRow):
        raise Problem(401, "AUTHENTICATION_REQUIRED", "Please sign in")
    return employee


def native_domain_response(
    request: Request,
    db: Database,
    operation: Callable[[AsyncSession], Awaitable[dict[str, Any] | HttpResponseBase | None]],
    *,
    status: int = 200,
    after_commit: Callable[[], Awaitable[None]] | None = None,
) -> Response:
    """让跨域状态转换在唯一持安装锁的事务内完成，复用本次 DRF 响应和归因。"""
    state, response = native_state(request), Response(status=status)

    async def execute() -> HttpResponseBase | None:
        with audit_request():
            try:
                async with db.sessions.begin() as session:
                    await lock_installation(session)
                    result = await operation(session)
                if after_commit is not None:
                    await after_commit()
            finally:
                state.actor = audit_actor()
                state.workspace = single_authorized_audit_workspace()
        if isinstance(result, HttpResponseBase):
            return result
        if result is None:
            no_content = HttpResponse(status=204)
            del no_content["Content-Type"]
            return no_content
        response.data = result
        return None

    state.after_commit = execute
    return response


def orm_alias(config: Settings) -> str:
    """将相同 MySQL 地址、连接选项和 TLS 校验要求交给 Django。"""
    raw = config.database_url.get_secret_value()
    url = make_url(raw)
    if not url.database:
        raise ValueError("Django MySQL requires an explicit database name")
    alias = "veriq_" + sha256(raw.encode()).hexdigest()
    if alias not in connections.databases:
        query = dict(url.query)
        if any(isinstance(value, tuple) for value in query.values()):
            raise ValueError("Duplicate MySQL connection options are unsupported")
        options: dict[str, Any] = {
            "charset": "utf8mb4",
            "init_command": "SET time_zone = '+00:00', foreign_key_checks = 1",
            "isolation_level": "repeatable read",
            "connect_timeout": 10,
        }
        socket = query.pop("unix_socket", None)
        host = socket or url.host or "127.0.0.1"
        if host == "localhost" and socket is None:
            # mysqlclient 用 localhost 会改走默认 Unix socket，asyncmy 的原 URL 指定的是 TCP。
            host = "127.0.0.1"
        for name in ("read_default_file", "read_default_group", "sql_mode"):
            if name in query:
                options[name] = query.pop(name)
        for name in ("connect_timeout", "read_timeout", "write_timeout"):
            if name in query:
                options[name] = int(str(query.pop(name)))
        if "local_infile" in query:
            options["local_infile"] = asbool(query.pop("local_infile"))
        if "client_flag" in query:
            from MySQLdb.constants.CLIENT import FOUND_ROWS  # type: ignore[import-untyped]

            options["client_flag"] = int(str(query.pop("client_flag"))) | FOUND_ROWS
        tls = {}
        for name in ("ca", "capath", "cert", "key", "cipher"):
            if "ssl_" + name in query:
                tls[name] = query.pop("ssl_" + name)
        hostname = asbool(query.pop("ssl_check_hostname", True))
        if tls:
            options["ssl"] = tls
            options["ssl_mode"] = (
                ("VERIFY_IDENTITY" if hostname else "VERIFY_CA")
                if "ca" in tls or "capath" in tls
                else "REQUIRED"
            )
        if not asbool(query.pop("use_unicode", True)):
            raise ValueError("Django MySQL requires Unicode decoding")
        query.pop("charset", None)
        query.pop("init_command", None)
        if query:
            raise ValueError("Unsupported Django MySQL connection options")
        settings = {
            "ENGINE": "django.db.backends.mysql",
            "NAME": url.database,
            "USER": url.username,
            "PASSWORD": url.password,
            "HOST": host,
            "PORT": url.port or 3306,
            "OPTIONS": options,
        }
        connections.databases[alias] = connections.configure_settings({"default": settings})[
            "default"
        ]
    return alias


def _xsrf_value(value: str) -> bytes | None:
    if re.match(r"^[0-9]+\|", value):
        version, *parts = value.split("|")
        if version != "2" or len(parts) != 3:
            return None
        try:
            mask, encrypted = (bytes.fromhex(part) for part in parts[:2])
            int(parts[2])
            if len(mask) != 4 or len(encrypted) != 16:
                return None
            return bytes(byte ^ mask[index % 4] for index, byte in enumerate(encrypted))
        except ValueError:
            return None
    if not value:
        return None
    try:
        return bytes.fromhex(value)
    except ValueError:
        return value.encode()


def csrf_response_token(request: Request, response: Response, *, secure: bool) -> str:
    """签发公共客户端契约中的双提交 Cookie 和带掩码请求令牌。"""
    raw = _xsrf_value(request.COOKIES.get("_xsrf", ""))
    new = raw is None or len(raw) != 16
    if raw is None or len(raw) != 16:
        raw = token_bytes(16)
    mask = token_bytes(4)
    masked = bytes(value ^ mask[index % 4] for index, value in enumerate(raw))
    token = f"2|{mask.hex()}|{masked.hex()}|{int(time())}"
    if new:
        response.set_cookie("_xsrf", token, secure=secure, samesite="Strict", path="/")
    return token


def bind_native_employee(state: NativeRequestState, employee_id: str) -> None:
    with audit_request():
        bind_authenticated_actor("USER", employee_id)
        state.actor = audit_actor()


def bind_native_machine(
    state: NativeRequestState,
    kind: Literal["RUNTIME", "SERVICE"],
    identifier: str,
    *,
    workspace_id: str | None = None,
) -> None:
    """从已验证的机器凭据记录审计主体，并仅接受调用方已经授权的工作区。"""
    with audit_request():
        bind_authenticated_actor(kind, identifier)
        state.actor = audit_actor()
        if workspace_id is None:
            state.workspace = None
        else:
            bind_audit_workspace(workspace_id)
            state.workspace = authorized_audit_workspace(workspace_id)


class _JsonNegotiation(BaseContentNegotiation):
    def select_renderer(
        self, request: Request, renderers: Iterable[BaseRenderer], format_suffix: str | None = None
    ) -> tuple[BaseRenderer, str]:
        renderer = next(iter(renderers))
        return renderer, renderer.media_type

    def select_parser(self, request: Request, parsers: Iterable[BaseParser]) -> BaseParser | None:
        return next(
            (
                parser
                for parser in parsers
                if request.content_type.split(";")[0] == parser.media_type
            ),
            None,
        )


class EmployeeAuthentication(BaseAuthentication):
    def authenticate(self, request: Request) -> tuple[EmployeeRow, SessionRow]:
        state = native_state(request)
        alias = state.alias
        observed = now()
        oauth: OAuthIdentity | None = state.oauth_identity
        candidates = SessionRow.objects.using(alias).filter(expires_at__gt=observed)
        if oauth is None:
            token = request.COOKIES.get("veriq_session")
            session = candidates.filter(token_hash=digest(token)).first() if token else None
        else:
            session = candidates.filter(
                business_id=state.oauth_session, user_id=oauth.user_id
            ).first()
        employee = (
            EmployeeRow.objects.using(alias)
            .filter(business_id=session.user_id, disabled=False)
            .first()
            if session is not None
            else None
        )
        if employee is None or session is None:
            raise Problem(401, "AUTHENTICATION_REQUIRED", "Please sign in")
        if oauth is not None:
            grant = (
                GrantRow.objects.using(alias)
                .filter(
                    key=oauth.key,
                    user_id=employee.business_id,
                    session_id=session.business_id,
                    revoked=False,
                )
                .first()
            )
            if (
                grant is None
                or oauth.expires_at <= observed
                or (
                    employee.has_oauth_revoked_before
                    and grant.authenticated_at <= employee.oauth_revoked_before
                )
            ):
                raise Problem(401, "AUTHENTICATION_REQUIRED", "Employee authorization has ended")
        bind_native_employee(state, employee.business_id)
        if (
            not session.has_last_active_at
            or session.last_active_at <= observed - SESSION_ACTIVITY_INTERVAL
        ):
            state.activity = (session.business_id, observed)
        return employee, session


class NativeAPIView(APIView):
    """在一致性快照内认证员工和操作数据，突变先取得现有安装写锁，保留统一响应语义。"""

    authentication_classes = [EmployeeAuthentication]
    renderer_classes = [JSONRenderer]
    parser_classes = [JSONParser]
    throttle_classes = []
    permission_classes = []
    content_negotiation_class = _JsonNegotiation
    database_required = True
    lock_installation_on_read = False
    lock_installation_on_write = True
    cancel_uncommitted_on_disconnect = False
    read_committed = False
    body_limit = DEFAULT_BODY_BYTES
    machine_auth = False
    execution_bearer = False
    reject_authorization: tuple[int, str, str] | None = None

    def dispatch(self, request: HttpRequest, *args: Any, **kwargs: Any) -> HttpResponseBase:
        if not self.database_required:
            return super().dispatch(request, *args, **kwargs)
        state = cast(_NativeRequest, request).veriq
        alias = state.alias
        try:
            if self.read_committed:
                with connections[alias].cursor() as cursor:
                    cursor.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            with transaction.atomic(using=alias):
                unsafe = request.method not in {"GET", "HEAD", "OPTIONS"}
                if self.lock_installation_on_read or (unsafe and self.lock_installation_on_write):
                    InstallationRow.objects.using(alias).select_for_update().get(singleton_key=1)
                state.check_connected()
                response = super().dispatch(request, *args, **kwargs)
                # 接下来由 atomic 结束事务。若此时客户端还在线，记录事务实际提交结果。
                state.check_connected()
                return response
        finally:
            connections[alias].close()

    def handle_exception(self, exc: Exception) -> Response:
        # DRF 的缺省处理会生成 detail 信封，向外交由同一个控制面 Problem 映射，事务自动回滚。
        raise exc

    def body(
        self, request: Request, schema: str, serializer: type[serializers.Serializer[Any]]
    ) -> dict[str, Any]:
        if request.content_type.split(";")[0] != "application/json":
            raise Problem(415, "JSON_REQUIRED", "Content-Type must be application/json")
        try:
            validate_api(schema, request.data)
            validated = serializer(data=request.data)
            if not validated.is_valid():
                raise Problem(400, "INVALID_REQUEST", "Request body is invalid")
            return dict(validated.validated_data)
        except (ValueError, ValidationError, RecursionError, ParseError):
            raise Problem(400, "INVALID_REQUEST", "Request body is invalid") from None


class NativeMachineAPIView(NativeAPIView):
    """机器方法使用自身凭据或登记密钥，并按原生协议校验显式发送的 Origin。"""

    authentication_classes = []
    machine_auth = True
    check_machine_origin = True


async def respond_native(
    request: HttpRequest,
    action: str,
    captures: tuple[str, ...],
    view: Callable[..., Response],
    config: Settings,
    db: Database,
    alias: str,
    verifier: OAuthVerifier | None,
    delivery: Delivery | None = None,
) -> HttpResponseBase:
    """匹配当前 Cookie 与 OAuth 契约，按已验证主体记录请求审计，并复用统一的日志关联头。"""
    trace = inbound_trace(request.headers, str(uuid4()))
    request_id = trace.request_id
    assert request_id is not None
    state = NativeRequestState(alias=alias, public_url=config.public_url, delivery=delivery)
    cast(_NativeRequest, request).veriq = state
    method = request.method or "UNKNOWN"
    started = monotonic()
    view_class = getattr(view, "cls", None)
    if getattr(view_class, "cancel_uncommitted_on_disconnect", False):
        state.disconnect = Event()
    disconnected = False

    async def completed(status: int) -> None:
        success = 200 <= status < 300
        expected_anonymous_read = (
            state.actor == UNATTRIBUTED and method == "GET" and action in {"setup", "oauth-config"}
        )
        with use_trace(trace), use_audit_actor(state.actor):
            if action not in PROBE_ACTIONS and (
                not success or (action not in CLIENT_INGEST_ACTIONS and not expected_anonymous_read)
            ):
                await record_operation_audit(
                    db,
                    http_operation_event(
                        request_id=request_id,
                        actor=state.actor,
                        operation=action,
                        method=method,
                        status=status,
                        workspace_id=state.workspace,
                        oauth=state.oauth_identity is not None,
                    ),
                )
            log(
                "_com_request_out",
                "request.finished",
                uri=action,
                errno=status,
                proc_time=round(monotonic() - started, 6),
            )

    with use_trace(trace):
        log("_com_request_in", "request.started", uri=action, method=method)
        problem: Problem | None = None
        try:
            machine = getattr(view_class, "machine_auth", False)
            authorization_error = getattr(view_class, "reject_authorization", None)
            bearer = (
                not machine
                and authorization_error is None
                and "Authorization" in request.headers
                and action
                not in {
                    "public-live",
                    "public-ready",
                }
            )
            unsafe = method not in {"GET", "HEAD", "OPTIONS"}
            if not machine and not bearer and unsafe:
                token = (
                    request.GET.get("_xsrf")
                    or request.headers.get("X-CSRF-Token")
                    or request.headers.get("X-Xsrftoken")
                    or request.headers.get("X-Csrftoken")
                    or ""
                )
                expected = _xsrf_value(request.COOKIES.get("_xsrf", ""))
                supplied = _xsrf_value(token)
                if not expected or not supplied or not compare_digest(expected, supplied):
                    raise Problem(403, "CSRF_FORBIDDEN", "CSRF validation failed")
            if authorization_error is not None and "Authorization" in request.headers:
                raise Problem(*authorization_error)
            if len(request.body) > getattr(view_class, "body_limit", DEFAULT_BODY_BYTES):
                raise Problem(413, "BODY_TOO_LARGE", "Request body exceeds operation limit")
            origin = request.headers.get("Origin")
            check_origin = (
                bool(origin) and getattr(view_class, "check_machine_origin", True)
                if machine
                else unsafe and not bearer
            )
            if check_origin and origin != config.public_url:
                raise Problem(403, "ORIGIN_FORBIDDEN", "Request origin is not allowed")
            if bearer and (
                not getattr(view_class, "execution_bearer", False)
                or request.headers["Authorization"].count(".") == 2
            ):
                if verifier is None:
                    raise Problem(
                        401, "EMPLOYEE_SESSION_REQUIRED", "Employee OAuth is not configured"
                    )
                state.oauth_identity = await verifier.verify(request.headers["Authorization"])
                state.oauth_session = await sync_to_async(establish_native_oauth)(
                    alias, config.session_hours, state.oauth_identity
                )
            dispatch = sync_to_async(view)(request, *captures)
            if state.disconnect is None:
                payload = await dispatch
            else:
                pending = asyncio.create_task(dispatch)
                try:
                    payload = await asyncio.shield(pending)
                except asyncio.CancelledError:
                    disconnected = True
                    state.disconnect.set()
                    payload = await asyncio.shield(pending)
            after = await state.after_commit() if state.after_commit is not None else None
            if after is not None:
                response: HttpResponseBase = after
            elif payload.status_code == 204:
                response = HttpResponse(status=204, headers=payload.headers)
                response.cookies = payload.cookies
                del response["Content-Type"]
            else:
                payload.data = {"data": payload.data, "requestId": request_id}
                response = payload
        except _UncommittedRequest:
            response = HttpResponse(status=499)
        except asyncio.CancelledError:
            if state.after_commit is not None or not getattr(
                view_class, "lock_installation_on_write", True
            ):
                await asyncio.shield(completed(499))
            raise
        except (IntegrityError, DomainIntegrityError):
            problem = Problem(409, "CONFLICT", "Request conflicts with existing data")
        except Problem as error:
            problem = error
        except ParseError:
            problem = Problem(400, "INVALID_REQUEST", "Request body is invalid")
        except Exception as error:
            log("_undef", "request.error", error_type=type(error).__name__)
            problem = Problem(500, "INTERNAL_ERROR", "An unexpected error occurred")
        if problem is not None:
            response = JsonResponse(
                {
                    "code": problem.code,
                    "message": problem.message,
                    "details": {},
                    "requestId": request_id,
                },
                status=problem.status,
            )
        if 200 <= response.status_code < 300 and state.activity is not None:
            db.record_session_activity(*state.activity)
        if isinstance(response, NativeStreamResponse):
            response.audit = completed
        else:
            await completed(response.status_code)
    if disconnected:
        raise asyncio.CancelledError
    for key, value in {
        "X-Request-Id": request_id,
        "Cache-Control": (
            "private, no-store"
            if response.get("Cache-Control") == "private, no-store"
            else "no-store"
        ),
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Accept-CH": "Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version",
        **trace_headers(trace),
    }.items():
        response[key] = value
    return response

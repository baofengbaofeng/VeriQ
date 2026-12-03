"""生产 DRF 操作共享当前 HTTP 认证、错误信封、MySQL 数据和请求关联。"""

import asyncio
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from datetime import datetime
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

from srv.operations.audit_contract import CLIENT_INGEST_ACTIONS, PROBE_ACTIONS
from srv.operations.audit_context import (
    UNATTRIBUTED,
    audit_actor,
    audit_request,
    authorized_audit_workspace,
    bind_audit_workspace,
    bind_authenticated_actor,
    use_audit_actor,
)
from srv.accounts.auth.oauth import OAuthIdentity, OAuthVerifier
from srv.accounts.models import EmployeeRow, GrantRow, SessionRow
from srv.persistence.django_orm import lock_native_installation
from srv.persistence.db import SESSION_ACTIVITY_INTERVAL, Database
from srv.accounts.delivery import Delivery
from srv.transport.control_limits import DEFAULT_BODY_BYTES
from srv.core.log import log
from srv.core.logging_context import inbound_trace, trace_headers, use_trace
from srv.accounts.oauth_orm import establish_native_oauth
from srv.operations.operation_audit import http_operation_event
from srv.core.clock import now
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.operations.services.operation_audit import record_operation_audit
from srv.config.settings import Settings
from srv.transport.stream_transport import NativeStreamResponse
from srv.core.validation import validate_api


@dataclass
class NativeRequestState:
    """保存本次数据库别名、已验证身份及提交后的响应动作，业务线程只接收当前请求的作用域，归因不会跨请求复用。"""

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
        """启用断线取消时读取监听线程设置的信号，在本次事务尚可回滚的边界抛出中断，避免保留未提交的变更。"""
        if self.disconnect is not None and self.disconnect.is_set():
            raise _UncommittedRequest


class _UncommittedRequest(Exception):
    """原生事务到达提交边界前发现客户端断开，以内部异常触发回滚，并由调用方记录对应的客户端中断结果。"""


class _NativeRequest(HttpRequest):
    veriq: NativeRequestState


class DjangoQueryArguments:
    """保留原请求中的全部参数值，统一分页及重复参数校验可区分空参数、重复键和真实缺省，避免默认取最后一个值。"""

    def __init__(self, params: QueryDict) -> None:
        self.params = params

    def get_query_arguments(self, name: str, strip: bool = True) -> list[str]:
        """按提交顺序交付同一键的每个参数值，调用方可明确要求保留空白，其余筛选使用去除首尾空白的文本。"""
        values = self.params.getlist(name)
        return [value.strip() for value in values] if strip else values


def native_state(request: Request | HttpRequest) -> NativeRequestState:
    """获取绑定在 Django 底层请求上的身份作用域，普通 HTTP 头与查询不能赋值这些字段。"""
    raw = request._request if isinstance(request, Request) else request
    return cast(_NativeRequest, raw).veriq


def native_employee(request: Request) -> EmployeeRow:
    """从当前原生事务经过 DRF 认证的身份读取员工模型，匿名或机器主体访问员工操作时得到统一的认证错误。"""
    employee = request.user
    if not isinstance(employee, EmployeeRow):
        raise Problem(401, "AUTHENTICATION_REQUIRED", "Please sign in")
    return employee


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
    """为当前浏览器签发带掩码的双提交请求令牌，原 Cookie 仍可用时沿用内部值，缺失或失效时同时设置新 Cookie。"""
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
    """将已经由当前会话验证的员工标识绑定为请求审计主体，后续事务和部署节点可沿用相同的业务身份归因。"""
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
    """用验证后的 Runtime 或服务主体登记机器请求归因，只绑定调用方已确认的工作区，没有确认时清除该范围。"""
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
    """认证同时支持已安装浏览器会话和已校验的员工 OAuth，为两种来源复核未过期会话以及员工仍处于启用状态。"""

    def authenticate(self, request: Request) -> tuple[EmployeeRow, SessionRow]:
        """在请求数据库中复核会话持有人、当前账号状态及 OAuth 的撤销水位，成功后绑定审计主体和有界活动记录。"""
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
    """由共同的事务与授权入口处理生产 DRF 操作，读写分别应用声明的安装锁策略，并保留原错误及响应形状。"""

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
    audit_aborted_request = False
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
                    lock_native_installation(alias)
                if self.cancel_uncommitted_on_disconnect:
                    state.check_connected()
                response = super().dispatch(request, *args, **kwargs)
                # 只有采用断线回滚的入口在提交前再查看连接；可重放机器写入继续结算，单独审计响应是否已中断。
                if self.cancel_uncommitted_on_disconnect:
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
        """先核对请求媒体类型和已发布 JSON schema，再提取 DRF 已验证字段，解析或校验失败统一返回公开错误码。"""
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
    """机器方法沿用自身凭据或登记密钥，由原生协议校验显式发送的 Origin，不使用同行员工会话决定机器权限。"""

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
    *,
    delivery_aborted: Event | None = None,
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
    rollback_on_disconnect = getattr(view_class, "cancel_uncommitted_on_disconnect", False)
    state.disconnect = Event() if rollback_on_disconnect else delivery_aborted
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
            if not rollback_on_disconnect:
                payload = await dispatch
            else:
                assert state.disconnect is not None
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
            if (
                state.after_commit is not None
                or delivery_aborted is not None
                or not getattr(view_class, "lock_installation_on_write", True)
            ):
                await asyncio.shield(completed(499))
            raise
        except IntegrityError:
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
            abandoned = delivery_aborted is not None and delivery_aborted.is_set()
            await completed(499 if abandoned else response.status_code)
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

"""原生员工认证使用现行安装、账号、授权与会话表，提供首次安装、登录、会话探测及密码重置接口。"""

from collections.abc import Callable
from datetime import UTC, timedelta
from email.utils import formatdate
from secrets import token_urlsafe
from typing import Any, cast

from asgiref.sync import async_to_sync
from django.db.models.functions import Now
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.passwords import dummy_hash, hash_password, verify
from srv.accounts.auth.session_client import session_client_metadata
from srv.accounts.delivery import ResetDispatcher
from srv.accounts.employee_orm import (
    create_employee_session,
    employee_payload,
    invalidate_employee_sessions,
    record_employee_audit,
    revoke_employee_session,
)
from srv.accounts.models import EmployeePasswordRow, ResetTokenRow, SessionRow
from srv.operations.services.installation_orm import initialize_installation
from srv.config.settings import Settings
from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.operations.models import InstallationRow
from srv.transport.native_control import (
    NativeAPIView,
    bind_native_employee,
    csrf_response_token,
    native_employee,
    native_state,
)
from srv.transport.serializers import RequestSerializer


class _Empty(RequestSerializer[Any]):
    pass


class _Email(RequestSerializer[Any]):
    email = serializers.CharField(trim_whitespace=False)


class _Login(_Email):
    password = serializers.CharField(trim_whitespace=False)


class _Setup(_Login):
    installationSecret = serializers.CharField(trim_whitespace=False)
    displayName = serializers.CharField(trim_whitespace=False)


class _PasswordReset(RequestSerializer[Any]):
    token = serializers.CharField(trim_whitespace=False)
    newPassword = serializers.CharField(trim_whitespace=False)


class _AuthView(NativeAPIView):
    config: Settings | None = None

    @property
    def secure_cookie(self) -> bool:
        """依据当前部署环境控制认证 Cookie 的安全标志，生产响应统一要求浏览器通过安全连接发送。"""
        return self.config is not None and self.config.environment == "production"

    def session_response(
        self,
        request: Request,
        employee: dict[str, str | bool],
        expiry: str,
    ) -> Response:
        """构造共享员工会话响应，返回公开身份、有效期与适用的防跨站令牌，区分浏览器会话和 OAuth。"""
        response = Response()
        token = (
            "not-applicable"
            if native_state(request).oauth_identity is not None
            else csrf_response_token(request, response, secure=self.secure_cookie)
        )
        response.data = {"user": employee, "csrfToken": token, "expiresAt": expiry}
        return response


class Setup(_AuthView):
    """首次安装接口读取初始化状态并校验一次性安装秘密，由安装事务负责建立首个系统管理员和完成标记。"""

    authentication_classes = []

    def get(self, request: Request) -> Response:
        """读取安装单例的初始化状态，并为浏览器客户端提供提交安装请求所需的防跨站请求伪造令牌。"""
        state = native_state(request)
        initialized = (
            InstallationRow.objects.using(state.alias)
            .filter(singleton_key=1, initialized=True)
            .exists()
        )
        response = Response()
        token = (
            ""
            if state.oauth_identity
            else csrf_response_token(request, response, secure=self.secure_cookie)
        )
        response.data = {"initialized": initialized, "csrfToken": token}
        return response

    def post(self, request: Request) -> Response:
        """核对且消费一次性安装秘密，在同一事务创建首个系统管理员、标记安装完成并记录关联审计。"""
        data = self.body(request, "SetupRequest", _Setup)
        state = native_state(request)
        employee = initialize_installation(state.alias, data, "SYSTEM:INSTALLATION_SETUP")
        return Response(employee_payload(employee), status=201)


class OAuthConfiguration(_AuthView):
    """向 Web 与桌面客户端投影当前部署的公开员工 OAuth 配置，供注册的员工会话流程选择授权入口。"""

    authentication_classes = []
    database_required = False

    def get(self, request: Request) -> Response:
        """向访问者返回公开的身份发现参数，运营方尚未配置身份提供方时返回固定错误并保持认证流程关闭。"""
        # 员工 OAuth 发现以运营方策略中的实例配置为准，调用者提供的请求内容不能改写可信身份提供方地址。
        del request
        if self.config is None or self.config.employee_oauth is None:
            raise Problem(503, "OAUTH_NOT_CONFIGURED", "Employee OAuth is not configured")
        return Response(self.config.employee_oauth.public())


class CheckedSession(_AuthView):
    """员工会话探测返回当前认证身份和到期时间，关闭本次活动时间刷新以维持检测的只读语义。"""

    def get(self, request: Request) -> Response:
        """复用已验证的当前会话，返回公开员工资料、适用的防跨站令牌及该会话的现行到期时间。"""
        native_state(request).activity = None
        current = cast(SessionRow, request.auth)
        return self.session_response(
            request, employee_payload(native_employee(request)), stamp(current.expires_at)
        )


class Login(_AuthView):
    """员工邮箱和口令登录复用统一的失败响应，创建新的会话摘要、审计及浏览器会话 Cookie。"""

    authentication_classes = []

    def post(self, request: Request) -> Response:
        """使用规范化邮箱与 Argon2 核对口令，替换请求中的旧浏览器会话并返回新会话及防跨站令牌。"""
        data = self.body(request, "LoginRequest", _Login)
        state = native_state(request)
        employee = (
            EmployeePasswordRow.objects.using(state.alias)
            .filter(email=data["email"].lower())
            .first()
        )
        valid = async_to_sync(verify)(
            employee.password_hash if employee else dummy_hash, data["password"]
        )
        if not valid or employee is None or employee.disabled:
            raise Problem(401, "INVALID_CREDENTIALS", "Email or password is incorrect")
        bind_native_employee(state, employee.business_id)
        created = now()
        assert self.config is not None
        expiry = created + timedelta(hours=self.config.session_hours)
        token = token_urlsafe(32)
        metadata = session_client_metadata(request.headers)
        sessions = SessionRow.objects.using(state.alias)
        if old := request.COOKIES.get("veriq_session"):
            sessions.filter(token_hash=digest(old)).delete()
        create_employee_session(
            state.alias,
            employee_id=employee.business_id,
            token_hash=digest(token),
            expires=expiry,
            created=created,
            editor=state.actor,
            metadata=metadata,
        )
        record_employee_audit(
            state.alias,
            "session.created",
            editor=state.actor,
            employee_id=employee.business_id,
            target_id=employee.business_id,
        )
        response = self.session_response(request, employee_payload(employee), stamp(expiry))
        expires = formatdate(expiry.replace(tzinfo=UTC).timestamp(), usegmt=True)
        response.set_cookie(
            "veriq_session",
            token,
            httponly=True,
            secure=self.secure_cookie,
            samesite="Strict",
            expires=expires,
            path="/",
        )
        return response


class Logout(_AuthView):
    """退出入口撤销当前员工会话及绑定授权，同时使浏览器保存的会话 Cookie 到期并记录审计。"""

    def post(self, request: Request) -> Response:
        """校验空对象和已认证会话，在安装事务记录注销并撤销当前会话，响应使用原路径清除 Cookie。"""
        self.body(request, "Empty", _Empty)
        state = native_state(request)
        current = cast(SessionRow, request.auth)
        revoke_employee_session(state.alias, current.business_id, state.actor)
        record_employee_audit(
            state.alias,
            "session.logout",
            editor=state.actor,
            employee_id=current.user_id,
            target_id=current.user_id,
        )
        state.activity = None
        response = Response({})
        response.delete_cookie("veriq_session", path="/", samesite="Strict")
        if self.secure_cookie:
            response.cookies["veriq_session"]["secure"] = True
        return response


class RequestPasswordReset(_AuthView):
    """接受公开密码重置请求，按邮箱和连接来源提交异步任务，调用方收到统一空结果以保护账户可见性。"""

    authentication_classes = []
    database_required = False
    dispatcher: ResetDispatcher | None = None

    def post(self, request: Request) -> Response:
        """仅校验公开邮箱请求，提交后交由后台处理限流、账号查询、令牌签发和投递，响应保持一致。"""
        data = self.body(request, "EmailRequest", _Email)
        dispatcher = self.dispatcher
        assert dispatcher is not None

        async def enqueue() -> None:
            dispatcher.submit(data["email"], source=request.META.get("REMOTE_ADDR"))

        native_state(request).after_commit = enqueue
        return Response({})


class ConfirmPasswordReset(_AuthView):
    """按有效的单次令牌重置启用员工的口令，消费令牌、撤销旧认证并记入目标员工的领域审计。"""

    authentication_classes = []

    def post(self, request: Request) -> Response:
        """对照数据库当前时间匹配未消费令牌，更新已验证目标的口令散列，在同一事务撤销现有会话。"""
        data = self.body(request, "ResetPasswordRequest", _PasswordReset)
        state = native_state(request)
        token = (
            ResetTokenRow.objects.using(state.alias)
            .filter(token_hash=digest(data["token"]), consumed=False, expires_at__gt=Now())
            .first()
        )
        invalid = Problem(400, "INVALID_RESET_TOKEN", "Reset link is invalid or expired")
        if token is None:
            raise invalid
        employees = EmployeePasswordRow.objects.using(state.alias).filter(
            business_id=token.user_id, disabled=False
        )
        if not employees.exists():
            raise invalid
        bind_native_employee(state, token.user_id)
        employees.update(
            password_hash=async_to_sync(hash_password)(data["newPassword"]), updated_by=state.actor
        )
        token.consumed = True
        token.updated_by = state.actor
        token.save(update_fields=["consumed", "updated_by"])
        invalidate_employee_sessions(state.alias, token.user_id, state.actor)
        record_employee_audit(
            state.alias,
            "password.reset",
            editor=state.actor,
            employee_id=None,
            target_id=token.user_id,
        )
        return Response({})


def auth_views(
    config: Settings, dispatcher: ResetDispatcher
) -> dict[tuple[str, str], Callable[..., Response]]:
    """将安装、登录、会话和重置回调绑定到生产认证路径，向需要环境配置或异步投递的视图注入依赖。"""
    setup = Setup.as_view(config=config)
    return {
        ("setup", "GET"): setup,
        ("setup", "POST"): setup,
        ("oauth-config", "GET"): OAuthConfiguration.as_view(config=config),
        ("session", "GET"): CheckedSession.as_view(config=config),
        ("login", "POST"): Login.as_view(config=config),
        ("logout", "POST"): Logout.as_view(config=config),
        ("reset-request", "POST"): RequestPasswordReset.as_view(dispatcher=dispatcher),
        ("reset-confirm", "POST"): ConfirmPasswordReset.as_view(),
    }

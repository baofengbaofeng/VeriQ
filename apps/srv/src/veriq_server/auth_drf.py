"""在现行 0040 表上实现首次安装、认证、会话探测和密码重置。"""

from collections.abc import Callable
from datetime import UTC, timedelta
from email.utils import formatdate
from hmac import compare_digest
from secrets import token_urlsafe
from typing import Any, cast

from asgiref.sync import async_to_sync
from django.db.models.functions import Now
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.session_client import session_client_metadata
from .control_orm import EmployeePasswordRow, InstallationRow, ResetTokenRow, SessionRow
from .delivery import ResetDispatcher
from .employee_orm import (
    create_employee,
    create_employee_session,
    employee_payload,
    invalidate_employee_sessions,
    record_employee_audit,
    revoke_employee_session,
)
from .native_control import (
    NativeAPIView,
    bind_native_employee,
    csrf_response_token,
    native_employee,
    native_state,
)
from .service import Problem, digest, dummy_hash, hash_password, now, stamp, verify
from .settings import Settings


class _Empty(serializers.Serializer[Any]):
    pass


class _Email(serializers.Serializer[Any]):
    email = serializers.CharField(trim_whitespace=False)


class _Login(_Email):
    password = serializers.CharField(trim_whitespace=False)


class _Setup(_Login):
    installationSecret = serializers.CharField(trim_whitespace=False)
    displayName = serializers.CharField(trim_whitespace=False)


class _PasswordReset(serializers.Serializer[Any]):
    token = serializers.CharField(trim_whitespace=False)
    newPassword = serializers.CharField(trim_whitespace=False)


class _AuthView(NativeAPIView):
    config: Settings | None = None

    @property
    def secure_cookie(self) -> bool:
        return self.config is not None and self.config.environment == "production"

    def session_response(
        self,
        request: Request,
        employee: dict[str, str | bool],
        expiry: str,
    ) -> Response:
        response = Response()
        token = (
            "not-applicable"
            if native_state(request).oauth_identity is not None
            else csrf_response_token(request, response, secure=self.secure_cookie)
        )
        response.data = {"user": employee, "csrfToken": token, "expiresAt": expiry}
        return response


class Setup(_AuthView):
    authentication_classes = []

    def get(self, request: Request) -> Response:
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
        data = self.body(request, "SetupRequest", _Setup)
        state = native_state(request)
        tables = InstallationRow.objects.using(state.alias)
        installation = tables.get(singleton_key=1)
        if installation.initialized:
            raise Problem(409, "ALREADY_INITIALIZED", "Installation already initialized")
        if not installation.has_setup_secret_hash or not compare_digest(
            installation.setup_secret_hash, digest(data["installationSecret"])
        ):
            raise Problem(403, "INVALID_INSTALLATION_SECRET", "Installation secret is invalid")
        editor = "SYSTEM:INSTALLATION_SETUP"
        employee = create_employee(
            state.alias,
            email=data["email"],
            name=data["displayName"],
            password=data["password"],
            editor=editor,
            system_admin=True,
        )
        tables.filter(pk=installation.pk).update(
            initialized=True, setup_secret_hash="", has_setup_secret_hash=False, updated_by=editor
        )
        record_employee_audit(
            state.alias,
            "installation.initialized",
            editor=editor,
            employee_id=employee.business_id,
            target_id=employee.business_id,
        )
        return Response(employee_payload(employee), status=201)


class OAuthConfiguration(_AuthView):
    authentication_classes = []
    database_required = False

    def get(self, request: Request) -> Response:
        if self.config is None or self.config.employee_oauth is None:
            raise Problem(503, "OAUTH_NOT_CONFIGURED", "Employee OAuth is not configured")
        return Response(self.config.employee_oauth.public())


class CheckedSession(_AuthView):
    def get(self, request: Request) -> Response:
        native_state(request).activity = None
        current = cast(SessionRow, request.auth)
        return self.session_response(
            request, employee_payload(native_employee(request)), stamp(current.expires_at)
        )


class Login(_AuthView):
    authentication_classes = []

    def post(self, request: Request) -> Response:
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
    def post(self, request: Request) -> Response:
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
    authentication_classes = []
    database_required = False
    dispatcher: ResetDispatcher | None = None

    def post(self, request: Request) -> Response:
        data = self.body(request, "EmailRequest", _Email)
        dispatcher = self.dispatcher
        assert dispatcher is not None

        async def enqueue() -> None:
            dispatcher.submit(data["email"], source=request.META.get("REMOTE_ADDR"))

        native_state(request).after_commit = enqueue
        return Response({})


class ConfirmPasswordReset(_AuthView):
    authentication_classes = []

    def post(self, request: Request) -> Response:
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

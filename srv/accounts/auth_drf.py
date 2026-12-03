"""Native employee authentication uses the current installation, account, grant, and session tables.

It provides first-run setup, login, session probe, and password reset endpoints.
"""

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
        """Control the auth cookie's secure flag based on the current deployment environment.

        Production responses uniformly require the browser to send the cookie over a secure connection.
        """
        return self.config is not None and self.config.environment == "production"

    def session_response(
        self,
        request: Request,
        employee: dict[str, str | bool],
        expiry: str,
    ) -> Response:
        """Build the shared employee session response.

        It returns the public identity, expiry, and applicable CSRF token, distinguishing browser
        sessions from OAuth.
        """
        response = Response()
        token = (
            "not-applicable"
            if native_state(request).oauth_identity is not None
            else csrf_response_token(request, response, secure=self.secure_cookie)
        )
        response.data = {"user": employee, "csrfToken": token, "expiresAt": expiry}
        return response


class Setup(_AuthView):
    """First-run setup reads the initialization state and validates the one-time installation secret.

    The installation transaction creates the first system administrator and the completion marker.
    """

    authentication_classes = []

    def get(self, request: Request) -> Response:
        """Read the initialization state of the installation singleton.

        Browser clients also receive the CSRF token needed to submit the setup request.
        """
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
        """Verify and consume the one-time installation secret.

        The same transaction creates the first system administrator, marks the installation complete,
        and records the associated audit.
        """
        data = self.body(request, "SetupRequest", _Setup)
        state = native_state(request)
        employee = initialize_installation(state.alias, data, "SYSTEM:INSTALLATION_SETUP")
        return Response(employee_payload(employee), status=201)


class OAuthConfiguration(_AuthView):
    """Project the current deployment's public employee OAuth configuration to Web and desktop clients.

    Registered employee session flows use it to choose an authorization entry point.
    """

    authentication_classes = []
    database_required = False

    def get(self, request: Request) -> Response:
        """Return public identity discovery parameters to visitors.

        When the operator has not configured an identity provider, return a fixed error and keep the
        authentication flow closed.
        """
        # Employee OAuth discovery relies on the instance configuration in the operator policy;
        # request content supplied by callers cannot rewrite the trusted identity provider address.
        del request
        if self.config is None or self.config.employee_oauth is None:
            raise Problem(503, "OAUTH_NOT_CONFIGURED", "Employee OAuth is not configured")
        return Response(self.config.employee_oauth.public())


class CheckedSession(_AuthView):
    """The employee session probe returns the current authenticated identity and expiry.

    It disables activity-time refresh for this request to keep the probe read-only.
    """

    def get(self, request: Request) -> Response:
        """Reuse the verified current session for the session probe response.

        The response returns the public employee profile, the applicable CSRF token, and the
        session's current expiry.
        """
        native_state(request).activity = None
        current = cast(SessionRow, request.auth)
        return self.session_response(
            request, employee_payload(native_employee(request)), stamp(current.expires_at)
        )


class Login(_AuthView):
    """Employee email and password login reuses a uniform failure response.

    It creates a new session digest, audit record, and browser session cookie.
    """

    authentication_classes = []

    def post(self, request: Request) -> Response:
        """Verify the password with Argon2 against the normalized email.

        The old browser session in the request is replaced, and the response returns the new session
        and CSRF token.
        """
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
    """The logout endpoint revokes the current employee session and its bound grants.

    It also expires the browser's stored session cookie and records an audit.
    """

    def post(self, request: Request) -> Response:
        """Validate the empty object and the authenticated session.

        The installation transaction records the logout and revokes the current session, and the
        response clears the cookie on the original path.
        """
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
    """Accept public password reset requests and submit an asynchronous task.

    The task is keyed by email and connection source; callers receive a uniform empty result to
    protect account visibility.
    """

    authentication_classes = []
    database_required = False
    dispatcher: ResetDispatcher | None = None

    def post(self, request: Request) -> Response:
        """Only validate the public email request before background processing.

        The background then handles rate limiting, account lookup, token issuance, and delivery,
        keeping the response uniform.
        """
        data = self.body(request, "EmailRequest", _Email)
        dispatcher = self.dispatcher
        assert dispatcher is not None

        async def enqueue() -> None:
            dispatcher.submit(data["email"], source=request.META.get("REMOTE_ADDR"))

        native_state(request).after_commit = enqueue
        return Response({})


class ConfirmPasswordReset(_AuthView):
    """Reset an enabled employee's password using a valid single-use token.

    The token is consumed, old authentication is revoked, and the target employee's domain audit is
    recorded.
    """

    authentication_classes = []

    def post(self, request: Request) -> Response:
        """Match an unconsumed token against the database's current time.

        The verified target's password hash is updated, and existing sessions are revoked in the
        same transaction.
        """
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
    """Bind setup, login, session, and reset callbacks to the production auth paths.

    Views that need environment configuration or asynchronous delivery receive their dependencies
    here.
    """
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

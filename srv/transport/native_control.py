"""Production DRF operations share current HTTP authentication, error envelopes, MySQL data, and request correlation."""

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
from srv.core.logging_context import TraceContext, inbound_trace, trace_headers, use_trace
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
class NativeRequestState:  # pylint: disable=too-many-instance-attributes
    """Save this request's database alias, verified identity, and post-commit response actions.

    The business thread only receives the current request scope, and attribution is not reused across requests.
    """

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
        """When disconnect cancellation is enabled, read the signal set by the listener thread.

        Raise an interruption at a boundary where this transaction can still roll back, avoiding retaining uncommitted
        changes.
        """
        if self.disconnect is not None and self.disconnect.is_set():
            raise _UncommittedRequest


class _UncommittedRequest(Exception):
    """The native transaction detects a client disconnect before reaching the commit boundary.

    Triggers rollback with an internal exception, and the caller records the corresponding client interruption result.
    """


class _NativeRequest(HttpRequest):
    veriq: NativeRequestState


# Adapt the Django query collection to the pagination reader.
class DjangoQueryArguments:  # pylint: disable=too-few-public-methods
    """Preserve all parameter values from the original request; unified pagination.

    Duplicate-parameter validation can distinguish empty parameters, repeated keys, and true absence, avoiding
    defaulting to the last value.
    """

    def __init__(self, params: QueryDict) -> None:
        self.params = params

    def get_query_arguments(self, name: str, strip: bool = True) -> list[str]:
        """Deliver every parameter value for the same key in submission order.

        Callers can explicitly request preserving whitespace, while other filters use text with leading and trailing
        whitespace removed.
        """
        values = self.params.getlist(name)
        return [value.strip() for value in values] if strip else values


def native_state(request: Request | HttpRequest) -> NativeRequestState:
    """Obtain the identity scope bound to the underlying Django request; ordinary HTTP headers.

    Queries cannot assign these fields.
    """
    # DRF stores the original Django request behind this attribute.
    # pylint: disable-next=protected-access
    raw = request._request if isinstance(request, Request) else request
    return cast(_NativeRequest, raw).veriq


def native_employee(request: Request) -> EmployeeRow:
    """Read the employee model from the identity authenticated through DRF in the current native transaction.

    Anonymous or machine-subject access to employee operations gets a unified authentication error.
    """
    employee = request.user
    if not isinstance(employee, EmployeeRow):
        raise Problem(401, "AUTHENTICATION_REQUIRED", "Please sign in")
    return employee


def _masked_xsrf_value(value: str) -> bytes | None:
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


def _xsrf_value(value: str) -> bytes | None:
    if re.match(r"^[0-9]+\|", value):
        return _masked_xsrf_value(value)
    if not value:
        return None
    try:
        return bytes.fromhex(value)
    except ValueError:
        return value.encode()


def csrf_response_token(request: Request, response: Response, *, secure: bool) -> str:
    """Issue a masked double-submit request token for the current browser; reuse the internal value.

    The original Cookie is still valid, and set a new Cookie together when missing or invalid.
    """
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
    """Bind the employee ID already verified by the current session as the request audit subject.

    Subsequent transactions and deployment nodes can attribute to the same business identity.
    """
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
    """Register machine request attribution with the verified Runtime or service subject.

    Binding only the workspace confirmed by the caller and clearing that scope when unconfirmed.
    """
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
    """Authentication supports both an installed browser session and a verified employee OAuth.

    Re-checking unexpired sessions and that the employee is still enabled for both sources.
    """

    def authenticate(self, request: Request) -> tuple[EmployeeRow, SessionRow]:
        """Re-check the session holder, current account state, and OAuth revocation watermark in the request database.

        On success, bind the audit subject and bounded activity record.
        """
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
    """Handle production DRF operations through the common transaction and authorization entry; reads.

    Writes apply the declared installation lock policy respectively, and the original error and response shapes are
    preserved.
    """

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
                # Only entries using disconnect rollback check the connection again before commit; replayable machine
                # writes continue settling, and whether the response was interrupted is audited separately.
                if self.cancel_uncommitted_on_disconnect:
                    state.check_connected()
                return response
        finally:
            connections[alias].close()

    def handle_exception(self, exc: Exception) -> Response:
        # DRF's default handling generates a detail envelope; outward it is mapped by the same control-plane Problem,
        # and the transaction rolls back automatically.
        raise exc

    def body(
        self, request: Request, schema: str, serializer: type[serializers.Serializer[Any]]
    ) -> dict[str, Any]:
        """First verify the request media type and published JSON schema, then extract DRF-validated fields.

        Parse or validation failures uniformly return a public error code.
        """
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

    def require_no_body(self, request: Request) -> None:
        """Reject submitted bytes when the published operation has no request body."""
        if request.body:
            raise Problem(400, "INVALID_REQUEST", "This operation does not take a request body")


class NativeMachineAPIView(NativeAPIView):
    """Machine methods use their own credential or enrollment key.

    The native protocol verifies the explicitly sent Origin, and a co-located employee session never determines machine
    permission.
    """

    authentication_classes = []
    machine_auth = True
    check_machine_origin = True


@dataclass(frozen=True)
class NativeOperation:
    """Associate the registered operation name and view with the route captures for this request."""

    action: str
    view: Callable[..., Response]
    captures: tuple[str, ...]

    @property
    def view_class(self) -> Any:
        """Read the policy declared by the view bound to this route."""
        return getattr(self.view, "cls", None)


@dataclass(frozen=True)
class NativeServices:
    """Provide the installation-bound dependencies for native DRF request processing."""

    config: Settings
    database: Database
    alias: str
    verifier: OAuthVerifier | None
    delivery: Delivery | None = None


@dataclass
class _RequestAudit:
    """Retain verified attribution until the HTTP response or stream has finished."""

    state: NativeRequestState
    action: str
    method: str
    trace: TraceContext
    db: Database
    started: float

    async def completed(self, status: int) -> None:
        """Record the observed result under the original request trace and identity."""
        state, method, action, trace = self.state, self.method, self.action, self.trace
        request_id = trace.request_id
        assert request_id is not None
        success = 200 <= status < 300
        expected_anonymous_read = (
            state.actor == UNATTRIBUTED and method == "GET" and action in {"setup", "oauth-config"}
        )
        with use_trace(trace), use_audit_actor(state.actor):
            if action not in PROBE_ACTIONS and (
                not success or (action not in CLIENT_INGEST_ACTIONS and not expected_anonymous_read)
            ):
                await record_operation_audit(
                    self.db,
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
                proc_time=round(monotonic() - self.started, 6),
            )


async def _authorize_request(
    request: HttpRequest,
    action: str,
    view_class: Any,
    services: NativeServices,
    state: NativeRequestState,
) -> None:
    """Verify the request origin and credentials before invoking its registered domain view."""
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
    unsafe = (request.method or "UNKNOWN") not in {"GET", "HEAD", "OPTIONS"}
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
    if check_origin and origin != services.config.public_url:
        raise Problem(403, "ORIGIN_FORBIDDEN", "Request origin is not allowed")
    if bearer and (
        not getattr(view_class, "execution_bearer", False)
        or request.headers["Authorization"].count(".") == 2
    ):
        if services.verifier is None:
            raise Problem(401, "EMPLOYEE_SESSION_REQUIRED", "Employee OAuth is not configured")
        state.oauth_identity = await services.verifier.verify(request.headers["Authorization"])
        state.oauth_session = await sync_to_async(establish_native_oauth)(
            state.alias, services.config.employee_oauth_session_hours, state.oauth_identity
        )


async def _dispatch_response(
    request: HttpRequest,
    operation: NativeOperation,
    state: NativeRequestState,
    request_id: str,
    *,
    rollback_on_disconnect: bool,
) -> tuple[HttpResponseBase, bool]:
    """Wait for a running transaction to settle before composing its post-commit response."""
    disconnected = False
    dispatch = sync_to_async(operation.view)(request, *operation.captures)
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
    return response, disconnected


async def respond_native(
    request: HttpRequest,
    operation: NativeOperation,
    services: NativeServices,
    *,
    delivery_aborted: Event | None = None,
) -> HttpResponseBase:
    """Match the current Cookie and OAuth contract, record request audit with the verified subject.

    Reuse unified log correlation headers.
    """
    trace = inbound_trace(request.headers, str(uuid4()))
    request_id = trace.request_id
    assert request_id is not None
    state = NativeRequestState(
        alias=services.alias, public_url=services.config.public_url, delivery=services.delivery
    )
    cast(_NativeRequest, request).veriq = state
    audit = _RequestAudit(
        state, operation.action, request.method or "UNKNOWN", trace, services.database, monotonic()
    )
    rollback_on_disconnect = getattr(
        operation.view_class, "cancel_uncommitted_on_disconnect", False
    )
    state.disconnect = Event() if rollback_on_disconnect else delivery_aborted
    disconnected = False

    with use_trace(trace):
        log("_com_request_in", "request.started", uri=operation.action, method=audit.method)
        problem: Problem | None = None
        try:
            await _authorize_request(
                request, operation.action, operation.view_class, services, state
            )
            response, disconnected = await _dispatch_response(
                request,
                operation,
                state,
                request_id,
                rollback_on_disconnect=rollback_on_disconnect,
            )
        except _UncommittedRequest:
            response = HttpResponse(status=499)
        except asyncio.CancelledError:
            if (
                state.after_commit is not None
                or delivery_aborted is not None
                or not getattr(operation.view_class, "lock_installation_on_write", True)
            ):
                await asyncio.shield(audit.completed(499))
            raise
        except IntegrityError:
            problem = Problem(409, "CONFLICT", "Request conflicts with existing data")
        except Problem as error:
            problem = error
        except ParseError:
            problem = Problem(400, "INVALID_REQUEST", "Request body is invalid")
        # Domain-specific failures are mapped above; uncategorized exceptions must return the safe HTTP envelope.
        except Exception as error:  # pylint: disable=broad-exception-caught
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
            services.database.record_session_activity(*state.activity)
        if isinstance(response, NativeStreamResponse):
            response.audit = audit.completed
        else:
            abandoned = delivery_aborted is not None and delivery_aborted.is_set()
            await audit.completed(499 if abandoned else response.status_code)
    if disconnected:
        raise asyncio.CancelledError
    return _correlate_response(response, trace)


def _correlate_response(response: HttpResponseBase, trace: TraceContext) -> HttpResponseBase:
    """Set private response headers and propagate the originating trace identifiers."""
    assert trace.request_id is not None
    for key, value in {
        "X-Request-Id": trace.request_id,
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

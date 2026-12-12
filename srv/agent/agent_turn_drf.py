"""Native conversation send, live stream, and explicit confirmation validate employee and session.

The domain service uniformly handles budget, confirmation, and reply settlement.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncGenerator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any, cast

from django.http import JsonResponse
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.accounts.auth.oauth import OAuthVerifier
from srv.accounts.models import EmployeeRow, SessionRow
from srv.accounts.oauth_orm import resolve_native_oauth
from srv.agent.agent_session_drf import SessionAccess, owned_agent_session
from srv.agent.models import AgentSessionRow
from srv.agent.services.agent_attachments import AGENT_TURN_BODY_LIMIT
from srv.agent.services.agent_domains import requires_evidence_view, route_domains
from srv.agent.services.conversational_agent import ConversationalAgent, confirmation_actions
from srv.config.settings import Settings
from srv.core.clock import now
from srv.core.log import log
from srv.core.logging_context import TraceContext, current_trace, use_trace
from srv.core.problem import Problem
from srv.operations.audit_context import audit_request, bind_authenticated_actor
from srv.persistence.db import Database
from srv.persistence.django_orm import run_orm_transaction
from srv.transport.native_control import NativeAPIView, native_employee, native_state
from srv.transport.serializers import RequestSerializer
from srv.transport.stream_transport import NativeStreamResponse
from srv.workspaces.services.access_orm import member_workspaces, workspace_actor


class _TurnInput(RequestSerializer[Any]):
    requestId = serializers.CharField(trim_whitespace=False)
    expectedProposalId = serializers.CharField(trim_whitespace=False, required=False)
    requirementDocumentId = serializers.CharField(trim_whitespace=False, required=False)
    requirementAttachmentIds = serializers.ListField(child=serializers.CharField(), required=False)
    domain = serializers.CharField(trim_whitespace=False, required=False)
    runId = serializers.CharField(trim_whitespace=False, required=False)
    defectId = serializers.CharField(trim_whitespace=False, required=False)
    text = serializers.CharField(allow_blank=True, trim_whitespace=False)
    attachments = serializers.ListField(required=False)
    delegationMode = serializers.CharField(trim_whitespace=False, required=False)


@dataclass(frozen=True)
class _ConversationSettings:
    database: Database
    settings: Settings
    verifier: OAuthVerifier | None


@dataclass(frozen=True)
class _DeliveryAccess:
    owned: AgentSessionRow
    permission: Permission
    evidence_view: bool


def _conversation(
    request: Request, session: SessionRow, config: _ConversationSettings, access: _DeliveryAccess
) -> _ConversationCall:
    """Build a conversation call from the verified employee and login ID.

    Every business transaction before and after a model wait rechecks current login eligibility.
    """
    state = native_state(request)
    alias, oauth = state.alias, state.oauth_identity
    scope = WorkspaceScope(access.owned.workspace_id)
    authorization = request.headers.get("Authorization")

    async def refresh_token() -> None:
        if oauth is not None:
            assert config.verifier is not None and authorization is not None
            if await config.verifier.verify(authorization) != oauth:
                raise Problem(401, "OAUTH_TOKEN_INVALID", "Employee authorization changed")

    async def refresh_oauth() -> None:
        """Refresh the external identity conclusion before admission, tool calls, and settlement.

        Revocation state is checked in an independent database transaction.
        """
        assert oauth is not None
        await refresh_token()
        await run_orm_transaction(
            alias, lambda: resolve_native_oauth(alias, oauth, session.business_id)
        )

    def current_employee(database_alias: str) -> EmployeeRow:
        """Use the current read-write transaction to recheck the local session and original OAuth grant.

        Model operations therefore stay bound to the original employee.
        """
        if oauth is not None:
            return resolve_native_oauth(database_alias, oauth, session.business_id)[0]
        employee = (
            EmployeeRow.objects.using(database_alias)
            .filter(business_id=session.user_id, disabled=False)
            .first()
        )
        if (
            employee is None
            or not SessionRow.objects.using(database_alias)
            .filter(business_id=session.business_id, user_id=session.user_id, expires_at__gt=now())
            .exists()
        ):
            raise Problem(401, "AUTHENTICATION_REQUIRED", "Please sign in")
        return employee

    def verify_delivery() -> None:
        """Recheck current login, workspace policy, and the original private session in one transaction.

        Only then can delivery of already-produced streamed events continue.
        """
        current_employee(alias)
        workspace = (
            member_workspaces(alias, session.user_id).filter(business_id=scope.workspace_id).first()
        )
        if workspace is None:
            raise Problem(403, "WORKSPACE_FORBIDDEN", "Workspace permission required")
        Authorization.require(workspace_actor(session.user_id, workspace), scope, access.permission)
        if access.evidence_view:
            Authorization.require(
                workspace_actor(session.user_id, workspace), scope, Permission.VIEW
            )
        conversation = (
            AgentSessionRow.objects.using(alias)
            .filter(
                business_id=access.owned.business_id,
                workspace_id=scope.workspace_id,
                user_id=session.user_id,
            )
            .first()
        )
        if conversation is None:
            raise Problem(404, "AGENT_SESSION_NOT_FOUND", "Conversation session not found")
        if conversation.archived:
            raise Problem(409, "AGENT_SESSION_ARCHIVED", "Conversation session is archived")

    async def authorize_delivery() -> None:
        """External token refresh does not hold a database connection.

        Current employee session, workspace permission, and private session are rechecked before
        actual delivery.
        """
        await refresh_token()
        await run_orm_transaction(alias, verify_delivery)

    service = ConversationalAgent(
        config.database,
        config.settings,
        refresh_oauth if oauth is not None else None,
        native_identity=current_employee,
        web_confirmation=oauth is None,
    )
    return _ConversationCall(
        service, scope, access.owned.business_id, session.user_id, authorize_delivery
    )


def _frame(event: str, data: dict[str, Any]) -> bytes:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n".encode()


def _response(
    frames: AsyncGenerator[bytes, None], release: Callable[[], None]
) -> NativeStreamResponse:
    response = NativeStreamResponse(frames, release)
    response["Content-Type"] = "text/event-stream"
    return response


def _error_stream(problem: Problem) -> NativeStreamResponse:
    async def frames() -> AsyncGenerator[bytes, None]:
        yield _frame("error", {"code": problem.code})

    response = _response(frames(), lambda: None)
    response.outcome = problem.status
    return response


@dataclass(frozen=True)
class _ConversationCall:
    service: ConversationalAgent
    scope: WorkspaceScope
    session_id: str
    employee_id: str
    authorize_delivery: Callable[[], Awaitable[None]]

    async def response(self, result: Awaitable[dict[str, Any]]) -> JsonResponse:
        """Execute the conversation call with the verified employee identity and current request ID.

        Settled business data is wrapped into a public response.
        """
        trace = current_trace()
        assert trace is not None
        with audit_request():
            bind_authenticated_actor("USER", self.employee_id)
            payload = await result
        return JsonResponse({"data": payload, "requestId": trace.request_id})


def _stream(
    call: _ConversationCall,
    body: dict[str, Any],
    trace: TraceContext,
    active_tasks: set[asyncio.Task[Any]],
    *,
    oauth: bool,
) -> NativeStreamResponse:
    pending: asyncio.Queue[tuple[str, dict[str, Any]]] = asyncio.Queue(maxsize=1)
    closed = asyncio.Event()

    async def queue(event: str, data: dict[str, Any]) -> None:
        if closed.is_set():
            return
        put = asyncio.create_task(pending.put((event, data)))
        stop = asyncio.create_task(closed.wait())
        try:
            settled, _ = await asyncio.wait(
                (put, stop), timeout=10, return_when=asyncio.FIRST_COMPLETED
            )
            if not settled:
                closed.set()
        finally:
            for task in (put, stop):
                if not task.done():
                    task.cancel()
            await asyncio.gather(put, stop, return_exceptions=True)

    async def produce() -> None:
        with use_trace(trace), audit_request():
            bind_authenticated_actor("USER", call.employee_id)
            try:
                result = await call.service.submit_stream(call.scope, call.session_id, body, queue)
            except Problem as problem:
                response.outcome = problem.status
                await queue("error", {"code": problem.code})
            # The SSE boundary translates unexpected producer faults into a redacted terminal frame.
            except Exception as error:  # pylint: disable=broad-exception-caught
                log("_undef", "agent.stream_failed", error_type=type(error).__name__)
                response.outcome = 500
                await queue("error", {"code": "INTERNAL_ERROR"})
            else:
                await queue("done", result)

    async def authorize_delivery() -> None:
        with use_trace(trace):
            await call.authorize_delivery()

    async def frames() -> AsyncGenerator[bytes, None]:
        # On disconnect, close the message delivery queue; business already started still settles
        # model usage and persists turn results under the original attempt fence.
        worker = asyncio.create_task(produce())
        active_tasks.add(worker)
        worker.add_done_callback(active_tasks.discard)
        try:
            while not closed.is_set():
                try:
                    async with asyncio.timeout(5 if oauth else None):
                        event, data = await pending.get()
                except TimeoutError:
                    await authorize_delivery()
                    continue
                if event != "error":
                    await authorize_delivery()
                yield _frame(event, data)
                if event in {"done", "error"}:
                    return
        except Problem as denied:
            response.outcome = denied.status
        finally:
            closed.set()

    response = _response(frames(), closed.set)
    return response


class _AgentWrite(NativeAPIView):
    configuration: Settings | None = None
    database: Database | None = None
    verifier: OAuthVerifier | None = None

    def perform_authentication(self, request: Request) -> None:
        """Defer actual employee authentication until after body validation.

        The live entry point can then deliver identity or permission error frames per the published
        stream contract.
        """
        return

    def bind(
        self,
        request: Request,
        workspace_id: str,
        session_id: str,
        permission: Permission,
        *,
        evidence_view: bool = False,
    ) -> _ConversationCall:
        """Recheck the employee, workspace permission, and private active session.

        The current login and session ID are handed to the conversation service for in-transaction
        revalidation.
        """
        native_employee(request)
        session = cast(SessionRow, request.auth)
        owned = owned_agent_session(
            request,
            workspace_id,
            session_id,
            SessionAccess(write=True, permission=permission, active=True),
        )
        assert self.database is not None and self.configuration is not None
        return _conversation(
            request,
            session,
            _ConversationSettings(self.database, self.configuration, self.verifier),
            _DeliveryAccess(owned, permission, evidence_view),
        )


class AgentTurnSubmission(_AgentWrite):
    """Normal and live turns share body validation and private session authorization.

    Model or confirmation processing runs after the native access transaction commits.
    """

    body_limit = AGENT_TURN_BODY_LIMIT
    active_tasks: set[asyncio.Task[Any]] | None = None
    streaming = False

    def post(self, request: Request, workspace_id: str, session_id: str) -> Response:
        """Choose the required permission based on whether the body is a deterministic confirmation.

        After validating the private session, schedule domain settlement for a normal reply or live
        stream.
        """
        data = self.body(request, "AgentTurnSubmit", _TurnInput)
        state = native_state(request)
        permission = Permission.VIEW if confirmation_actions(data["text"]) else Permission.EDIT
        evidence_view = (
            self.streaming
            and permission == Permission.EDIT
            and requires_evidence_view(data, route_domains(data))
        )
        try:
            call = self.bind(
                request, workspace_id, session_id, permission, evidence_view=evidence_view
            )
        except Problem as problem:
            if not self.streaming:
                raise
            state.activity = None
            rejected = _error_stream(problem)

            async def reject() -> NativeStreamResponse:
                return rejected

            state.after_commit = reject
            return Response()

        async def execute() -> JsonResponse | NativeStreamResponse:
            if self.streaming:
                trace = current_trace()
                assert trace is not None and self.active_tasks is not None
                return _stream(
                    call,
                    data,
                    trace,
                    self.active_tasks,
                    oauth=state.oauth_identity is not None,
                )
            return await call.response(call.service.submit(call.scope, call.session_id, data))

        state.after_commit = execute
        return Response()


class AgentTurnStream(AgentTurnSubmission):
    """Use the same session access rules as normal sending.

    The live channel separately controls delivery and post-disconnect settlement, rechecking the
    original grant while waiting.
    """

    streaming = True
    lock_installation_on_write = False


class AgentTurnConfirmation(_AgentWrite):
    """Explicit confirmation hands the authorized session and historical turn ID to the service.

    The domain transaction applies the original proposal and writes the receipt.
    """

    def post(self, request: Request, workspace_id: str, session_id: str, turn_id: str) -> Response:
        """Check that the request is empty and bind the current employee's private active session.

        After the native transaction commits, resume the given turn and complete confirmation.
        """
        self.require_no_body(request)
        call = self.bind(request, workspace_id, session_id, Permission.VIEW)

        async def execute() -> JsonResponse:
            return await call.response(call.service.confirm(call.scope, call.session_id, turn_id))

        native_state(request).after_commit = execute
        return Response()


def agent_turn_views(
    settings: Settings,
    database: Database,
    verifier: OAuthVerifier | None,
    active_tasks: set[asyncio.Task[Any]],
) -> dict[tuple[str, str], Callable[..., Response]]:
    """Assemble normal send, live send, and explicit confirmation into production paths.

    Each entry point receives the database, login verifier, and process context.
    """
    return {
        ("agent-confirm", "POST"): AgentTurnConfirmation.as_view(
            configuration=settings, database=database, verifier=verifier
        ),
        ("agent-turns", "POST"): AgentTurnSubmission.as_view(
            configuration=settings, database=database, verifier=verifier
        ),
        ("agent-turn-stream", "POST"): AgentTurnStream.as_view(
            configuration=settings, database=database, verifier=verifier, active_tasks=active_tasks
        ),
    }

"""原生对话写入口保留同一业务事务和可断开的实时投递。"""

import asyncio
import json
from collections.abc import AsyncGenerator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any, cast

from django.http import JsonResponse
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .agent_session_drf import owned_agent_session
from .audit_context import audit_request, bind_authenticated_actor
from .auth.authorization import Permission, WorkspaceScope
from .auth.oauth import OAuthVerifier, resolve_employee
from .control_orm import SessionRow
from .db import Database, User, UserSession
from .log import log
from .logging_context import TraceContext, current_trace, use_trace
from .native_control import NativeAPIView, native_employee, native_state
from .service import Problem, now
from .services.agent_attachments import AGENT_TURN_BODY_LIMIT
from .services.conversational_agent import ConversationalAgent, confirmation_actions
from .settings import Settings
from .stream_transport import NativeStreamResponse


class _TurnInput(serializers.Serializer[Any]):
    requestId = serializers.CharField(trim_whitespace=False)
    expectedProposalId = serializers.CharField(trim_whitespace=False, required=False)
    text = serializers.CharField(allow_blank=True, trim_whitespace=False)
    attachments = serializers.ListField(required=False)
    delegationMode = serializers.CharField(trim_whitespace=False, required=False)


def _conversation(
    request: Request,
    session: SessionRow,
    db: Database,
    settings: Settings,
    verifier: OAuthVerifier | None,
) -> ConversationalAgent:
    """跨模型等待只保留已验证的身份和会话标识，每笔业务事务重新读取该登录。"""
    employee_id, session_id = session.user_id, session.business_id
    oauth = native_state(request).oauth_identity
    authorization = request.headers.get("Authorization")

    async def identity(transaction: AsyncSession) -> tuple[User, UserSession]:
        if oauth is not None:
            return await resolve_employee(transaction, oauth, session_id)
        saved = (
            (
                await transaction.execute(
                    select(User, UserSession)
                    .join(UserSession, UserSession.user_id == User.id)
                    .where(
                        User.id == employee_id,
                        User.disabled.is_(False),
                        UserSession.id == session_id,
                        UserSession.expires_at > now(),
                    )
                )
            )
            .tuples()
            .first()
        )
        if saved is None:
            raise Problem(401, "AUTHENTICATION_REQUIRED", "Please sign in")
        return saved[0], saved[1]

    async def refresh_oauth() -> None:
        if oauth is not None:
            assert verifier is not None and authorization is not None
            if await verifier.verify(authorization) != oauth:
                raise Problem(401, "OAUTH_TOKEN_INVALID", "Employee authorization changed")
            async with db.sessions() as transaction:
                await resolve_employee(transaction, oauth, session_id)

    return ConversationalAgent(db, settings, identity, refresh_oauth if oauth is not None else None)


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

    async def response(self, result: Awaitable[dict[str, Any]]) -> JsonResponse:
        trace = current_trace()
        assert trace is not None
        with audit_request():
            bind_authenticated_actor("USER", self.employee_id)
            payload = await result
        return JsonResponse({"data": payload, "requestId": trace.request_id})


def _stream(
    call: _ConversationCall,
    body: dict[str, Any],
    permission: Permission,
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
            except Exception as error:
                log("_undef", "agent.stream_failed", error_type=type(error).__name__)
                response.outcome = 500
                await queue("error", {"code": "INTERNAL_ERROR"})
            else:
                await queue("done", result)

    async def authorize_delivery() -> None:
        with use_trace(trace):
            async with call.service.transaction(call.scope, permission) as (db_session, employee):
                await call.service.require_owned_session(
                    db_session, call.scope, employee, call.session_id, active=True
                )

    async def frames() -> AsyncGenerator[bytes, None]:
        # 仅投递依赖连接，已开始的业务在断开后继续使用同一尝试围栏结算。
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
        """在正文校验后触发 DRF 的员工认证，SSE 保留已开始业务的错误帧契约。"""
        return

    def bind(
        self, request: Request, workspace_id: str, session_id: str, permission: Permission
    ) -> _ConversationCall:
        employee = native_employee(request)
        session = cast(SessionRow, request.auth)
        owned = owned_agent_session(
            request, workspace_id, session_id, write=True, permission=permission, active=True
        )
        assert self.database is not None and self.configuration is not None
        service = _conversation(request, session, self.database, self.configuration, self.verifier)
        return _ConversationCall(
            service, WorkspaceScope(owned.workspace_id), owned.business_id, employee.business_id
        )


class AgentTurnSubmission(_AgentWrite):
    body_limit = AGENT_TURN_BODY_LIMIT
    active_tasks: set[asyncio.Task[Any]] | None = None
    streaming = False

    def post(self, request: Request, workspace_id: str, session_id: str) -> Response:
        data = self.body(request, "AgentTurnSubmit", _TurnInput)
        state = native_state(request)
        permission = Permission.VIEW if confirmation_actions(data["text"]) else Permission.EDIT
        try:
            call = self.bind(request, workspace_id, session_id, permission)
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
                    permission,
                    trace,
                    self.active_tasks,
                    oauth=state.oauth_identity is not None,
                )
            return await call.response(call.service.submit(call.scope, call.session_id, data))

        state.after_commit = execute
        return Response()


class AgentTurnStream(AgentTurnSubmission):
    streaming = True
    lock_installation_on_write = False


class AgentTurnConfirmation(_AgentWrite):
    def post(self, request: Request, workspace_id: str, session_id: str, turn_id: str) -> Response:
        if request._request.body:
            raise Problem(400, "INVALID_REQUEST", "Turn confirmation does not take a request body")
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

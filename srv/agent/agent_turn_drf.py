"""原生对话发送、实时流和显式确认校验当前员工及会话，领域服务统一承担预算、确认与应答结算。"""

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
from srv.agent.agent_session_drf import owned_agent_session
from srv.agent.models import AgentSessionRow
from srv.agent.services.agent_attachments import AGENT_TURN_BODY_LIMIT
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
    text = serializers.CharField(allow_blank=True, trim_whitespace=False)
    attachments = serializers.ListField(required=False)
    delegationMode = serializers.CharField(trim_whitespace=False, required=False)


def _conversation(
    request: Request,
    session: SessionRow,
    db: Database,
    settings: Settings,
    verifier: OAuthVerifier | None,
    owned: AgentSessionRow,
    permission: Permission,
) -> _ConversationCall:
    """以已验证的员工和登录编号建立对话调用，模型等待前后每次业务事务重新核对当前登录资格。"""
    employee_id, session_id = session.user_id, session.business_id
    state = native_state(request)
    alias, oauth = state.alias, state.oauth_identity
    scope = WorkspaceScope(owned.workspace_id)
    authorization = request.headers.get("Authorization")

    async def refresh_token() -> None:
        if oauth is not None:
            assert verifier is not None and authorization is not None
            if await verifier.verify(authorization) != oauth:
                raise Problem(401, "OAUTH_TOKEN_INVALID", "Employee authorization changed")

    async def refresh_oauth() -> None:
        """在接纳、工具调用和结算之前更新外部身份结论，并在独立数据库事务检查授权撤销状态。"""
        assert oauth is not None
        await refresh_token()
        await run_orm_transaction(alias, lambda: resolve_native_oauth(alias, oauth, session_id))

    def current_employee(database_alias: str) -> EmployeeRow:
        """使用当前读写事务重复核对本地员工会话及原 OAuth 授权，确保模型操作始终绑定原员工。"""
        if oauth is not None:
            return resolve_native_oauth(database_alias, oauth, session_id)[0]
        employee = (
            EmployeeRow.objects.using(database_alias)
            .filter(business_id=employee_id, disabled=False)
            .first()
        )
        if (
            employee is None
            or not SessionRow.objects.using(database_alias)
            .filter(business_id=session_id, user_id=employee_id, expires_at__gt=now())
            .exists()
        ):
            raise Problem(401, "AUTHENTICATION_REQUIRED", "Please sign in")
        return employee

    def verify_delivery() -> None:
        """在同一数据库事务复核当前登录、工作区策略和原私有会话，才能继续投递已经产生的流式事件。"""
        current_employee(alias)
        workspace = (
            member_workspaces(alias, employee_id).filter(business_id=scope.workspace_id).first()
        )
        if workspace is None:
            raise Problem(403, "WORKSPACE_FORBIDDEN", "Workspace permission required")
        Authorization.require(workspace_actor(employee_id, workspace), scope, permission)
        conversation = (
            AgentSessionRow.objects.using(alias)
            .filter(
                business_id=owned.business_id, workspace_id=scope.workspace_id, user_id=employee_id
            )
            .first()
        )
        if conversation is None:
            raise Problem(404, "AGENT_SESSION_NOT_FOUND", "Conversation session not found")
        if conversation.archived:
            raise Problem(409, "AGENT_SESSION_ARCHIVED", "Conversation session is archived")

    async def authorize_delivery() -> None:
        """外部令牌更新不占用数据库连接，实际发送前再复核当前员工会话、工作区权限和私有会话。"""
        await refresh_token()
        await run_orm_transaction(alias, verify_delivery)

    service = ConversationalAgent(
        db,
        settings,
        refresh_oauth if oauth is not None else None,
        native_identity=current_employee,
    )
    return _ConversationCall(service, scope, owned.business_id, employee_id, authorize_delivery)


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
        """采用已核验员工身份和当前请求编号执行对话调用，把结算后的业务数据包装成公开响应。"""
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
            except Exception as error:
                log("_undef", "agent.stream_failed", error_type=type(error).__name__)
                response.outcome = 500
                await queue("error", {"code": "INTERNAL_ERROR"})
            else:
                await queue("done", result)

    async def authorize_delivery() -> None:
        with use_trace(trace):
            await call.authorize_delivery()

    async def frames() -> AsyncGenerator[bytes, None]:
        # 断开时关闭消息投递队列，已开始的业务仍沿用原尝试围栏结算模型用量和持久轮次结果。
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
        """将实际员工认证延到正文校验后，实时入口由此可按已发布的流契约交付身份或权限错误帧。"""
        return

    def bind(
        self, request: Request, workspace_id: str, session_id: str, permission: Permission
    ) -> _ConversationCall:
        """复核员工、工作区权限与私有活动会话，将当前登录和会话编号交给对话服务以便事务内重复验证。"""
        native_employee(request)
        session = cast(SessionRow, request.auth)
        owned = owned_agent_session(
            request, workspace_id, session_id, write=True, permission=permission, active=True
        )
        assert self.database is not None and self.configuration is not None
        return _conversation(
            request, session, self.database, self.configuration, self.verifier, owned, permission
        )


class AgentTurnSubmission(_AgentWrite):
    """普通和实时轮次共用正文校验及私有会话授权，模型或确认处理在原生接入事务提交后执行。"""

    body_limit = AGENT_TURN_BODY_LIMIT
    active_tasks: set[asyncio.Task[Any]] | None = None
    streaming = False

    def post(self, request: Request, workspace_id: str, session_id: str) -> Response:
        """按正文是否为确定性确认选择当前所需权限，校验私有会话后调度普通应答或实时流的领域结算。"""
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
                    trace,
                    self.active_tasks,
                    oauth=state.oauth_identity is not None,
                )
            return await call.response(call.service.submit(call.scope, call.session_id, data))

        state.after_commit = execute
        return Response()


class AgentTurnStream(AgentTurnSubmission):
    """使用普通发送的同一会话接入规则，实时通道单独控制投递及断开后的结算，等待时复查原授权。"""

    streaming = True
    lock_installation_on_write = False


class AgentTurnConfirmation(_AgentWrite):
    """显式确认使用已授权会话和历史轮次编号交给对话服务，领域事务负责应用原提议和写入回执。"""

    def post(self, request: Request, workspace_id: str, session_id: str, turn_id: str) -> Response:
        """检查请求为空并绑定当前员工的私有活动会话，原生事务提交后恢复指定轮次并完成确认。"""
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
    """将普通发送、实时发送和显式确认装配到生产路径，向各入口传递数据库、登录验证器和进程上下文。"""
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

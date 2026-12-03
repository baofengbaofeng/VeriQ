"""在现有 MySQL 表和安装事务护栏中查询、投递与更新个人收件箱，统一按当前会话和工作区授权投影通知。"""

import asyncio
import json
from collections.abc import AsyncGenerator, Callable, Sequence
from datetime import datetime
from typing import Any, cast

from asgiref.sync import sync_to_async
from django.db import connections, transaction
from django.db.models import (
    F,
    OuterRef,
    Q,
    QuerySet,
    Subquery,
)
from django.db.models.functions import Lower
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.oauth import OAuthVerifier
from srv.accounts.models import SessionRow
from srv.agent.models import AgentTurnRow
from srv.agent.native_receipts import record_workspace_form_receipt
from srv.core.clock import stamp
from srv.core.logging_context import current_trace, use_trace
from srv.core.problem import Problem
from srv.notifications.models import InboxRow, NotificationRow
from srv.notifications.notification_protocol import issue_read_through, read_through_position
from srv.notifications.notification_watcher import NotificationWatcher
from srv.notifications.services.inbox_orm import deliver_due, visible_events
from srv.persistence.django_orm import database_utc
from srv.transport.native_control import (
    DjangoQueryArguments,
    EmployeeAuthentication,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, boolean_filter
from srv.transport.serializers import RequestSerializer
from srv.transport.stream_transport import NativeStreamResponse
from srv.workspaces.models import InvitationRow, MemberRow
from srv.workspaces.services.invitation_orm import accept_invitation_membership


def _invitations(
    rows: Sequence[NotificationRow], alias: str
) -> dict[tuple[str, str], InvitationRow]:
    subjects = {row.event.subject_id for row in rows if row.event.kind == "WORKSPACE_INVITED"}
    return {
        (row.workspace_id, row.business_id): row
        for row in InvitationRow.objects.using(alias)
        .filter(business_id__in=subjects)
        .defer("token_hash")
    }


def _items(
    rows: Sequence[NotificationRow], current: datetime, request: Request
) -> list[dict[str, Any]]:
    alias = native_state(request).alias
    user_id = native_employee(request).business_id
    invitations = _invitations(rows, alias)
    memberships = set(
        MemberRow.objects.using(alias)
        .filter(user_id=user_id, workspace_id__in={space for space, _ in invitations})
        .values_list("workspace_id", flat=True)
    )
    turns = {
        (turn.session.workspace_id, turn.business_id): turn.session
        for turn in AgentTurnRow.objects.using(alias)
        .filter(
            business_id__in={
                row.event.subject_id for row in rows if row.event.kind == "AGENT_REPLY"
            },
            session__user_id=user_id,
        )
        .select_related("session")
    }
    result: list[dict[str, Any]] = []
    for row in rows:
        event = row.event
        workspace = event.workspace
        item = {
            "id": row.business_id,
            "kind": event.kind,
            "workspaceId": workspace.business_id,
            "workspaceName": workspace.name,
            "occurredAt": stamp(event.occurred_at),
            "readAt": stamp(row.read_at) if row.has_read_at else None,
        }
        key = (workspace.business_id, event.subject_id)
        if event.kind == "WORKSPACE_INVITED":
            invitation = invitations[key]
            if invitation.revoked:
                status = "REVOKED"
            elif invitation.consumed:
                status = "ACCEPTED"
            elif invitation.expires_at <= current:
                status = "EXPIRED"
            else:
                status = (
                    "UNAVAILABLE"
                    if workspace.archived or workspace.business_id in memberships
                    else "PENDING"
                )
            item.update(
                invitationId=invitation.business_id,
                actorName=event.payload["actorName"],
                invitationRole=invitation.role,
                invitationStatus=status,
            )
        elif event.kind == "AGENT_REPLY":
            conversation = turns[key]
            item.update(
                sessionId=conversation.business_id,
                turnId=event.subject_id,
                sessionTitle=conversation.title,
                preview=event.payload["preview"],
            )
        else:
            item.update(
                runId=event.subject_id,
                planName=event.payload["planName"],
                outcome=event.payload["outcome"],
            )
        result.append(item)
    return result


def _visible_notices(request: Request, *, delivered: bool = True) -> QuerySet[NotificationRow]:
    alias = native_state(request).alias
    employee = native_employee(request)
    events = visible_events(alias, employee.business_id, employee.email)
    notices = NotificationRow.objects.using(alias).filter(
        user_id=employee.business_id,
        event_id__in=Subquery(events.values("business_id")),
    )
    return notices.filter(has_sequence=True) if delivered else notices


def _notification(request: Request, notification_id: str) -> NotificationRow:
    row = (
        _visible_notices(request)
        .select_related("event__workspace")
        .filter(business_id=notification_id.lower())
        .first()
    )
    if row is None:
        raise Problem(404, "NOTIFICATION_NOT_FOUND", "Notification not found")
    return row


def _invalidate(request: Request) -> None:
    state = native_state(request)
    InboxRow.objects.using(state.alias).filter(user_id=native_employee(request).business_id).update(
        revision=F("revision") + 1,
        updated_by=state.actor,
    )


def _mark(row: NotificationRow, request: Request, current: datetime) -> None:
    if not row.has_read_at:
        row.read_at = current
        row.has_read_at = True
        row.updated_by = native_state(request).actor
        row.save(update_fields=["read_at", "has_read_at", "updated_by"])
        _invalidate(request)


class _Empty(RequestSerializer[Any]):
    """请求必须仍通过公开 Empty 正文验证。"""


class _ReadAll(RequestSerializer[Any]):
    through = serializers.CharField(trim_whitespace=False)


class _AgentSeen(RequestSerializer[Any]):
    workspaceId = serializers.CharField(trim_whitespace=False)
    sessionId = serializers.CharField(trim_whitespace=False)
    turnId = serializers.CharField(trim_whitespace=False)


class _InboxView(NativeAPIView):
    body_limit = 8192
    lock_installation_on_read = True
    signing_key = ""


class InboxCollection(_InboxView):
    """提供当前员工可见的通知页、未读总数和签名水位，来自同一安装事务视图，避免批量已读跨越后到事件。"""

    def get(self, request: Request) -> Response:
        """处理到期通知后按当前员工及水位限定查询，在数据库中搜索和分页，同时保留全体可见未读通知的数量。"""
        args = DjangoQueryArguments(request.query_params)
        unread = boolean_filter(args, "unread") is True
        page = Page.read(args)
        state = native_state(request)
        state.activity = None
        current = database_utc(state.alias)
        deliver_due(state.alias, current, state.actor)
        employee = native_employee(request).business_id
        position = (
            InboxRow.objects.using(state.alias)
            .filter(user_id=employee)
            .values_list("sequence", flat=True)
            .first()
            or 0
        )
        scoped = _visible_notices(request).filter(sequence__lte=position)
        unread_notices = scoped.filter(has_read_at=False)
        query = unread_notices if unread else scoped
        if page.q:
            title = (
                AgentTurnRow.objects.using(state.alias)
                .filter(
                    business_id=OuterRef("event__subject_id"),
                    session__user_id=employee,
                    session__workspace_id=OuterRef("event__workspace_id"),
                )
                .values("session__title")[:1]
            )
            term = page.q.lower()
            query = query.alias(
                folded_name=Lower("event__workspace__name"),
                folded_kind=Lower("event__kind"),
                folded_title=Lower(Subquery(title)),
            ).filter(
                Q(folded_name__contains=term)
                | Q(folded_kind__contains=term)
                | (Q(event__kind="AGENT_REPLY") & Q(folded_title__contains=term))
            )
        total = query.count()
        offset = (page.page - 1) * page.size
        rows = (
            list(
                query.select_related("event__workspace").order_by("-sequence", "business_id")[
                    offset : offset + page.size
                ]
            )
            if offset < total
            else []
        )
        return Response(
            {
                **page.result(_items(rows, current, request), total),
                "unreadCount": unread_notices.count(),
                "readThrough": issue_read_through(self.signing_key, employee, position),
            }
        )


class InboxDetail(_InboxView):
    """详情按现行通知可见范围取单件投影，邀请状态以数据库当前时间及工作区状态计算，与列表呈现一致。"""

    def get(self, request: Request, notification_id: str) -> Response:
        """验证单件通知归属并返回同一投影结构，调用者无法用另一员工的标识读取内容或推断其邀请状态。"""
        notice = _notification(request, notification_id)
        return Response(_items([notice], database_utc(native_state(request).alias), request)[0])


class InboxRead(_InboxView):
    """为单件已授权通知登记已读，首次办理记录工作区回执，重复提交仍返回按当前身份计算的同一详情形状。"""

    def post(self, request: Request, notification_id: str) -> Response:
        """仅接受空请求并复核通知范围，用数据库当前时间设置已读和变更版本，再返回更新后的单件摘要。"""
        self.body(request, "Empty", _Empty)
        notice = _notification(request, notification_id)
        if not notice.has_read_at:
            record_workspace_form_receipt(
                request,
                notice.event.workspace_id,
                "notification.read",
                notice.business_id,
                capability="NOTIFICATION_INBOX",
            )
        current = database_utc(native_state(request).alias)
        _mark(notice, request, current)
        return Response(_items([notice], current, request)[0])


class InboxReadAll(_InboxView):
    """只更新当前员工仍然可见且位于签名水位以内的未读通知，之后到达或已经撤权的通知会留待独立处理。"""

    def post(self, request: Request) -> Response:
        """解读员工提交的签名页水位，批量更新匹配的通知并在实际发生变更时推进版本，返回本次更新数量。"""
        body = self.body(request, "NotificationReadAllRequest", _ReadAll)
        position = read_through_position(
            self.signing_key, native_employee(request).business_id, body["through"]
        )
        state = native_state(request)
        updated = (
            _visible_notices(request)
            .filter(sequence__lte=position, has_read_at=False)
            .update(
                read_at=database_utc(state.alias),
                has_read_at=True,
                updated_by=state.actor,
            )
        )
        if updated:
            _invalidate(request)
        return Response({"updated": updated})


class InboxAccept(_InboxView):
    """按收件人当前身份处理工作区邀请，无效或归档条件按原策略拒绝，成功时统一返回已加入的工作区标识。"""

    def post(self, request: Request, notification_id: str) -> Response:
        """复核通知对应的邀请是否可消费，已接受时要求成员仍为活动状态，首次接受写入成员和回执后标记已读。"""
        self.body(request, "Empty", _Empty)
        notice = _notification(request, notification_id)
        event = notice.event
        workspace = event.workspace
        invitation = _invitations([notice], native_state(request).alias).get(
            (event.workspace_id, event.subject_id)
        )
        if invitation is None:
            raise Problem(404, "NOTIFICATION_NOT_FOUND", "Invitation notification not found")
        state = native_state(request)
        user_id = native_employee(request).business_id
        current = database_utc(state.alias)
        invalid = Problem(400, "INVALID_INVITATION", "Invitation is invalid or expired")
        if invitation.consumed and not invitation.revoked and not workspace.archived:
            if (
                not MemberRow.objects.using(state.alias)
                .filter(workspace_id=event.workspace_id, user_id=user_id, status="ACTIVE")
                .exists()
            ):
                raise invalid
        else:
            if invitation.revoked or invitation.consumed or invitation.expires_at <= current:
                raise invalid
            if workspace.archived:
                raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")
            accept_invitation_membership(
                state.alias, state.actor, workspace.business_id, invitation, user_id
            )
            record_workspace_form_receipt(
                request,
                workspace.business_id,
                "notification.invitation_accepted",
                notice.business_id,
                capability="NOTIFICATION_INBOX",
            )
        _mark(notice, request, current)
        return Response({"workspaceId": workspace.business_id})


class InboxAgentSeen(_InboxView):
    """员工已经看到私有 Agent 回复时将其通知置为已读，延迟投递还未分配序号时提前抑制以免再提示同一轮次。"""

    def post(self, request: Request) -> Response:
        """按已授权工作区、会话和轮次定位回复通知，已有序号就标已读，尚未投递就抑制，返回是否匹配。"""
        body = self.body(request, "NotificationAgentSeenRequest", _AgentSeen)
        row = (
            _visible_notices(request, delivered=False)
            .filter(
                event__kind="AGENT_REPLY",
                event__workspace_id=body["workspaceId"].lower(),
                event__subject_id=body["turnId"].lower(),
                event__payload__sessionId=body["sessionId"].lower(),
            )
            .first()
        )
        if row is None:
            return Response({"acknowledged": False})
        state = native_state(request)
        current = database_utc(state.alias)
        if row.has_sequence:
            _mark(row, request, current)
        elif not row.has_suppressed_at:
            row.suppressed_at = current
            row.has_suppressed_at = True
            row.updated_by = state.actor
            row.save(update_fields=["suppressed_at", "has_suppressed_at", "updated_by"])
        return Response({"acknowledged": True})


class InboxStream(NativeAPIView):
    """在开始响应前确认首个数据库版本，随后追踪当前会话并输出有限事件。"""

    body_limit = 8192
    lock_installation_on_write = False
    watcher: NotificationWatcher | None = None
    verifier: OAuthVerifier | None = None

    def post(self, request: Request) -> Response:
        """事务提交后取得订阅初始版本再开始事件投递，持续核对会话和 OAuth 归属，流关闭时从共享观察器注销。"""
        self.body(request, "Empty", _Empty)
        state = native_state(request)
        state.activity = None
        session = cast(SessionRow, request.auth)
        watcher = self.watcher
        assert watcher is not None

        async def start() -> NativeStreamResponse:
            trace = current_trace()
            assert trace is not None
            subscriber = watcher.subscribe(session.user_id, session.business_id)
            try:
                try:
                    first = await asyncio.wait_for(subscriber.pending.get(), timeout=10)
                except TimeoutError:
                    raise Problem(
                        503, "NOTIFICATION_UNAVAILABLE", "Inbox stream is unavailable"
                    ) from None
                if first is None:
                    raise Problem(401, "AUTHENTICATION_REQUIRED", "Please sign in")
            except BaseException:
                watcher.unsubscribe(subscriber)
                raise

            async def recheck() -> None:
                if state.oauth_identity is None:
                    return
                verifier = self.verifier
                assert verifier is not None
                with use_trace(trace):
                    identity = await verifier.verify(request.headers["Authorization"])
                    if identity != state.oauth_identity:
                        raise Problem(401, "OAUTH_TOKEN_INVALID", "Employee authorization changed")
                    await sync_to_async(_recheck_stream_session)(request)

            async def frames() -> AsyncGenerator[bytes, None]:
                yield _frame("inbox", {"revision": first})
                try:
                    while True:
                        try:
                            revision = await asyncio.wait_for(
                                subscriber.pending.get(),
                                timeout=5 if state.oauth_identity else 15,
                            )
                        except TimeoutError:
                            await recheck()
                            yield b": keepalive\n\n"
                            continue
                        if revision is None:
                            stream.outcome = 401
                            yield _frame("authorization", {"code": "AUTHENTICATION_REQUIRED"})
                            return
                        await recheck()
                        yield _frame("inbox", {"revision": revision})
                except Problem as problem:
                    stream.outcome = problem.status

            stream = NativeStreamResponse(frames(), lambda: watcher.unsubscribe(subscriber))
            return stream

        state.after_commit = start
        return Response({})


def _frame(name: str, detail: dict[str, str]) -> bytes:
    return f"event: {name}\ndata: {json.dumps(detail, separators=(',', ':'))}\n\n".encode()


def _recheck_stream_session(request: Request) -> None:
    alias = native_state(request).alias
    try:
        with transaction.atomic(using=alias):
            EmployeeAuthentication().authenticate(request)
    finally:
        connections[alias].close()


def notification_views(
    signing_key: str,
    watcher: NotificationWatcher,
    verifier: OAuthVerifier | None,
) -> dict[tuple[str, str], Callable[..., Response]]:
    """提供个人收件箱读写和事件流的生产路由，水位签名与流观察器只注入实际需要它们的已注册视图。"""
    return {
        ("notification-list", "GET"): InboxCollection.as_view(signing_key=signing_key),
        ("notification-detail", "GET"): InboxDetail.as_view(),
        ("notification-read", "POST"): InboxRead.as_view(),
        ("notification-read-all", "POST"): InboxReadAll.as_view(signing_key=signing_key),
        ("notification-accept", "POST"): InboxAccept.as_view(),
        ("notification-agent-seen", "POST"): InboxAgentSeen.as_view(),
        ("notification-stream", "POST"): InboxStream.as_view(watcher=watcher, verifier=verifier),
    }

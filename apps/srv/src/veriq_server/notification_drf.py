"""在现有 MySQL 表和安装事务护栏中查询、投递与更新个人收件箱。"""

import asyncio
from collections.abc import AsyncGenerator, Callable, Sequence
from datetime import datetime
import json
from typing import Any, cast

from asgiref.sync import sync_to_async
from django.db import DatabaseError, connections, transaction
from django.db.models import (
    Exists,
    F,
    Func,
    IntegerField,
    OuterRef,
    Q,
    QuerySet,
    Subquery,
    TextField,
    Value,
)
from django.db.models.functions import Lower, Now
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .audit_context import audit_actor
from .auth.authorization import Permission
from .auth.oauth import OAuthVerifier
from .auth.role_policy import ROLES
from .control_orm import (
    AgentTurnRow,
    EmployeeRow,
    InboxRow,
    InstallationRow,
    InvitationRow,
    MemberRow,
    NotificationEventRow,
    NotificationRow,
    SessionRow,
)
from .notification_watcher import NotificationWatcher
from .logging_context import current_trace, use_trace
from .native_control import (
    DjangoQueryArguments,
    EmployeeAuthentication,
    NativeAPIView,
    native_employee,
    native_state,
)
from .notification_protocol import issue_read_through, read_through_position
from .pagination import Page, boolean_filter
from .service import Problem, stamp
from .stream_transport import NativeStreamResponse
from .workspace_drf import accept_invitation_membership, record_workspace_form_receipt

_LOCK_NOT_AVAILABLE = 3572


def _database_time(alias: str) -> datetime:
    with connections[alias].cursor() as cursor:
        cursor.execute("SELECT UTC_TIMESTAMP(6)")
        return cast(datetime, cursor.fetchone()[0])


def _visible_events(
    alias: str, user_id: str | OuterRef, email: str | None = None
) -> QuerySet[NotificationEventRow]:
    membership = MemberRow.objects.using(alias).filter(
        user_id=user_id,
        workspace_id=OuterRef("workspace_id"),
        status="ACTIVE",
    )
    owned_turn = AgentTurnRow.objects.using(alias).filter(
        business_id=OuterRef("subject_id"),
        status="COMPLETED",
        session__user_id=user_id,
        session__workspace_id=OuterRef("workspace_id"),
    )
    assignments = Func(
        F("workspace__role_policy"),
        Func(Value("$.roles."), F("member_role"), function="CONCAT", output_field=TextField()),
        function="JSON_EXTRACT",
        output_field=TextField(),
    )
    has_view = Func(
        assignments,
        Func(Value(str(Permission.VIEW)), function="JSON_QUOTE", output_field=TextField()),
        function="JSON_CONTAINS",
        output_field=IntegerField(),
    )
    has_role = Q(workspace__role_policy={}, member_role__in=ROLES) | Q(includes_view=1)
    visible = has_role & (
        Q(kind__in=("RUN_STARTED", "RUN_FINISHED")) | Q(kind="AGENT_REPLY", owns_turn=True)
    )
    if email is not None:
        invitation = InvitationRow.objects.using(alias).filter(
            business_id=OuterRef("subject_id"),
            workspace_id=OuterRef("workspace_id"),
            email=email,
        )
        visible |= Q(kind="WORKSPACE_INVITED") & Q(Exists(invitation))
    return (
        NotificationEventRow.objects.using(alias)
        .alias(
            member_role=Subquery(membership.values("role")[:1]),
            owns_turn=Exists(owned_turn),
            includes_view=has_view,
        )
        .filter(visible)
    )


def _deliver_due(alias: str, current: datetime, actor: str) -> None:
    notices = NotificationRow.objects.using(alias)
    pending = list(
        notices.filter(
            has_sequence=False, has_suppressed_at=False, deliver_at__lte=current
        ).order_by("deliver_at", "business_id")[:100]
    )
    if not pending:
        return
    employee = EmployeeRow.objects.using(alias).filter(
        business_id=OuterRef("user_id"), disabled=False
    )
    scope = _visible_events(alias, OuterRef(OuterRef("user_id"))).filter(kind="AGENT_REPLY")
    allowed = set(
        notices.filter(
            pk__in=[row.pk for row in pending], event_id__in=Subquery(scope.values("business_id"))
        )
        .filter(Exists(employee))
        .values_list("pk", flat=True)
    )
    notices.filter(pk__in=[row.pk for row in pending if row.pk not in allowed]).update(
        has_suppressed_at=True,
        suppressed_at=current,
        updated_by=actor,
    )
    recipients = {row.user_id for row in pending if row.pk in allowed}
    if not recipients:
        return
    inboxes = InboxRow.objects.using(alias)
    states = {state.user_id: state for state in inboxes.filter(user_id__in=recipients)}
    missing = recipients - states.keys()
    if missing:
        inboxes.bulk_create(
            [
                InboxRow(
                    user_id=identity, sequence=0, revision=0, created_by=actor, updated_by=actor
                )
                for identity in sorted(missing)
            ]
        )
        states.update((state.user_id, state) for state in inboxes.filter(user_id__in=missing))
    delivered = []
    for row in pending:
        if row.pk in allowed:
            state = states[row.user_id]
            state.sequence += 1
            state.revision += 1
            state.updated_by = actor
            row.sequence = state.sequence
            row.has_sequence = True
            row.updated_by = actor
            delivered.append(row)
    inboxes.bulk_update(list(states.values()), ["sequence", "revision", "updated_by"])
    notices.bulk_update(delivered, ["sequence", "has_sequence", "updated_by"])


def poll_native_notification_delivery(alias: str) -> None:
    try:
        pending = NotificationRow.objects.using(alias).filter(
            has_sequence=False,
            has_suppressed_at=False,
            deliver_at__lte=Now(),
        )
        if pending.exists():
            try:
                with transaction.atomic(using=alias):
                    InstallationRow.objects.using(alias).select_for_update(nowait=True).get(
                        singleton_key=1
                    )
                    _deliver_due(alias, _database_time(alias), audit_actor())
            except DatabaseError as error:
                if not error.args or error.args[0] != _LOCK_NOT_AVAILABLE:
                    raise
    finally:
        connections[alias].close()


def poll_native_notification_revisions(
    alias: str,
    session_ids: tuple[str, ...],
) -> tuple[dict[str, str], dict[str, str]]:
    try:
        with transaction.atomic(using=alias):
            candidates = EmployeeRow.objects.using(alias).filter(disabled=False)
            sessions = SessionRow.objects.using(alias).filter(
                business_id__in=session_ids,
                expires_at__gt=Now(),
                user_id__in=Subquery(candidates.values("business_id")),
            )
            active = dict(sessions.values_list("business_id", "user_id"))
            states = InboxRow.objects.using(alias).filter(user_id__in=set(active.values()))
            return active, {
                user_id: str(revision)
                for user_id, revision in states.values_list("user_id", "revision")
            }
    finally:
        connections[alias].close()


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
    events = _visible_events(alias, employee.business_id, employee.email)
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


class _Empty(serializers.Serializer[Any]):
    """请求必须仍通过公开 Empty 正文验证。"""


class _ReadAll(serializers.Serializer[Any]):
    through = serializers.CharField(trim_whitespace=False)


class _AgentSeen(serializers.Serializer[Any]):
    workspaceId = serializers.CharField(trim_whitespace=False)
    sessionId = serializers.CharField(trim_whitespace=False)
    turnId = serializers.CharField(trim_whitespace=False)


class _InboxView(NativeAPIView):
    body_limit = 8192
    lock_installation_on_read = True
    signing_key = ""


class InboxCollection(_InboxView):
    def get(self, request: Request) -> Response:
        args = DjangoQueryArguments(request.query_params)
        unread = boolean_filter(args, "unread") is True
        page = Page.read(args)
        state = native_state(request)
        state.activity = None
        current = _database_time(state.alias)
        _deliver_due(state.alias, current, state.actor)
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
    def get(self, request: Request, notification_id: str) -> Response:
        notice = _notification(request, notification_id)
        return Response(_items([notice], _database_time(native_state(request).alias), request)[0])


class InboxRead(_InboxView):
    def post(self, request: Request, notification_id: str) -> Response:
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
        current = _database_time(native_state(request).alias)
        _mark(notice, request, current)
        return Response(_items([notice], current, request)[0])


class InboxReadAll(_InboxView):
    def post(self, request: Request) -> Response:
        body = self.body(request, "NotificationReadAllRequest", _ReadAll)
        position = read_through_position(
            self.signing_key, native_employee(request).business_id, body["through"]
        )
        state = native_state(request)
        updated = (
            _visible_notices(request)
            .filter(sequence__lte=position, has_read_at=False)
            .update(
                read_at=_database_time(state.alias),
                has_read_at=True,
                updated_by=state.actor,
            )
        )
        if updated:
            _invalidate(request)
        return Response({"updated": updated})


class InboxAccept(_InboxView):
    def post(self, request: Request, notification_id: str) -> Response:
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
        current = _database_time(state.alias)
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
            accept_invitation_membership(request, workspace, invitation, user_id)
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
    def post(self, request: Request) -> Response:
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
        current = _database_time(state.alias)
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
    return {
        ("notification-list", "GET"): InboxCollection.as_view(signing_key=signing_key),
        ("notification-detail", "GET"): InboxDetail.as_view(),
        ("notification-read", "POST"): InboxRead.as_view(),
        ("notification-read-all", "POST"): InboxReadAll.as_view(signing_key=signing_key),
        ("notification-accept", "POST"): InboxAccept.as_view(),
        ("notification-agent-seen", "POST"): InboxAgentSeen.as_view(),
        ("notification-stream", "POST"): InboxStream.as_view(watcher=watcher, verifier=verifier),
    }

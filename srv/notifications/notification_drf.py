"""Query, deliver, and update the personal inbox within existing MySQL tables and installation transaction guards.

Uniformly projecting notifications by current session and workspace authorization.
"""

import asyncio
import json
from collections.abc import AsyncGenerator, Callable, Sequence
from dataclasses import replace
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
from srv.transport.pagination import Page, boolean_filter, enums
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


def _invitation_status(invitation: InvitationRow, current: datetime, unavailable: bool) -> str:
    """Preserve the priority of revocation, acceptance and expiry over current membership availability."""
    if invitation.revoked:
        return "REVOKED"
    if invitation.consumed:
        return "ACCEPTED"
    if invitation.expires_at <= current:
        return "EXPIRED"
    return "UNAVAILABLE" if unavailable else "PENDING"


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
            item.update(
                invitationId=invitation.business_id,
                actorName=event.payload["actorName"],
                invitationRole=invitation.role,
                invitationStatus=_invitation_status(
                    invitation, current, workspace.archived or workspace.business_id in memberships
                ),
            )
        elif event.kind == "AGENT_REPLY":
            item.update(
                sessionId=turns[key].business_id,
                turnId=event.subject_id,
                sessionTitle=turns[key].title,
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
    """The request must still pass public Empty body validation."""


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


def _search_notices(
    query: QuerySet[NotificationRow], employee: str, term: str
) -> QuerySet[NotificationRow]:
    """Search only the already authorized rows and the current employee's own Agent session titles."""
    title = (
        AgentTurnRow.objects.using(query.db)
        .filter(
            business_id=OuterRef("event__subject_id"),
            session__user_id=employee,
            session__workspace_id=OuterRef("event__workspace_id"),
        )
        .values("session__title")[:1]
    )
    return query.alias(
        folded_name=Lower("event__workspace__name"),
        folded_kind=Lower("event__kind"),
        folded_title=Lower(Subquery(title)),
    ).filter(
        Q(folded_name__contains=term)
        | Q(folded_kind__contains=term)
        | (Q(event__kind="AGENT_REPLY") & Q(folded_title__contains=term))
    )


def _inbox_position(alias: str, employee: str) -> tuple[int, int]:
    """Use the same sequence for the inbox cutoff and the signed read-through watermark."""
    return InboxRow.objects.using(alias).filter(user_id=employee).values_list(
        "sequence", "revision"
    ).first() or (0, 0)


def _notification_page(
    query: QuerySet[NotificationRow], page: Page
) -> tuple[list[NotificationRow], int]:
    """Load the filtered page while leaving the separate unread queryset unpaged."""
    total = query.count()
    offset = (page.page - 1) * page.size
    rows = (
        list(
            query.select_related("event__workspace").order_by(
                *page.ordering("-created_at", "-sequence", "-id")
            )[offset : offset + page.size]
        )
        if offset < total
        else []
    )
    return rows, total


class InboxCollection(_InboxView):
    """Provide the current employee's visible notification page, unread total.

    Signed watermark from the same installation transaction view, preventing bulk read-all from crossing later-arriving
    events.
    """

    def get(self, request: Request) -> Response:
        """After processing due notifications, limit the query by the current employee and watermark, search.

        Paginate in the database, and preserve the count of all visible unread notifications.
        """
        args = DjangoQueryArguments(request.query_params)
        unread = boolean_filter(args, "unread") is True
        kinds = enums(
            args,
            "kinds",
            {"WORKSPACE_INVITED", "AGENT_REPLY", "RUN_STARTED", "RUN_FINISHED"},
            multiple=True,
        )
        page = Page.read(args, "notifications")
        delivery = boolean_filter(args, "deliveryOrder")
        if delivery:
            if page.sort:
                raise Problem(400, "INVALID_SORT", "Delivery order cannot be combined with sort")
            page = replace(page, sort=("-sequence",))
        state = native_state(request)
        state.activity = None
        current = database_utc(state.alias)
        deliver_due(state.alias, current, state.actor)
        employee = native_employee(request).business_id
        position, revision = _inbox_position(state.alias, employee)
        scoped = _visible_notices(request).filter(sequence__lte=position)
        unread_notices = scoped.filter(has_read_at=False)
        query = unread_notices if unread else scoped
        if kinds:
            query = query.filter(event__kind__in=kinds)
        if page.q:
            query = _search_notices(query, employee, page.q.lower())
        rows, total = _notification_page(query, page)
        items = _items(rows, current, request)
        result = page.result(items, total)
        if delivery:
            result["deliveryRevision"] = str(revision)
            result["deliveryThrough"] = str(position)
            for item, row in zip(items, rows, strict=True):
                item["deliverySequence"] = str(row.sequence)
        result["unreadCount"] = unread_notices.count()
        result["readThrough"] = issue_read_through(self.signing_key, employee, position)
        return Response(result)


class InboxDetail(_InboxView):
    """Details take a single projection within the current notification visible scope.

    Invitation status is computed with the database's current time and workspace state, consistent with the list
    presentation.
    """

    def get(self, request: Request, notification_id: str) -> Response:
        """Verify the single notification's ownership and return the same projection structure.

        The caller cannot read content or infer invitation status using another employee's identifier.
        """
        notice = _notification(request, notification_id)
        return Response(_items([notice], database_utc(native_state(request).alias), request)[0])


class InboxRead(_InboxView):
    """Register read for a single authorized notification, record a workspace receipt on first handling.

    Repeated submissions still return the same detail shape computed by the current identity.
    """

    def post(self, request: Request, notification_id: str) -> Response:
        """Accept only an empty request and re-check the notification scope, set read.

        Change the revision with the database's current time, and return the updated single-item summary.
        """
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
    """Only update unread notifications still visible to the current employee and within the signed watermark.

    Notifications arriving later or already revoked are left for independent handling.
    """

    def post(self, request: Request) -> Response:
        """Decode the employee-submitted signed page watermark, batch-update matching notifications.

        Advance the revision only when an actual change occurs; return the number updated this time.
        """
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
    """Handle the workspace invitation by the recipient's current identity.

    Invalid or archived conditions are rejected by the original policy, and success uniformly returns the joined
    workspace ID.
    """

    def post(self, request: Request, notification_id: str) -> Response:
        """Re-check whether the invitation corresponding to the notification is consumable; if already accepted.

        Require the member to still be active; on first acceptance write the member and receipt, then mark read.
        """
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
    """When an employee has seen a private Agent reply, mark its notification read.

    When delayed delivery has not yet assigned a sequence, suppress it early to avoid prompting the same turn again.
    """

    def post(self, request: Request) -> Response:
        """Locate the reply notification by authorized workspace, session, and turn; mark read if a sequence exists.

        Suppress if not yet delivered, and return whether it matched.
        """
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
    """Confirm the first database version before starting the response, then track the current session.

    Output bounded events.
    """

    body_limit = 8192
    lock_installation_on_write = False
    watcher: NotificationWatcher | None = None
    verifier: OAuthVerifier | None = None

    def post(self, request: Request) -> Response:
        """After the transaction commits, obtain the subscription's initial version before starting event delivery.

        Continuously re-check session and OAuth ownership, and unregister from the shared watcher when the stream
        closes.
        """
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
    """Provide production routes for personal inbox reads/writes and the event stream; the watermark signing key.

    Stream watcher are injected only into registered views that actually need them.
    """
    return {
        ("notification-list", "GET"): InboxCollection.as_view(signing_key=signing_key),
        ("notification-detail", "GET"): InboxDetail.as_view(),
        ("notification-read", "POST"): InboxRead.as_view(),
        ("notification-read-all", "POST"): InboxReadAll.as_view(signing_key=signing_key),
        ("notification-accept", "POST"): InboxAccept.as_view(),
        ("notification-agent-seen", "POST"): InboxAgentSeen.as_view(),
        ("notification-stream", "POST"): InboxStream.as_view(watcher=watcher, verifier=verifier),
    }

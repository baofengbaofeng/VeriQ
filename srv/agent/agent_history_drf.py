"""Read turn history from private sessions and settle expired budgets under the installation lock.

Forms and history receipts are assembled by current workspace domain permissions.
"""

from collections.abc import Callable
from typing import Any

from django.db.models import BooleanField, CharField, F, Func, JSONField, Q, QuerySet, Value
from django.db.models.functions import Cast, Lower
from django.db.models.lookups import Contains
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.agent.services.domain_evidence import database_source_revisions
from srv.agent.services.agent_domains import DATABASE_RECEIPT
from srv.agent.agent_session_drf import owned_agent_session
from srv.accounts.auth.oauth import OAuthVerifier
from srv.config.settings import Settings
from srv.transport.attachment_download import AttachmentDownloadView
from srv.agent.models import AgentAttachmentRow, AgentHistoryTurnRow, AgentSessionRow
from srv.agent.services.agent_capabilities import workspace_form_payload, workspace_form_rule
from srv.agent.services.agent_reply_orm import turn_data
from srv.agent.services.agent_turn_queries_orm import expire_turn, form_receipts_by_turn
from srv.core.problem import Problem
from srv.transport.native_control import DjangoQueryArguments, NativeAPIView, native_state
from srv.transport.pagination import Page
from srv.workspaces.native_access import authorize_workspace


def _turns(alias: str, session: AgentSessionRow) -> QuerySet[AgentHistoryTurnRow]:
    return AgentHistoryTurnRow.objects.using(alias).filter(session_id=session.business_id)


def _form_allowed(request: Request, workspace_id: str, capability: str, *, opening: bool) -> bool:
    try:
        permission, write = workspace_form_rule(capability, opening=opening)
        authorize_workspace(request, workspace_id, permission, write=write)
    except Problem:
        return False
    return True


def _visible_turns(
    request: Request, session: AgentSessionRow, rows: list[AgentHistoryTurnRow]
) -> list[dict[str, Any]]:
    output = {row.business_id: turn_data(row) for row in rows}
    workspace_id = session.workspace_id
    receipt_capabilities = {}
    allowed: dict[str, tuple[bool, bool]] = {}
    for row in rows:
        if row.status != "COMPLETED" or not row.has_workspace_capability:
            continue
        capability = row.workspace_capability
        if capability not in allowed:
            allowed[capability] = (
                not session.archived
                and _form_allowed(request, workspace_id, capability, opening=True),
                _form_allowed(request, workspace_id, capability, opening=False),
            )
        can_open, can_read = allowed[capability]
        if can_open:
            output[row.business_id]["workspaceForm"] = workspace_form_payload(
                workspace_id, capability
            )
        if can_read:
            receipt_capabilities[row.business_id] = capability
    for identifier, items in form_receipts_by_turn(
        native_state(request).alias, receipt_capabilities
    ).items():
        output[identifier]["workspaceFormReceipts"] = items
    return list(output.values())


def _visible_evidence(request: Request, workspace_id: str) -> Q:
    visible = Q(receipt__isnull=True) | ~Q(receipt__has_key=DATABASE_RECEIPT)
    try:
        authorize_workspace(request, workspace_id, Permission.VIEW_DATABASE_EVIDENCE)
    except Problem as problem:
        if problem.status != 403:
            raise
    else:
        # The private receipt maps source IDs to revisions. Filter withdrawn evidence before search and paging.
        active = Value(
            database_source_revisions(native_state(request).alias, workspace_id),
            output_field=JSONField(),
        )
        current = Func(
            active,
            F(f"receipt__{DATABASE_RECEIPT}"),
            function="JSON_CONTAINS",
            output_field=BooleanField(),
        )
        visible |= Q(current)
    return visible


class AgentTurnHistory(NativeAPIView):
    """History queries and model settlement share the installation lock.

    After authorization, expired turns can be reclaimed in the same transaction and results trimmed
    by domain permissions.
    """

    lock_installation_on_read = True

    def get(
        self, request: Request, workspace_id: str, session_id: str, turn_id: str | None = None
    ) -> Response:
        """Verify private session ownership and seal expired turns.

        Read a single record, or search and page in the database, then project receipts by current
        permissions.
        """
        session = owned_agent_session(request, workspace_id, session_id)
        state = native_state(request)
        expire_turn(state.alias, session, state.actor)
        query = _turns(native_state(request).alias, session).defer(
            "attempt_id",
            "has_attempt_id",
            "request_id",
            "attachment_fingerprint",
            "has_attachment_fingerprint",
            "created_by",
            "updated_by",
        )
        query = query.filter(_visible_evidence(request, workspace_id))
        if turn_id is not None:
            row = query.filter(business_id=turn_id.lower()).first()
            if row is None:
                raise Problem(404, "AGENT_TURN_NOT_FOUND", "Conversation turn not found")
            return Response(_visible_turns(request, session, [row])[0])
        page = Page.read(DjangoQueryArguments(request.query_params))
        if page.q:
            term = page.q.lower()
            query = query.filter(
                Q(Contains(Lower(Cast("text", CharField())), term))
                | Q(Contains(Lower(Cast("reply", CharField())), term))
                | Q(Contains(Lower(Cast("status", CharField())), term))
            )
        total = query.count()
        offset = (page.page - 1) * page.size
        rows = (
            list(query.order_by("created_at", "business_id")[offset : offset + page.size])
            if offset < total
            else []
        )
        return Response(page.result(_visible_turns(request, session, rows), total))


class AgentAttachmentDownload(AttachmentDownloadView):
    """Deliver an original from a specific visible turn of the employee's private session."""

    def get(
        self, request: Request, workspace_id: str, session_id: str, turn_id: str, attachment_id: str
    ) -> Response:
        """Require the same current visibility as the owning turn on each authorization check."""

        def lookup() -> AgentAttachmentRow:
            owner = owned_agent_session(request, workspace_id, session_id)
            alias = native_state(request).alias
            turns = _turns(alias, owner).filter(
                _visible_evidence(request, workspace_id), business_id=turn_id.lower()
            )
            row = (
                AgentAttachmentRow.objects.using(alias)
                .filter(turn__in=turns, business_id=attachment_id.lower(), deleted=False)
                .first()
            )
            if row is None:
                raise Problem(
                    404, "AGENT_ATTACHMENT_NOT_FOUND", "Conversation attachment not found"
                )
            return row

        return self.download(request, lookup)


def agent_history_views(
    settings: Settings, verifier: OAuthVerifier | None
) -> dict[tuple[str, str], Callable[..., Response]]:
    """Bind turn details and the history directory to the same production read view.

    Nested workspace and session parameters and the unified settlement boundary are preserved.
    """
    view = AgentTurnHistory.as_view()
    return {
        ("agent-turn", "GET"): view,
        ("agent-turns", "GET"): view,
        ("agent-turn-attachment", "GET"): AgentAttachmentDownload.as_view(
            configuration=settings, oauth_verifier=verifier
        ),
    }

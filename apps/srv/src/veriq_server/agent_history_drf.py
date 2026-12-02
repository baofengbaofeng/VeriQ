"""私有对话历史保留结算围栏，并按当前领域权限返回表单与历史回执。"""

from collections import defaultdict
from collections.abc import Callable
from datetime import datetime
from typing import Any, cast

from django.db import connections
from django.db.models import CharField, F, Q, QuerySet, Window
from django.db.models.functions import Cast, Lower, RowNumber
from django.db.models.lookups import Contains
from rest_framework.request import Request
from rest_framework.response import Response

from .agent_session_drf import owned_agent_session
from .control_orm import AgentSessionRow, AgentHistoryTurnRow, AiGenerationRow, FormReceiptRow
from .native_control import DjangoQueryArguments, NativeAPIView, native_state
from .pagination import Page
from .service import Problem
from .services.agent_capabilities import workspace_form_payload, workspace_form_rule
from .services.agent_form_receipts import MAX_TURN_FORM_RECEIPTS, form_receipt_dto
from .services.agent_sessions import turn_has_expired, turn_payload
from .workspace_drf import authorize_workspace


def _turns(alias: str, session: AgentSessionRow) -> QuerySet[AgentHistoryTurnRow]:
    return AgentHistoryTurnRow.objects.using(alias).filter(session_id=session.business_id)


def _expire(request: Request, session: AgentSessionRow) -> None:
    """使用数据库时钟封存过期轮次和预算，保留未知的上游费用。"""
    state = native_state(request)
    pending = (
        _turns(state.alias, session)
        .filter(status="RUNNING")
        .only("created_at", "attempt_id", "has_attempt_id")
        .first()
    )
    if pending is None:
        return
    with connections[state.alias].cursor() as cursor:
        cursor.execute("SELECT UTC_TIMESTAMP(6)")
        observed = cast(datetime, cursor.fetchone()[0])
    if not turn_has_expired(pending.created_at, observed):
        return
    if pending.has_attempt_id:
        usage = AiGenerationRow.objects.using(state.alias).filter(
            business_id=pending.attempt_id,
            workspace_id=session.workspace_id,
            actor_id=session.user_id,
        )
        if (
            not turn_has_expired(pending.created_at, observed, streaming=True)
            and usage.filter(data__has_key="outputTokenBound").exists()
        ):
            return
        usage.update(status="FAILED", updated_by=state.actor)
    pending.status = "FAILED"
    pending.error_code = "AGENT_CALL_EXPIRED"
    pending.has_error_code = True
    pending.updated_by = state.actor
    pending.save(update_fields=["status", "error_code", "has_error_code", "updated_by"])


def _turn_data(row: AgentHistoryTurnRow) -> dict[str, Any]:
    return turn_payload(
        row.business_id,
        row.text,
        row.status,
        row.created_at,
        proposal=row.proposal,
        receipt=row.receipt,
        delegation_mode=row.delegation_mode if row.has_delegation_mode else None,
        reply=row.reply,
        errorCode=row.error_code if row.has_error_code else None,
        providerId=row.provider_id if row.has_provider_id else None,
        providerRevision=row.provider_revision if row.has_provider_revision else None,
        relatedRunId=row.related_run_id if row.has_related_run_id else None,
        thinking=row.reasoning_summary,
        steps=row.steps,
        attachments=row.attachments,
    )


def _form_allowed(request: Request, workspace_id: str, capability: str, *, opening: bool) -> bool:
    try:
        permission, write = workspace_form_rule(capability, opening=opening)
        authorize_workspace(request, workspace_id, permission, write=write)
    except Problem:
        return False
    return True


def _form_receipts(alias: str, capabilities: dict[str, str]) -> dict[str, list[dict[str, Any]]]:
    receipts: dict[str, list[dict[str, Any]]] = defaultdict(list)
    if capabilities:
        rows = (
            FormReceiptRow.objects.using(alias)
            .filter(turn_id__in=capabilities)
            .annotate(
                recent_rank=Window(
                    RowNumber(),
                    partition_by=[F("turn_id")],
                    order_by=[F("created_at").desc(), F("business_id").desc()],
                )
            )
            .filter(recent_rank__lte=MAX_TURN_FORM_RECEIPTS)
            .order_by("created_at", "business_id")
            .only(
                "turn_id",
                "business_id",
                "action",
                "target_id",
                "revision",
                "has_revision",
                "created_at",
            )
        )
        for row in rows:
            receipts[row.turn_id].append(
                form_receipt_dto(
                    row.business_id,
                    row.action,
                    row.target_id,
                    row.revision if row.has_revision else None,
                    row.created_at,
                    capabilities[row.turn_id],
                )
            )
    return receipts


def _visible_turns(
    request: Request, session: AgentSessionRow, rows: list[AgentHistoryTurnRow]
) -> list[dict[str, Any]]:
    output = {row.business_id: _turn_data(row) for row in rows}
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
    for identifier, items in _form_receipts(
        native_state(request).alias, receipt_capabilities
    ).items():
        output[identifier]["workspaceFormReceipts"] = items
    return list(output.values())


class AgentTurnHistory(NativeAPIView):
    """读取也可能结算轮次，与模型写入沿用安装锁和同一提交边界。"""

    lock_installation_on_read = True

    def get(
        self, request: Request, workspace_id: str, session_id: str, turn_id: str | None = None
    ) -> Response:
        session = owned_agent_session(request, workspace_id, session_id)
        _expire(request, session)
        query = _turns(native_state(request).alias, session).defer(
            "attempt_id", "has_attempt_id", "created_by", "updated_by"
        )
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


def agent_history_views() -> dict[tuple[str, str], Callable[..., Response]]:
    view = AgentTurnHistory.as_view()
    return {("agent-turn", "GET"): view, ("agent-turns", "GET"): view}

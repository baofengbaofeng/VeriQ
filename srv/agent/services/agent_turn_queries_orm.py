"""Session history and new-turn admission share permissions and timeout sealing.

Bounded form receipts also apply, preventing old results from re-entering an active state.
"""

from collections import defaultdict
from typing import Any

from django.db.models import F, Window
from django.db.models.functions import RowNumber

from srv.accounts.auth.authorization import Authorization, WorkspaceScope
from srv.agent.models import AgentHistoryTurnRow, AgentSessionRow, FormReceiptRow
from srv.agent.services.agent_capabilities import workspace_form_payload, workspace_form_rule
from srv.agent.services.agent_form_receipts import MAX_TURN_FORM_RECEIPTS, form_receipt_dto
from srv.agent.services.agent_sessions import turn_has_expired
from srv.ai.models import AiGenerationRow
from srv.core.problem import Problem
from srv.persistence.django_orm import database_utc
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.services.access_orm import workspace_actor


def expire_turn(alias: str, session: AgentSessionRow, actor: str) -> AgentHistoryTurnRow | None:
    """Seal expired turns and their related unknown cost by database time.

    Calls still within a valid network deadline keep occupying the original private session.
    """
    pending = (
        AgentHistoryTurnRow.objects.using(alias)
        .filter(session_id=session.business_id, status="RUNNING")
        .only("created_at", "attempt_id", "has_attempt_id")
        .first()
    )
    if pending is None:
        return None
    observed = database_utc(alias)
    if not turn_has_expired(pending.created_at, observed):
        return pending
    if pending.has_attempt_id:
        usage = AiGenerationRow.objects.using(alias).filter(
            business_id=pending.attempt_id,
            workspace_id=session.workspace_id,
            actor_id=session.user_id,
        )
        if (
            not turn_has_expired(pending.created_at, observed, streaming=True)
            and usage.filter(data__has_key="outputTokenBound").exists()
        ):
            return pending
        usage.update(status="FAILED", updated_by=actor)
    pending.status = "FAILED"
    pending.error_code = "AGENT_CALL_EXPIRED"
    pending.has_error_code = True
    pending.updated_by = actor
    pending.save(
        using=alias, update_fields=["status", "error_code", "has_error_code", "updated_by"]
    )
    return None


def form_receipts_by_turn(
    alias: str, capabilities: dict[str, str], *, for_model: bool = False
) -> dict[str, list[dict[str, Any]]]:
    """Project bounded history by each turn's current permission.

    The model receives only a shorter receipt window and target IDs the original employee may still
    use.
    """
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
            .filter(recent_rank__lte=3 if for_model else MAX_TURN_FORM_RECEIPTS)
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
                    for_model=for_model,
                )
            )
    return receipts


def _form_permitted(
    workspace: WorkspaceRow, employee_id: str, capability: str, *, opening: bool
) -> bool:
    try:
        permission, write = workspace_form_rule(capability, opening=opening)
        Authorization.require(
            workspace_actor(employee_id, workspace),
            WorkspaceScope(workspace.business_id),
            permission,
        )
    except Problem:
        return False
    return not write or not workspace.archived


def authorized_form_receipts(
    alias: str,
    workspace: WorkspaceRow,
    employee_id: str,
    turns: list[AgentHistoryTurnRow],
    *,
    for_model: bool = False,
) -> dict[str, list[dict[str, Any]]]:
    """First check the current role's domain permission for completed forms.

    Bounded receipts are then read for approved turns, preserving the exact operation source.
    """
    permitted: dict[str, bool] = {}
    capabilities: dict[str, str] = {}
    for turn in turns:
        if turn.status != "COMPLETED" or not turn.has_workspace_capability:
            continue
        capability = turn.workspace_capability
        if capability not in permitted:
            permitted[capability] = _form_permitted(
                workspace, employee_id, capability, opening=False
            )
        if permitted[capability]:
            capabilities[turn.business_id] = capability
    return form_receipts_by_turn(alias, capabilities, for_model=for_model)


def visible_form_fields(
    alias: str, workspace: WorkspaceRow, owner: AgentSessionRow, turn: AgentHistoryTurnRow
) -> dict[str, Any]:
    """The entry point requires the current private session to remain usable.

    Historical receipts separately recheck the original employee's domain permission and allow
    archived review.
    """
    if turn.status != "COMPLETED" or not turn.has_workspace_capability:
        return {}
    details: dict[str, Any] = {}
    capability = turn.workspace_capability
    if not owner.archived and _form_permitted(workspace, owner.user_id, capability, opening=True):
        details["workspaceForm"] = workspace_form_payload(workspace.business_id, capability)
    receipts = authorized_form_receipts(alias, workspace, owner.user_id, [turn])
    if turn.business_id in receipts:
        details["workspaceFormReceipts"] = receipts[turn.business_id]
    return details

"""Provide private session title rules, public turn projection, and model call expiry checks.

Admission, settlement, and history transactions share them.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta
from typing import Any, TYPE_CHECKING
from uuid import uuid4

from srv.core.clock import now, stamp

if TYPE_CHECKING:
    from srv.agent.models import AgentHistoryTurnRow, AgentSessionRow


_LEGACY_SESSION_TITLE = "New conversation"
AGENT_STREAM_TIMEOUT_SECONDS = 300
_TITLE_FIRST_SENTENCE = re.compile(r"[\r\n。！？!?]+|\.\s+")
_TITLE_SMALL_TALK = re.compile(
    r"(?:hi|hello|hey|thanks?(?: you)?|great|sure|ok(?:ay)?|please continue|continue|"
    r"你好|您好|谢谢(?:你)?|可以|好的?|行|明白了|继续|请继续|确认)",
    re.IGNORECASE,
)
_TITLE_FOLLOW_UP = re.compile(
    r"^(?:(?:and|also|make it|change it|keep the rest)\b|把它|再加[上入]|再补充|其余保持)",
    re.IGNORECASE,
)


def _initial_session_title(created_at: datetime) -> str:
    return f"Agent · {created_at:%Y-%m-%d %H:%M:%S} UTC"


def update_automatic_title(row: AgentSessionRow, text: str) -> None:
    """In a successful settlement transaction holding the session write guard, extract a topic.

    Short replies and context-dependent follow-ups keep the existing title.
    """
    if row.title_locked:
        return
    has_topic = row.title not in (_LEGACY_SESSION_TITLE, _initial_session_title(row.created_at))
    for sentence in _TITLE_FIRST_SENTENCE.split(text):
        candidate = " ".join(sentence.split()).strip(" #*`-.,:;、，；：")
        if (
            not any(character.isalpha() for character in candidate)
            or _TITLE_SMALL_TALK.fullmatch(candidate)
            or (has_topic and _TITLE_FOLLOW_UP.match(candidate))
            or any(marker in candidate for marker in ("[REDACTED]", "[WITHHELD_REFERENCE]"))
        ):
            continue
        row.title = candidate if len(candidate) <= 72 else candidate[:71].rstrip() + "…"
        return


CONFIRMATION_SOURCE = "_proposalTurnId"
MCP_CONFIRMATION_SOURCE = "_agentWebConfirmation"


def new_private_session(
    alias: str, workspace_id: str, employee_id: str, title: str | None, actor: str
) -> AgentSessionRow:
    """Create a session after the entry point has verified current workspace access."""
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.agent.models import AgentSessionRow

    created_at = now()
    return AgentSessionRow.objects.using(alias).create(
        business_id=str(uuid4()),
        workspace_id=workspace_id,
        user_id=employee_id,
        title=title.strip() if title is not None else _initial_session_title(created_at),
        title_locked=title is not None,
        created_at=created_at,
        archived=False,
        created_by=actor,
        updated_by=actor,
    )


def session_data(row: AgentSessionRow) -> dict[str, Any]:
    """Project a private session through the existing client shape."""
    return {
        "id": row.business_id,
        "workspaceId": row.workspace_id,
        "title": row.title,
        "createdAt": stamp(row.created_at),
        "archived": row.archived,
    }


def receipt_dto(receipt: dict[str, Any] | None) -> dict[str, Any] | None:
    """The original turn ID used for confirmation replay is only stored server-side.

    Receipt output keeps the existing strict plan or Run business fields.
    """
    if receipt is None:
        return None
    # Routing imports the session constants while assembling domain operations.
    # pylint: disable-next=import-outside-toplevel
    from srv.agent.services.agent_domains import ROUTING_SOURCE

    return {
        key: value
        for key, value in receipt.items()
        if key not in {CONFIRMATION_SOURCE, ROUTING_SOURCE, MCP_CONFIRMATION_SOURCE}
    } or None


def turn_payload(
    row: "AgentHistoryTurnRow",
    **optional: Any,
) -> dict[str, Any]:
    """Build the shared turn projection and exclude the private source used for receipt replay.

    Delegation mode is returned only with explicit execution-class proposals.
    """
    proposal = row.proposal
    optional.update(proposal=proposal, receipt=receipt_dto(row.receipt))
    if proposal and proposal.get("type") in {"RUN_ONCE", "TRIGGER_PLAN", "RERUN_RUN"}:
        optional["delegationMode"] = row.delegation_mode if row.has_delegation_mode else None
    return {
        "id": row.business_id,
        "text": row.text,
        "status": row.status,
        "createdAt": stamp(row.created_at),
        **{key: value for key, value in optional.items() if value is not None},
    }


def turn_has_expired(started: datetime, observed: datetime, *, streaming: bool = False) -> bool:
    """Compute expiry from the turn start and database observation time.

    Normal attempts include settlement slack; streaming attempts add the provider timeout.
    """
    seconds = 60 + (AGENT_STREAM_TIMEOUT_SECONDS if streaming else 0)
    return observed - started > timedelta(seconds=seconds)

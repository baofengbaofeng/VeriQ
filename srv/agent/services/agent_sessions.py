"""Provide private session title rules, public turn projection, and model call expiry checks.

Admission, settlement, and history transactions share them.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta
from typing import Any, TYPE_CHECKING

from srv.core.clock import stamp

if TYPE_CHECKING:
    from srv.agent.models import AgentSessionRow


DEFAULT_SESSION_TITLE = "New conversation"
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


def update_automatic_title(row: AgentSessionRow, text: str) -> None:
    """In a successful settlement transaction holding the session write guard, extract a topic.

    Short replies and context-dependent follow-ups keep the existing title.
    """
    if row.title_locked:
        return
    for sentence in _TITLE_FIRST_SENTENCE.split(text):
        candidate = " ".join(sentence.split()).strip(" #*`-.,:;、，；：")
        if (
            not any(character.isalpha() for character in candidate)
            or _TITLE_SMALL_TALK.fullmatch(candidate)
            or (row.title != DEFAULT_SESSION_TITLE and _TITLE_FOLLOW_UP.match(candidate))
            or any(marker in candidate for marker in ("[REDACTED]", "[WITHHELD_REFERENCE]"))
        ):
            continue
        row.title = candidate if len(candidate) <= 72 else candidate[:71].rstrip() + "…"
        return


CONFIRMATION_SOURCE = "_proposalTurnId"


def receipt_dto(receipt: dict[str, Any] | None) -> dict[str, Any] | None:
    """The original turn ID used for confirmation replay is only stored server-side.

    Receipt output keeps the existing strict plan or Run business fields.
    """
    if receipt is None:
        return None
    return {key: value for key, value in receipt.items() if key != CONFIRMATION_SOURCE}


def turn_payload(
    identifier: str,
    text: str,
    status: str,
    created_at: datetime,
    *,
    proposal: dict[str, Any] | None,
    receipt: dict[str, Any] | None,
    delegation_mode: str | None,
    **optional: Any,
) -> dict[str, Any]:
    """Build the shared turn projection and exclude the private source used for receipt replay.

    Delegation mode is returned only with explicit execution-class proposals.
    """
    optional.update(proposal=proposal, receipt=receipt_dto(receipt))
    if proposal and proposal.get("type") in {"RUN_ONCE", "TRIGGER_PLAN", "RERUN_RUN"}:
        optional["delegationMode"] = delegation_mode
    return {
        "id": identifier,
        "text": text,
        "status": status,
        "createdAt": stamp(created_at),
        **{key: value for key, value in optional.items() if value is not None},
    }


def turn_has_expired(started: datetime, observed: datetime, *, streaming: bool = False) -> bool:
    """Compute expiry from the turn start and database observation time.

    Normal attempts include settlement slack; streaming attempts add the provider timeout.
    """
    seconds = 60 + (AGENT_STREAM_TIMEOUT_SECONDS if streaming else 0)
    return observed - started > timedelta(seconds=seconds)

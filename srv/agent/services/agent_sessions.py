"""提供私有会话标题规则、公开轮次投影和模型调用的期限判断，供接纳、结算与历史事务统一使用。"""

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
    """在持有会话写入护栏的成功结算事务中，提取最新请求的有效主题，简短应答与依赖上文的补充保留现有标题。"""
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
    """确认重放所用的原始轮次标识只保存在服务端，回执输出仍维持现有的严格计划或 Run 业务字段。"""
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
    """构造共享轮次投影并排除回执重放所用的私有来源，委托方式只随明确的执行类提议返回。"""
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
    """按轮次开始时刻和数据库观察时刻计算过期，普通尝试含结算余量，流式尝试另计供应商时限。"""
    seconds = 60 + (AGENT_STREAM_TIMEOUT_SECONDS if streaming else 0)
    return observed - started > timedelta(seconds=seconds)

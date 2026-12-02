"""收件箱已读范围签名由两个 HTTP 实现共用，可跨切换节点校验。"""

import json

from .service import Problem
from .signed_value import sign_value, verify_value

_READ_THROUGH = "veriq_inbox_read_through_v1"


def issue_read_through(secret: str, user_id: str, sequence: int) -> str:
    payload = json.dumps([user_id, sequence, False], separators=(",", ":"))
    return sign_value(secret, _READ_THROUGH, payload).decode()


def read_through_position(secret: str, user_id: str, token: str) -> int:
    if token and len(token) <= 4096:
        raw = verify_value(secret, _READ_THROUGH, token, max_age_days=1)
        if raw:
            try:
                owner, sequence, mode = json.loads(raw)
                if (
                    owner == user_id
                    and mode is False
                    and type(sequence) is int
                    and 0 <= sequence < 2**63
                ):
                    return sequence
            except (TypeError, ValueError):
                pass
    raise Problem(400, "INVALID_READ_THROUGH", "Notification position is invalid or expired")

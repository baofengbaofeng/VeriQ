"""收件箱已读水位绑定员工和序号，生产入口与历史协议夹具共用签名规则，同一安装下切换节点可继续校验。"""

import json

from srv.core.problem import Problem
from srv.core.signed_value import sign_value, verify_value

_READ_THROUGH = "veriq_inbox_read_through_v1"


def issue_read_through(secret: str, user_id: str, sequence: int) -> str:
    """用收件箱专用签名域封装员工、当前可见水位和固定模式，后续批量已读只在该员工身份下解释同一回执。"""
    payload = json.dumps([user_id, sequence, False], separators=(",", ":"))
    return sign_value(secret, _READ_THROUGH, payload).decode()


def read_through_position(secret: str, user_id: str, token: str) -> int:
    """核验回执签名、一天有效期、当前员工和固定模式，拒绝越界序号及布尔值，统一返回无效水位错误。"""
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

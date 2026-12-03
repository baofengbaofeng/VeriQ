"""每轮在同一个数据库快照中读取运行和证据的变更依据，下一轮重新核验权限并比较两轮的读取结果。"""

import json
from dataclasses import dataclass
from typing import Any


from srv.core.problem import Problem
from srv.core.signed_value import sign_value, verify_value
from srv.execution.services.evidence_gate import ReportAuthorities


@dataclass
class ReportStreamState:
    """记录当前数据库快照可见的报告输入、事件水位及门禁结果，供同一连接在下一次短事务中检测变化。"""

    inputs: tuple[object, ...]
    known: dict[str, int]
    authorities: ReportAuthorities






def encode_cursor(secret: str, scope: dict[str, str], positions: dict[str, int]) -> str:
    """签发绑定 Workspace/Run/用户的报告流游标；位置数超 2000 强制客户端重新同步；签名名 veriq_report_v1，版本 2，
    绑定用户防止游标转借。
    encode_cursor 处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载 Trace。
    """
    if len(positions) > 2000:
        raise Problem(400, "REPORT_RESYNC_REQUIRED", "Cursor exceeds admitted Run bound")
    return sign_value(
        secret,
        "veriq_report_v1",
        json.dumps({"scope": scope, "positions": positions}, separators=(",", ":")),
    ).decode()


def decode_cursor(
    secret: str, scope: dict[str, str], cursor: str, known: dict[str, int]
) -> dict[str, int]:
    """校验签名游标作用域与单调位置；过期、越界或未知 Attempt 一律要求重新同步；位置不得超过 known 序列，
    且一日后过期强制重同步。decode_cursor 处理报告或证据访问：原始制品与结构化报告权限需分开校验，

    避免越权下载 Trace。
    """
    try:
        if len(cursor) > 230000:
            raise ValueError
        decoded = verify_value(secret, "veriq_report_v1", cursor, max_age_days=1)
        value = json.loads(decoded or b"null")
        positions = value["positions"]
        if (
            value["scope"] != scope
            or not isinstance(positions, dict)
            or len(positions) > 2000
            or any(
                k not in known
                or isinstance(v, bool)
                or not isinstance(v, int)
                or v < 0
                or v > 9007199254740991
                or v > known[k]
                for k, v in positions.items()
            )
        ):
            raise ValueError
        return positions
    except (ValueError, TypeError, KeyError):
        raise Problem(
            400,
            "REPORT_RESYNC_REQUIRED",
            "Cursor invalid or expired; reload authoritative report and history",
        ) from None


def report_frame(cursor: str, events: list[dict[str, Any]], report: dict[str, Any]) -> str:
    """在快照事务结束后才序列化报告和本帧事件，使用与该帧内容一致的签名游标支持断开连接后的重放。"""
    payload = json.dumps(
        {"events": events, "report": report}, separators=(",", ":"), ensure_ascii=False
    )
    return f"id: {cursor}\nevent: report\ndata: {payload}\n\n"

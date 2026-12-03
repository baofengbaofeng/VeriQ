"""Each round reads run and evidence change baselines from the same database snapshot.

The next round revalidates permissions and compares both rounds' read results.
"""

import json
from dataclasses import dataclass
from typing import Any


from srv.core.problem import Problem
from srv.core.signed_value import sign_value, verify_value
from srv.execution.services.evidence_gate import ReportAuthorities


@dataclass
class ReportStreamState:
    """Record report inputs, event watermarks, and gate results visible in the current snapshot.

    The same connection detects changes in the next short transaction.
    """

    inputs: tuple[object, ...]
    known: dict[str, int]
    authorities: ReportAuthorities






def encode_cursor(secret: str, scope: dict[str, str], positions: dict[str, int]) -> str:
    """Issue a report stream cursor bound to Workspace/Run/user.

    More than 2000 positions forces the client to resync; the signature name is veriq_report_v1,
    version 2, and binding the user prevents cursor lending. encode_cursor handles report or evidence
    access: raw artifact and structured report permissions must be checked separately to prevent
    unauthorized Trace downloads.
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
    """Validate the signed cursor scope and monotonic positions.

    Expiry, out-of-range, or unknown Attempts always require resync; positions must not exceed the
    known sequence, and expiry after one day forces resync. decode_cursor handles report or evidence
    access: raw artifact and structured report permissions must be checked separately to prevent
    unauthorized Trace downloads.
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
    """Serialize the report and this frame's events only after the snapshot transaction ends.

    A signed cursor consistent with this frame's content supports replay after disconnection.
    """
    payload = json.dumps(
        {"events": events, "report": report}, separators=(",", ":"), ensure_ascii=False
    )
    return f"id: {cursor}\nevent: report\ndata: {payload}\n\n"

"""The inbox read watermark binds the employee and sequence; production entries.

Historical protocol fixtures share the signing rules, so nodes can continue verifying after switching within the same
installation.
"""

import json

from srv.core.problem import Problem
from srv.core.signed_value import sign_value, verify_value

_READ_THROUGH = "veriq_inbox_read_through_v1"


def issue_read_through(secret: str, user_id: str, sequence: int) -> str:
    """Wrap the employee, current visible watermark, and fixed mode in an inbox-specific signing domain.

    Later bulk read-all actions interpret the same receipt only under that employee identity.
    """
    payload = json.dumps([user_id, sequence, False], separators=(",", ":"))
    return sign_value(secret, _READ_THROUGH, payload).decode()


def read_through_position(secret: str, user_id: str, token: str) -> int:
    """Verify the receipt signature, one-day validity, current employee, and fixed mode; reject out-of-range sequences.

    Booleans, and uniformly return an invalid-watermark error.
    """
    if token and len(token) <= 4096:
        raw = verify_value(secret, _READ_THROUGH, token, max_age_days=1)
        if raw:
            try:
                owner, sequence, mode = json.loads(raw)
                if (
                    owner == user_id
                    and mode is False
                    and (isinstance(sequence, int) and not isinstance(sequence, bool))
                    and 0 <= sequence < 2**63
                ):
                    return sequence
            except (TypeError, ValueError):
                pass
    raise Problem(400, "INVALID_READ_THROUGH", "Notification position is invalid or expired")

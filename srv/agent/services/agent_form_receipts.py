"""Form requests from private turns save a lean receipt with the business transaction.

The employee, workspace, and domain permissions are verified; ordinary requests are not linked to a
conversation.
"""

import re
from datetime import datetime
from typing import Any


from srv.core.clock import stamp

FORM_ORIGIN_HEADER = "X-VeriQ-Agent-Form"
MAX_TURN_FORM_RECEIPTS = 10
_UUID = re.compile(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}")




def form_receipt_dto(
    identifier: str,
    action: str,
    target_id: str,
    revision: int | None,
    created_at: datetime,
    capability: str,
    *,
    for_model: bool = False,
) -> dict[str, Any]:
    """Generate the turn's business receipt projection.

    Model context keeps the target ID and revision only for specific forms, while employee history
    keeps the receipt identity.
    """
    item: dict[str, Any] = {
        "action": action,
        "capability": capability,
        "createdAt": stamp(created_at),
    }
    if not for_model:
        item["id"] = identifier
    if not for_model or capability in {"ENVIRONMENT", "FIXTURE", "HTTP_DATASET"}:
        item["targetId"] = target_id
        if revision is not None:
            item["revision"] = revision
    return item

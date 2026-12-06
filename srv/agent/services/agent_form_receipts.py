"""Form requests from private turns save a lean receipt with the business transaction.

The employee, workspace, and domain permissions are verified; ordinary requests are not linked to a
conversation.
"""

import re
from typing import Any, TYPE_CHECKING


from srv.core.clock import stamp

if TYPE_CHECKING:
    from srv.agent.models import FormReceiptRow


FORM_ORIGIN_HEADER = "X-VeriQ-Agent-Form"
MAX_TURN_FORM_RECEIPTS = 10
_UUID = re.compile(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}")


def form_receipt_dto(
    row: "FormReceiptRow",
    capability: str,
    *,
    for_model: bool = False,
) -> dict[str, Any]:
    """Generate the turn's business receipt projection.

    Model context keeps the target ID and revision only for specific forms, while employee history
    keeps the receipt identity.
    """
    item: dict[str, Any] = {
        "action": row.action,
        "capability": capability,
        "createdAt": stamp(row.created_at),
    }
    if not for_model:
        item["id"] = row.business_id
    if not for_model or capability in {"ENVIRONMENT", "FIXTURE", "HTTP_DATASET"}:
        item["targetId"] = row.target_id
        if row.has_revision:
            item["revision"] = row.revision
    return item

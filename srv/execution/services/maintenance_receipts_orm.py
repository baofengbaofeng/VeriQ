"""Maintenance operations in the same workspace share batch receipts located by request ID.

Before rerunning, the original operation type and full query parameters are checked.
"""

from dataclasses import dataclass
from hashlib import sha256
from typing import Any
from uuid import uuid4

from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.execution.models import MaintenanceReceiptRow


@dataclass(frozen=True)
class BatchRequest:
    """Bind the idempotency key and pagination used by the workspace maintenance receipt."""

    key: str
    limit: int
    cursor: str


def begin_maintenance(
    alias: str, actor: str, workspace_id: str, operation: str, request: BatchRequest
) -> tuple[MaintenanceReceiptRow, bool]:
    """Register a new batch after the caller holds the installation lock and passes maintenance permission.

    Before replaying an existing request, check the original operation type and parameter digest.
    """
    if not request.key or len(request.key) > 160:
        raise Problem(400, "IDEMPOTENCY_KEY_REQUIRED", "Bounded idempotency key required")
    request_hash = sha256(canonical_bytes([operation, request.limit, request.cursor])).hexdigest()
    rows = MaintenanceReceiptRow.objects.using(alias).filter(workspace_id=workspace_id)
    previous = rows.filter(idempotency_key=request.key).first()
    if previous is not None:
        if previous.request_hash != request_hash:
            raise Problem(409, "IDEMPOTENCY_CONFLICT", "Maintenance request changed")
        return previous, True
    row = rows.create(
        business_id=str(uuid4()),
        workspace_id=workspace_id,
        idempotency_key=request.key,
        request_hash=request_hash,
        receipt={"status": "RUNNING"},
        created_by=actor,
        updated_by=actor,
    )
    return row, False


def finish_maintenance(
    alias: str, row: MaintenanceReceiptRow, count: int, more: bool, cursor: str | None
) -> dict[str, Any]:
    """Save the final result and audit subject in the same transaction as the maintenance batch write.

    A network retry returns the same public receipt as the first commit.
    """
    result = {
        "id": row.business_id,
        "status": "FINISHED",
        "processedCount": count,
        "hasMore": more,
        **({"nextCursor": cursor} if cursor else {}),
    }
    row.receipt = result
    row.save(using=alias, update_fields=["receipt"])
    return result

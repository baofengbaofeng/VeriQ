"""同一工作区的维护操作共用按请求编号定位的批次回执，复跑前核对原操作类型及完整查询参数。"""

from hashlib import sha256
from typing import Any
from uuid import uuid4

from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.execution.models import MaintenanceReceiptRow


def begin_maintenance(
    alias: str, actor: str, workspace_id: str, operation: str, key: str, limit: int, cursor: str
) -> tuple[MaintenanceReceiptRow, bool]:
    """在调用方持安装锁并通过维护权限后登记新批次，重放已有请求前核对原操作类型和参数摘要。"""
    if not key or len(key) > 160:
        raise Problem(400, "IDEMPOTENCY_KEY_REQUIRED", "Bounded idempotency key required")
    request_hash = sha256(canonical_bytes([operation, limit, cursor])).hexdigest()
    rows = MaintenanceReceiptRow.objects.using(alias).filter(workspace_id=workspace_id)
    previous = rows.filter(idempotency_key=key).first()
    if previous is not None:
        if previous.request_hash != request_hash:
            raise Problem(409, "IDEMPOTENCY_CONFLICT", "Maintenance request changed")
        return previous, True
    row = rows.create(
        business_id=str(uuid4()),
        workspace_id=workspace_id,
        idempotency_key=key,
        request_hash=request_hash,
        receipt={"status": "RUNNING"},
        created_by=actor,
        updated_by=actor,
    )
    return row, False


def finish_maintenance(
    alias: str, row: MaintenanceReceiptRow, count: int, more: bool, cursor: str | None
) -> dict[str, Any]:
    """在维护批次写入的同一事务保存最终结果与审计主体，让网络重试返回与首次提交一致的公开回执。"""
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

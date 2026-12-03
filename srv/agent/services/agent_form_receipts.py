"""来自私有轮次的表单请求在验证员工、空间与领域权限后随业务事务保存精简回执，普通请求不关联对话。"""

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
    """生成轮次的业务回执投影，模型上下文仅对特定表单保留目标编号与修订，员工历史保留回执身份。"""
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

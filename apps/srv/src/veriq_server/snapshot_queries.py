"""备份查询从非空存储表示恢复业务可选状态，不把缺失编码误当成业务值。"""

from collections.abc import Mapping
from typing import Any

from sqlalchemy import Table, select
from sqlalchemy.sql.selectable import Select


def live_s3_artifacts(table: Table) -> Select[Any]:
    """仅备份未过期的 S3 对象，物理时间列的缺失由独立存在标记表达。"""
    return select(table).where(table.c.storage_backend == "S3", table.c.has_expired_at == 0)


def optional_snapshot_value(row: Mapping[Any, Any], name: str) -> Any:
    """对反射行解码存在标记，兼容历史对象没有存储代际的业务键。"""
    flag = "has_" + name
    if flag in row and not row[flag]:
        return None
    return row[name]

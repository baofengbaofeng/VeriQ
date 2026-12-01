"""在源记录触发器重建关系后恢复其可核验审计，不改变业务引用。"""

from collections.abc import Iterable, Mapping
from typing import Any

from sqlalchemy import Table, func, select
from sqlalchemy.engine import Connection

AUDIT_COLUMNS = frozenset({"created_at", "created_by", "updated_at", "updated_by"})


def restore_witness_rows(
    connection: Connection,
    table: Table,
    rows: Iterable[Mapping[str, Any]],
    *,
    expected_rows: int,
) -> None:
    """按备份的源行顺序核验全部派生关系，仅恢复审计值，保留数据库生成的内部关系行号。"""
    count = connection.scalar(select(func.count()).select_from(table))
    if count != expected_rows:
        raise ValueError("BACKUP_WITNESS_ROW_COUNT_MISMATCH")
    domain = set(table.c.keys()) - AUDIT_COLUMNS - {"id"}
    previous: int | None = None
    restored = 0
    for row in rows:
        if set(row) != set(table.c.keys()):
            raise ValueError("BACKUP_WITNESS_COLUMNS_INVALID")
        source_id = row["source_row_id"]
        if type(source_id) is not int or (previous is not None and source_id <= previous):
            raise ValueError("BACKUP_WITNESS_ORDER_INVALID")
        previous = source_id
        current = (
            connection.execute(select(table).where(table.c.source_row_id == source_id))
            .mappings()
            .one_or_none()
        )
        if current is None or any(current[key] != row[key] for key in domain):
            raise ValueError("BACKUP_WITNESS_SOURCE_MISMATCH")
        connection.execute(
            table.update()
            .where(table.c.source_row_id == source_id)
            .values(**{key: row[key] for key in AUDIT_COLUMNS})
        )
        restored += 1
    if restored != expected_rows:
        raise ValueError("BACKUP_WITNESS_ROW_COUNT_MISMATCH")

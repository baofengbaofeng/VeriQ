"""After source-record triggers rebuild derived relations, verify the archived description's business references.

Restore logical deletion state and original audit.
"""

from collections.abc import Iterable, Mapping
from typing import Any

from django.db.backends.base.base import BaseDatabaseWrapper

ROW_METADATA = frozenset({"deleted", "created_at", "created_by", "updated_at", "updated_by"})


def restore_witness_rows(
    connection: BaseDatabaseWrapper,
    table: str,
    table_columns: tuple[str, ...],
    rows: Iterable[Mapping[str, Any]],
    *,
    expected_rows: int,
) -> None:
    """Verify derived relations in the backup's source row order, restore logical deletion state and audit values.

    Preserve the database-generated internal relation row numbers.
    """
    quote = connection.ops.quote_name
    name = quote(table)
    columns = set(table_columns)
    row_metadata = tuple(key for key in table_columns if key in ROW_METADATA)
    domain = columns - ROW_METADATA - {"id"}
    update_fields = ", ".join(f"{quote(key)}=%s" for key in row_metadata)
    select_columns = ", ".join(quote(key) for key in table_columns)
    previous: int | None = None
    restored = 0
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT COUNT(*) FROM {name}")
        if cursor.fetchone() != (expected_rows,):
            raise ValueError("BACKUP_WITNESS_ROW_COUNT_MISMATCH")
        for row in rows:
            if set(row) != columns:
                raise ValueError("BACKUP_WITNESS_COLUMNS_INVALID")
            source_id = row["source_row_id"]
            if type(source_id) is not int or (previous is not None and source_id <= previous):
                raise ValueError("BACKUP_WITNESS_ORDER_INVALID")
            previous = source_id
            cursor.execute(
                f"SELECT {select_columns} FROM {name} WHERE source_row_id=%s", [source_id]
            )
            values = cursor.fetchone()
            if values is None or cursor.fetchone() is not None:
                raise ValueError("BACKUP_WITNESS_SOURCE_MISMATCH")
            current = dict(zip(table_columns, values, strict=True))
            if any(current[key] != row[key] for key in domain):
                raise ValueError("BACKUP_WITNESS_SOURCE_MISMATCH")
            cursor.execute(
                f"UPDATE {name} SET {update_fields} WHERE source_row_id=%s",
                [*(row[key] for key in row_metadata), source_id],
            )
            restored += 1
    if restored != expected_rows:
        raise ValueError("BACKUP_WITNESS_ROW_COUNT_MISMATCH")

"""After source-record triggers rebuild derived relations, verify the archived description's business references.

Restore logical deletion state and original audit.
"""

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from django.db.backends.base.base import BaseDatabaseWrapper
from django.db.backends.utils import CursorWrapper

ROW_METADATA = frozenset({"deleted", "created_at", "created_by", "updated_at", "updated_by"})


@dataclass(frozen=True)
class _WitnessTable:
    """Bind the admitted table and physical columns used throughout witness verification."""

    name: str
    columns: tuple[str, ...]
    domain: set[str]
    audit_fields: tuple[str, ...]
    select_by_source: str
    update_by_source: str

    @classmethod
    def for_table(
        cls, connection: BaseDatabaseWrapper, table: str, columns: tuple[str, ...]
    ) -> "_WitnessTable":
        """Quote the frozen inventory once so row values can always be passed separately."""
        quote = connection.ops.quote_name
        name = quote(table)
        audit_fields = tuple(key for key in columns if key in ROW_METADATA)
        update_columns = ", ".join(f"{quote(key)}=%s" for key in audit_fields)
        select_columns = ", ".join(quote(key) for key in columns)
        return cls(
            name,
            columns,
            set(columns) - ROW_METADATA - {"id"},
            audit_fields,
            f"SELECT {select_columns} FROM {name} WHERE source_row_id=%s",
            f"UPDATE {name} SET {update_columns} WHERE source_row_id=%s",
        )

    def verify_and_update(
        self, cursor: CursorWrapper, source_id: int, row: Mapping[str, Any]
    ) -> None:
        """Require the trigger-generated witness to match every archived business field."""
        cursor.execute(self.select_by_source, [source_id])
        values = cursor.fetchone()
        if values is None or cursor.fetchone() is not None:
            raise ValueError("BACKUP_WITNESS_SOURCE_MISMATCH")
        current = dict(zip(self.columns, values, strict=True))
        if any(current[key] != row[key] for key in self.domain):
            raise ValueError("BACKUP_WITNESS_SOURCE_MISMATCH")
        cursor.execute(self.update_by_source, [*(row[key] for key in self.audit_fields), source_id])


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
    projection = _WitnessTable.for_table(connection, table, table_columns)
    columns = set(table_columns)
    previous: int | None = None
    restored = 0
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT COUNT(*) FROM {projection.name}")
        if cursor.fetchone() != (expected_rows,):
            raise ValueError("BACKUP_WITNESS_ROW_COUNT_MISMATCH")
        for row in rows:
            if set(row) != columns:
                raise ValueError("BACKUP_WITNESS_COLUMNS_INVALID")
            source_id = row["source_row_id"]
            invalid_id = not isinstance(source_id, int) or isinstance(source_id, bool)
            if invalid_id or (previous is not None and source_id <= previous):
                raise ValueError("BACKUP_WITNESS_ORDER_INVALID")
            previous = source_id
            projection.verify_and_update(cursor, source_id, row)
            restored += 1
    if restored != expected_rows:
        raise ValueError("BACKUP_WITNESS_ROW_COUNT_MISMATCH")

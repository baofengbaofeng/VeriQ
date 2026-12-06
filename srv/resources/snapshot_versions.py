"""Verify the archive's current release header.

A single restore transaction preserves internal IDs and original audit fields of VeriQ physical
version rows.
"""

import json
from collections.abc import Mapping, Sequence
from datetime import datetime
from pathlib import Path
from typing import Any

from django.db.backends.base.base import BaseDatabaseWrapper

from srv.migrations.mysql_initial import AUDITED_TABLE
from srv.resources.snapshot_io import decode_value, safe_snapshot_file
from srv.resources.snapshot_queries import snapshot_insert

_VERSION_COLUMNS = frozenset(
    {"id", "version_num", "deleted", "created_at", "created_by", "updated_at", "updated_by"}
)


def _unique_fields(fields: list[tuple[str, Any]]) -> dict[str, Any]:
    result = dict(fields)
    if len(result) != len(fields):
        raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH")
    return result


def _decode_row(line: str) -> dict[str, Any]:
    try:
        encoded = json.loads(line, object_pairs_hook=_unique_fields)
    except (ValueError, RecursionError):
        raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH") from None
    if not isinstance(encoded, dict) or encoded.keys() != _VERSION_COLUMNS:
        raise ValueError("BACKUP_ROW_COLUMNS_INVALID")
    try:
        row = {key: decode_value(value) for key, value in encoded.items()}
    except (ValueError, TypeError, ArithmeticError):
        raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH") from None

    identifier = row["id"]
    if (
        not isinstance(identifier, int) or isinstance(identifier, bool)
    ) or not 1 <= identifier < 2**63:
        raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH")
    deleted = row["deleted"]
    if (not isinstance(deleted, int) or isinstance(deleted, bool)) or deleted not in (0, 1):
        raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH")
    if not isinstance(row["version_num"], str):
        raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH")
    for name in ("created_at", "updated_at"):
        value = row[name]
        if not isinstance(value, datetime) or value.tzinfo is not None or value.year < 1000:
            raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH")
    for name in ("created_by", "updated_by"):
        value = row[name]
        if not isinstance(value, str) or len(value) > 100 or not value.isascii():
            raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH")
    return row


def decode_version_rows(
    source: Path, entry: Mapping[str, Any], expected_heads: Sequence[str]
) -> list[dict[str, Any]]:
    """Before connecting to the database, verify snapshot shape, row count, primary keys, and all migration heads.

    Broken or unverified archive payloads are isolated.
    """
    columns = entry.get("columns")
    if (
        not isinstance(columns, list)
        or len(columns) != len(_VERSION_COLUMNS)
        or not all(isinstance(column, str) for column in columns)
        or set(columns) != _VERSION_COLUMNS
    ):
        raise ValueError("BACKUP_COLUMNS_INCOMPATIBLE")
    count, filename = entry.get("rows"), entry.get("file")
    remaining = set(expected_heads)
    integer_count = isinstance(count, int) and not isinstance(count, bool)
    if (
        not integer_count
        or count != len(remaining)
        or count != len(expected_heads)
        or count < 1
        or not isinstance(filename, str)
    ):
        raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH")

    rows = []
    identifiers: set[int] = set()
    with safe_snapshot_file(source, filename).open(encoding="utf-8") as stream:
        for line in stream:
            if not remaining:
                raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH")
            row = _decode_row(line)
            head, identifier = row["version_num"], row["id"]
            if head not in remaining or identifier in identifiers:
                raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH")
            remaining.remove(head)
            identifiers.add(identifier)
            rows.append(row)
    if remaining:
        raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH")
    return rows


def restore_version_rows(
    connection: BaseDatabaseWrapper, columns: tuple[str, ...], rows: list[dict[str, Any]]
) -> None:
    """Replace target placeholder records with the archive's real version rows.

    Source auto-increment IDs, operators, and microsecond audit times are preserved and committed
    with the restore transaction.
    """
    if len(columns) != len(_VERSION_COLUMNS) or set(columns) != _VERSION_COLUMNS:
        raise ValueError("BACKUP_COLUMNS_INCOMPATIBLE")
    if not rows or any(row.keys() != _VERSION_COLUMNS for row in rows):
        raise ValueError("BACKUP_ROW_COLUMNS_INVALID")
    sql = snapshot_insert(connection, AUDITED_TABLE, columns)
    with connection.cursor() as cursor:
        cursor.execute("DELETE FROM " + connection.ops.quote_name(AUDITED_TABLE))
        cursor.executemany(sql, [[row[field] for field in columns] for row in rows])

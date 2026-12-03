"""Read physical column values in the same MySQL backup session.

Storage identity of live artifacts and historical objects without an incarnation is preserved.
"""

from collections.abc import Generator, Mapping
from importlib import import_module
from typing import Any

from django.db.backends.base.base import BaseDatabaseWrapper


def snapshot_rows(
    connection: BaseDatabaseWrapper,
    statement: str,
    parameters: tuple[Any, ...] = (),
) -> Generator[dict[str, Any], None, None]:
    """Read row by row through the current Django session using an unbuffered cursor.

    This avoids caching an entire artifact or fact table while holding the global lock.
    """
    cursor_type = import_module("MySQLdb.cursors").SSCursor

    connection.ensure_connection()
    with connection.wrap_database_errors, connection.connection.cursor(cursor_type) as cursor:
        cursor.execute(statement, parameters)
        columns = tuple(field[0] for field in cursor.description)
        for row in cursor:
            yield dict(zip(columns, row, strict=True))


def live_s3_artifacts(connection: BaseDatabaseWrapper) -> Generator[dict[str, Any], None, None]:
    """Query only unexpired S3 objects within the database.

    Physical time columns use independent presence flags to distinguish real expiry from default
    values.
    """
    return snapshot_rows(
        connection,
        "SELECT workspace_id, sha256, size_bytes, storage_incarnation, has_storage_incarnation "
        "FROM veriq_artifacts WHERE storage_backend='S3' AND has_expired_at=0",
    )


def optional_snapshot_value(row: Mapping[str, Any], name: str) -> Any:
    """Restore optional business values using the reflected row's presence flags.

    Old S3 objects lacking a storage incarnation still use their real historical object key.
    """
    flag = "has_" + name
    if flag in row and not row[flag]:
        return None
    return row[name]


def snapshot_insert(connection: BaseDatabaseWrapper, table: str, columns: tuple[str, ...]) -> str:
    """Generate a parameterized insert from verified physical table and column names.

    Row values bind through the driver, and archived content cannot alter SQL structure.
    """
    quote = connection.ops.quote_name
    columns_sql = ", ".join(quote(column) for column in columns)
    placeholders = ", ".join("%s" for _ in columns)
    return f"INSERT INTO {quote(table)} ({columns_sql}) VALUES ({placeholders})"

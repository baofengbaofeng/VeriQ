"""在同一 MySQL 备份会话读取物理列值，保留活动制品和历史无代际对象的存储身份。"""

from collections.abc import Generator, Mapping
from importlib import import_module
from typing import Any

from django.db.backends.base.base import BaseDatabaseWrapper


def snapshot_rows(
    connection: BaseDatabaseWrapper,
    statement: str,
    parameters: tuple[Any, ...] = (),
) -> Generator[dict[str, Any], None, None]:
    """通过当前 Django 会话使用无缓冲游标逐行读取，避免在持全局锁时缓存整张制品或事实数据表。"""
    cursor_type = import_module("MySQLdb.cursors").SSCursor

    connection.ensure_connection()
    with connection.wrap_database_errors, connection.connection.cursor(cursor_type) as cursor:
        cursor.execute(statement, parameters)
        columns = tuple(field[0] for field in cursor.description)
        for row in cursor:
            yield dict(zip(columns, row, strict=True))


def live_s3_artifacts(connection: BaseDatabaseWrapper) -> Generator[dict[str, Any], None, None]:
    """在数据库内只查询未过期的 S3 对象，物理时间列通过独立存在标记区分真正到期与缺省值。"""
    return snapshot_rows(
        connection,
        "SELECT workspace_id, sha256, size_bytes, storage_incarnation, has_storage_incarnation "
        "FROM veriq_artifacts WHERE storage_backend='S3' AND has_expired_at=0",
    )


def optional_snapshot_value(row: Mapping[str, Any], name: str) -> Any:
    """按反射行的存在标记还原可选业务值，旧 S3 对象缺少存储代际时仍使用其真实历史对象键。"""
    flag = "has_" + name
    if flag in row and not row[flag]:
        return None
    return row[name]


def snapshot_insert(connection: BaseDatabaseWrapper, table: str, columns: tuple[str, ...]) -> str:
    """从已核实的物理表和列名生成参数化插入，行值通过驱动绑定，归档正文不能改变 SQL 结构。"""
    quote = connection.ops.quote_name
    columns_sql = ", ".join(quote(column) for column in columns)
    placeholders = ", ".join("%s" for _ in columns)
    return f"INSERT INTO {quote(table)} ({columns_sql}) VALUES ({placeholders})"

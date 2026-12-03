"""限制数据库验收目标和可重建的表，错误消息不包含连接凭据。"""

import json
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from django.db import connections
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.persistence.mysql_url import parse_mysql_url

if TYPE_CHECKING:
    from srv.persistence.db import Database


def _target(dsn: str) -> tuple[str, int, str]:
    """以有效的套接字地址或标准 TCP 主机、端口和库名识别测试数据库。"""
    url = parse_mysql_url(dsn)
    if socket := url.query.get("unix_socket"):
        return str(Path(socket).resolve()), 0, url.database
    host = url.host or "localhost"
    if host in {"localhost", "127.0.0.1", "::1"}:
        host = "loopback"
    return host, url.port or 3306, url.database


def assert_isolated_database(dsn: str, *, home: Path | None = None) -> None:
    """相同主机、端口、库名即视为同一数据库，不允许以更换用户名或驱动绕过隔离。"""
    target = _target(dsn)
    if target[2] != "veriq_test":
        raise RuntimeError("Database tests require the dedicated veriq_test database")
    profile = (home or Path.home()) / ".local/share/veriq-dev/veriq.json"
    if profile.exists():
        configured = json.loads(profile.read_text(encoding="utf-8"))
        # 维护机器可能还保留之前的配置文件，比较实际地址时不依赖其中记录的驱动名称。
        address = urlsplit(configured["database_url"])._replace(scheme="mysql")
        if _target(address.geturl()) == target:
            raise RuntimeError(
                "Refusing database tests: target matches the local development database"
            )


async def reset_isolated_tables(db: "Database") -> None:
    """仅重建专用库内登记过的表，遇到未知表时拒绝执行任何删除。"""
    from srv.persistence.schema_integrity import expected_tables

    assert_isolated_database(db.settings.database_url.get_secret_value())
    alias = orm_alias(db.settings)
    allowed = expected_tables() | {"django_migrations"}

    def reset() -> None:
        """在同一测试连接核对实际库名和全部表，再临时关闭本会话的外键检查来清理已登记表。"""
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute("SELECT DATABASE()")
            if cursor.fetchone() != ("veriq_test",):
                raise RuntimeError(
                    "Database tests require the dedicated veriq_test database"
                )
            cursor.execute("SHOW TABLES")
            tables = {row[0] for row in cursor.fetchall()}
            if not tables <= allowed:
                raise RuntimeError(
                    "Refusing to reset a test database with unrecognized tables"
                )
            cursor.execute("SET FOREIGN_KEY_CHECKS=0")
            try:
                for table in sorted(tables):
                    cursor.execute(f"DROP TABLE {connection.ops.quote_name(table)}")
            finally:
                cursor.execute("SET FOREIGN_KEY_CHECKS=1")

    await run_orm_connection(alias, reset)

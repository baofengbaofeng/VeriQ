"""限制数据库验收目标和可重建的表，错误消息不包含连接凭据。"""

import json
from pathlib import Path
from typing import TYPE_CHECKING

from sqlalchemy import text
from sqlalchemy.engine import URL, make_url

from veriq_server.migrations.relational_standard_0041 import current_schema_shapes

if TYPE_CHECKING:
    from veriq_server.db import Database


def _target(dsn: str | URL) -> tuple[str, int, str | None]:
    url = make_url(dsn)
    host = (url.host or "localhost").lower()
    if host in {"localhost", "127.0.0.1", "::1"}:
        host = "loopback"
    return host, url.port or 3306, url.database


def assert_isolated_database(dsn: str | URL, *, home: Path | None = None) -> None:
    """相同主机、端口、库名即视为同一数据库，不允许以更换用户名或驱动绕过隔离。"""
    target = _target(dsn)
    if target[2] != "veriq_test":
        raise RuntimeError("Database tests require the dedicated veriq_test database")
    profile = (home or Path.home()) / ".local/share/veriq-dev/veriq.json"
    if profile.exists():
        configured = json.loads(profile.read_text(encoding="utf-8"))
        if _target(configured["database_url"]) == target:
            raise RuntimeError(
                "Refusing database tests: target matches the local development database"
            )


async def reset_isolated_tables(db: "Database") -> None:
    """仅重建专用库内登记过的表，遇到未知表时拒绝执行任何删除。"""
    assert_isolated_database(db.engine.url)
    known_tables, _ = current_schema_shapes()
    async with db.engine.begin() as conn:
        tables = set((await conn.execute(text("SHOW TABLES"))).scalars())
        if not tables <= known_tables.keys():
            raise RuntimeError("Refusing to reset a test database with unrecognized tables")
        # 验收也从旧版物理外键表启动，删除前暂时关闭本连接的检查。
        await conn.execute(text("SET FOREIGN_KEY_CHECKS=0"))
        try:
            for table in sorted(tables):
                await conn.execute(text(f"DROP TABLE `{table}`"))
        finally:
            await conn.execute(text("SET FOREIGN_KEY_CHECKS=1"))

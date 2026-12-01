"""数据库测试在连接前拒绝复用本机开发配置；错误消息不包含连接凭据。"""

import json
from pathlib import Path

from sqlalchemy.engine import URL, make_url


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

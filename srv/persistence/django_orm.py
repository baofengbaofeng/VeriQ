"""维护每个安装的 Django MySQL 别名，让授权、行锁、数据库时钟与业务写入在同一个事务内读取和提交。"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime
from hashlib import sha256
from typing import Any, TYPE_CHECKING

from asgiref.sync import sync_to_async
from django.db import connections, transaction

from srv.config.django_setup import setup_django
from srv.config.settings import Settings
from srv.persistence.mysql_url import mysql_option_flag, parse_mysql_url

if TYPE_CHECKING:
    from srv.operations.models import InstallationRow


def database_utc(alias: str) -> datetime:
    """在当前连接读取微秒精度 UTC 作为期限和保留时间的比较基准，使多节点的判断不依赖各自的应用时钟。"""
    with connections[alias].cursor() as cursor:
        cursor.execute("SELECT UTC_TIMESTAMP(6)")
        row = cursor.fetchone()
    assert row is not None and isinstance(row[0], datetime)
    return row[0]


def lock_native_installation(alias: str, *, nowait: bool = False) -> InstallationRow:
    """在调用方当前事务内锁定安装单例，串行化授权变更、共享容量和操作回执，释放时点由外层事务控制。"""
    from srv.operations.models import InstallationRow

    return (
        InstallationRow.objects.using(alias)
        .select_for_update(nowait=nowait)
        .get(singleton_key=1)
    )


def orm_alias(config: Settings, *, probe_timeout: int | None = None) -> str:
    """按安装连接配置派生私有 Django 数据库别名，传递 MySQL 连接时限与 TLS 规则，拒绝无法保真的参数。"""
    setup_django()
    raw = config.database_url.get_secret_value()
    url = parse_mysql_url(raw)
    alias = "veriq_" + sha256(raw.encode()).hexdigest()
    if probe_timeout is not None:
        alias += f"_probe_{probe_timeout}"
    if alias not in connections.databases:
        query = dict(url.query)
        options: dict[str, Any] = {
            "charset": "utf8mb4",
            "init_command": "SET time_zone = '+00:00', foreign_key_checks = 1",
            "isolation_level": "repeatable read",
            "connect_timeout": 10,
        }
        socket = query.pop("unix_socket", None)
        host = socket or url.host or "127.0.0.1"
        if host == "localhost" and socket is None:
            # mysqlclient 会把 localhost 解释为本地套接字，这里保留安装连接地址的 TCP 语义。
            host = "127.0.0.1"
        for name in ("read_default_file", "read_default_group", "sql_mode"):
            if name in query:
                options[name] = query.pop(name)
        for name in ("connect_timeout", "read_timeout", "write_timeout"):
            if name in query:
                options[name] = int(str(query.pop(name)))
        if probe_timeout is not None:
            for name in ("connect_timeout", "read_timeout", "write_timeout"):
                options[name] = min(probe_timeout, options.get(name, probe_timeout))
        if "local_infile" in query:
            options["local_infile"] = mysql_option_flag(query.pop("local_infile"))
        if "client_flag" in query:
            # 调用方指定客户端标志时也要保留匹配行计数，使未改变字段值的更新仍返回匹配的行数。
            from MySQLdb.constants.CLIENT import FOUND_ROWS  # type: ignore[import-untyped]

            options["client_flag"] = int(str(query.pop("client_flag"))) | FOUND_ROWS
        tls = {}
        for name in ("ca", "capath", "cert", "key", "cipher"):
            if "ssl_" + name in query:
                tls[name] = query.pop("ssl_" + name)
        hostname = mysql_option_flag(query.pop("ssl_check_hostname", "true"))
        if tls:
            options["ssl"] = tls
            options["ssl_mode"] = (
                ("VERIFY_IDENTITY" if hostname else "VERIFY_CA")
                if "ca" in tls or "capath" in tls
                else "REQUIRED"
            )
        if not mysql_option_flag(query.pop("use_unicode", "true")):
            raise ValueError("Django MySQL requires Unicode decoding")
        query.pop("charset", None)
        query.pop("init_command", None)
        if query:
            raise ValueError("Unsupported Django MySQL connection options")
        settings = {
            "ENGINE": "srv.persistence.mysql_backend",
            "NAME": url.database,
            "USER": url.username,
            "PASSWORD": url.password,
            "HOST": host,
            "PORT": url.port or 3306,
            "OPTIONS": options,
        }
        connections.databases[alias] = connections.configure_settings(
            {"default": settings}
        )["default"]
    return alias


async def run_orm_connection[Result](
    alias: str, operation: Callable[[], Result]
) -> Result:
    """在一个工作线程持有当前安装连接，调用和清理共用该物理会话，维护及就绪操作可在其上自行划分事务。"""

    def execute() -> Result:
        try:
            return operation()
        finally:
            connections[alias].close()

    return await sync_to_async(execute, thread_sensitive=False)()


async def run_orm_transaction[Result](
    alias: str,
    operation: Callable[[], Result],
    *,
    lock_installation: bool = False,
    read_committed: bool = False,
) -> Result:
    """在异步业务的一个同步阶段内复用同一 Django 连接，事务结束后归还连接，跨域写可先取得共同安装锁。"""

    def execute() -> Result:
        if read_committed:
            with connections[alias].cursor() as cursor:
                cursor.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
        with transaction.atomic(using=alias):
            if lock_installation:
                lock_native_installation(alias)
            return operation()

    return await run_orm_connection(alias, execute)

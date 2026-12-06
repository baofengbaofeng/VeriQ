"""Maintain the Django MySQL alias for each installation so authorization, row locks, database clock.

Business writes read and commit within the same transaction.
"""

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
    """Read microsecond-precision UTC on the current connection as the comparison baseline for deadlines.

    Retention times, so multi-node decisions do not depend on each node's application clock.
    """
    with connections[alias].cursor() as cursor:
        cursor.execute("SELECT UTC_TIMESTAMP(6)")
        row = cursor.fetchone()
    assert row is not None and isinstance(row[0], datetime)
    return row[0]


def lock_native_installation(alias: str, *, nowait: bool = False) -> InstallationRow:
    """Lock the installation singleton within the caller's current transaction, serializing authorization changes.

    Shared capacity, and operation receipts; the release point is controlled by the outer transaction.
    """
    # The Django registry is initialized by orm_alias before the installation row is accessed.
    # pylint: disable-next=import-outside-toplevel
    from srv.operations.models import InstallationRow

    return (
        InstallationRow.objects.using(alias).select_for_update(nowait=nowait).get(singleton_key=1)
    )


def orm_alias(config: Settings, *, probe_timeout: int | None = None) -> str:
    """Derive a private Django database alias from the installation connection configuration.

    Passing MySQL connection timeouts and TLS rules, and rejecting parameters that cannot be faithfully preserved.
    """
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
            # mysqlclient interprets localhost as a local socket; preserve the TCP semantics of the installation
            # connection address here.
            host = "127.0.0.1"
        _apply_driver_options(query, options, probe_timeout)
        _apply_tls_options(query, options)
        settings = {
            "ENGINE": "srv.persistence.mysql_backend",
            "NAME": url.database,
            "USER": url.username,
            "PASSWORD": url.password,
            "HOST": host,
            "PORT": url.port or 3306,
            "OPTIONS": options,
        }
        connections.databases[alias] = connections.configure_settings({"default": settings})[
            "default"
        ]
    return alias


def _apply_driver_options(
    query: dict[str, str], options: dict[str, Any], probe_timeout: int | None
) -> None:
    """Consume the driver configuration and clamp probe timeouts on the independent connection."""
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
        # When the caller specifies client flags, also preserve matched-row counting so updates that do not change
        # field values still return the matched row count.
        # The optional mysqlclient library is required only for an actual MySQL connection.
        # pylint: disable-next=import-outside-toplevel
        from MySQLdb.constants.CLIENT import FOUND_ROWS  # type: ignore[import-untyped]

        options["client_flag"] = int(str(query.pop("client_flag"))) | FOUND_ROWS


def _apply_tls_options(query: dict[str, str], options: dict[str, Any]) -> None:
    """Apply TLS and encoding rules before rejecting options the driver adapter cannot preserve."""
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


async def run_orm_connection[Result](alias: str, operation: Callable[[], Result]) -> Result:
    """Hold the current installation connection in a worker thread; the call.

    Cleanup share the same physical session, and maintenance and readiness operations can divide transactions on it.
    """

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
    """Reuse the same Django connection within one synchronous phase of an asynchronous business operation.

    Return it when the transaction ends; cross-domain writes may first acquire the common installation lock.
    """

    def execute() -> Result:
        if read_committed:
            with connections[alias].cursor() as cursor:
                cursor.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
        with transaction.atomic(using=alias):
            if lock_installation:
                lock_native_installation(alias)
            return operation()

    return await run_orm_connection(alias, execute)

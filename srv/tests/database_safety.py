"""Restrict database acceptance targets and rebuildable tables; error messages contain no connection credentials."""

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
    """Identify the test database by a valid socket address or the standard TCP host, port, and name."""
    url = parse_mysql_url(dsn)
    if socket := url.query.get("unix_socket"):
        return str(Path(socket).resolve()), 0, url.database
    host = url.host or "localhost"
    if host in {"localhost", "127.0.0.1", "::1"}:
        host = "loopback"
    return host, url.port or 3306, url.database


def assert_isolated_database(dsn: str, *, home: Path | None = None) -> None:
    """Treat the same host, port, and database name as the same database.

    Changing the username or driver must not bypass isolation.
    """
    target = _target(dsn)
    if target[2] != "veriq_test":
        raise RuntimeError("Database tests require the dedicated veriq_test database")
    profile = (home or Path.home()) / ".local/share/veriq-dev/veriq.json"
    if profile.exists():
        configured = json.loads(profile.read_text(encoding="utf-8"))
        # The maintenance machine may still keep an earlier configuration file, so comparing actual
        # addresses does not rely on the driver name recorded there.
        address = urlsplit(configured["database_url"])._replace(scheme="mysql")
        if _target(address.geturl()) == target:
            raise RuntimeError(
                "Refusing database tests: target matches the local development database"
            )


async def reset_isolated_tables(db: "Database") -> None:
    """Rebuild only the tables registered in the dedicated database.

    Refuse any deletion when an unknown table is found.
    """
    from srv.persistence.schema_integrity import expected_tables

    assert_isolated_database(db.settings.database_url.get_secret_value())
    alias = orm_alias(db.settings)
    allowed = expected_tables() | {"django_migrations"}

    def reset() -> None:
        """Verify the actual database name and all tables on the same test connection.

        Then temporarily disable this session's foreign key checks to clean the registered tables.
        """
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute("SELECT DATABASE()")
            if cursor.fetchone() != ("veriq_test",):
                raise RuntimeError("Database tests require the dedicated veriq_test database")
            cursor.execute("SHOW TABLES")
            tables = {row[0] for row in cursor.fetchall()}
            if not tables <= allowed:
                raise RuntimeError("Refusing to reset a test database with unrecognized tables")
            cursor.execute("SET FOREIGN_KEY_CHECKS=0")
            try:
                for table in sorted(tables):
                    cursor.execute(f"DROP TABLE {connection.ops.quote_name(table)}")
            finally:
                cursor.execute("SET FOREIGN_KEY_CHECKS=1")

    await run_orm_connection(alias, reset)


# Each process owns its own dedicated test database. Only ordinary HTTP tests may reuse the
# pristine DDL captured immediately after a real migration, before any account or secret exists.
# The migration, interruption and recovery suites always start with their original fixtures.
_site_templates: dict[str, tuple[list[str], list[tuple[str, tuple]]]] = {}


async def prepare_site_database(db: "Database") -> None:
    """Recreate a clean HTTP site with verified MySQL definitions and the initial seed rows."""
    import os

    from srv.migrations.mysql_initial import initial_inventory, initial_trigger_statements
    from srv.persistence.migrate import migrate
    from srv.persistence.schema_integrity import (
        expected_tables,
        inspect_schema_integrity,
        installed_heads,
    )

    await reset_isolated_tables(db)
    if os.environ.get("VERIQ_TEST_SITE_TEMPLATE") != "1":
        await migrate(db.settings)
        return

    alias = orm_alias(db.settings)
    connection_tables = sorted(expected_tables() | {"django_migrations"})
    template = _site_templates.get(alias)
    if template is None:
        await migrate(db.settings)

    def prepare() -> None:
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute("SELECT DATABASE()")
            if cursor.fetchone() != ("veriq_test",):
                raise RuntimeError("Unexpected test database")
            if template is None:
                definitions = []
                seeds = []
                for table in connection_tables:
                    quoted = connection.ops.quote_name(table)
                    cursor.execute(f"SHOW CREATE TABLE {quoted}")
                    definitions.append(cursor.fetchone()[1])
                    cursor.execute(f"SELECT * FROM {quoted}")
                    for row in cursor.fetchall():
                        if table not in {
                            "django_migrations",
                            "veriq_schema_version",
                            "veriq_installation",
                        }:
                            raise RuntimeError("Unexpected business rows after migration")
                        params = ", ".join(["%s"] * len(row))
                        seeds.append((f"INSERT INTO {quoted} VALUES ({params})", row))
                _site_templates[alias] = definitions, seeds
                return

            cursor.execute("SHOW TABLES")
            if cursor.fetchall():
                raise RuntimeError("Test template requires an empty schema")
            inventory = initial_inventory()
            cursor.execute("SELECT @@SESSION.sql_mode, @@SESSION.collation_connection")
            mode, collation = cursor.fetchone()
            definitions, seeds = template
            try:
                cursor.execute(
                    "SET SESSION sql_mode=%s, collation_connection=%s",
                    (inventory["sql_mode"], inventory["collation_connection"]),
                )
                cursor.execute("SET SESSION FOREIGN_KEY_CHECKS=0")
                try:
                    for definition in definitions:
                        cursor.execute(definition)
                finally:
                    cursor.execute("SET SESSION FOREIGN_KEY_CHECKS=1")
                for statement in initial_trigger_statements().values():
                    cursor.execute(statement)
                for statement, params in seeds:
                    cursor.execute(statement, params)
            finally:
                cursor.execute(
                    "SET SESSION sql_mode=%s, collation_connection=%s", (mode, collation)
                )
        issues = inspect_schema_integrity(connection)
        if issues or not installed_heads(connection):
            raise RuntimeError(f"Invalid restored site template: {issues}")

    await run_orm_connection(alias, prepare)

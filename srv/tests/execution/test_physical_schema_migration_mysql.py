"""Use an independent MySQL session to verify Django initialization, recovery after a commit-boundary interruption.

Rejection of structures of unknown origin.
"""

from django.db import connections
from django.db.backends.utils import CursorWrapper
from django.db.migrations.recorder import MigrationRecorder
import pytest

from srv.migrations import bootstrap
from srv.migrations.mysql_initial import (
    APP_LABEL,
    INITIAL_NAME,
    INITIALIZING,
    initial_table_statements,
)
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.persistence.migrate import migrate
from srv.persistence.schema_integrity import (
    inspect_schema_integrity,
    installed_heads,
    packaged_heads,
)


@pytest.mark.parametrize("checkpoint", ["table", "trigger", "seeds", "recorded"])
async def test_interrupted_django_initialization_resumes(
    migration_settings, monkeypatch, checkpoint
):
    """Simulate four boundaries: tables and triggers implicitly committed, seed transaction rolled back.

    The Django head committed; another real connection observes recovery.
    """
    alias = orm_alias(migration_settings)
    execute = CursorWrapper.execute
    seed = bootstrap._seed
    record_applied = MigrationRecorder.record_applied
    first_table = next(iter(initial_table_statements()))

    def interrupt_ddl(cursor, sql, params=None):
        result = execute(cursor, sql, params)
        if (checkpoint == "table" and sql.startswith(f"CREATE TABLE `{first_table}`")) or (
            checkpoint == "trigger" and sql.startswith("CREATE TRIGGER ")
        ):
            raise RuntimeError("simulated install interruption")
        return result

    def interrupt_seed(cursor):
        seed(cursor)
        raise RuntimeError("simulated install interruption")

    def interrupt_recorded(recorder, app, name):
        record_applied(recorder, app, name)
        if (app, name) == (APP_LABEL, INITIAL_NAME):
            raise RuntimeError("simulated install interruption")

    with monkeypatch.context() as patch:
        if checkpoint in {"table", "trigger"}:
            patch.setattr(CursorWrapper, "execute", interrupt_ddl)
        elif checkpoint == "seeds":
            patch.setattr(bootstrap, "_seed", interrupt_seed)
        else:
            patch.setattr(MigrationRecorder, "record_applied", interrupt_recorded)
        with pytest.raises(RuntimeError, match="simulated install interruption"):
            await migrate(migration_settings)

    def verify_pending() -> None:
        connection = connections[alias]
        assert not installed_heads(connection)
        with connection.cursor() as cursor:
            cursor.execute("SELECT name FROM django_migrations ORDER BY name")
            expected = (
                ((INITIAL_NAME,), (INITIALIZING,))
                if checkpoint == "recorded"
                else ((INITIALIZING,),)
            )
            assert cursor.fetchall() == expected
            if checkpoint == "seeds":
                cursor.execute("SELECT id FROM veriq_installation")
                assert cursor.fetchall() == ()

    await run_orm_connection(alias, verify_pending)
    await migrate(migration_settings)

    def verify_complete() -> None:
        connection = connections[alias]
        assert installed_heads(connection) == packaged_heads()
        assert not inspect_schema_integrity(connection)
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT id, singleton_key, initialized, created_by FROM veriq_installation"
            )
            assert cursor.fetchone() == (10000, 1, 0, "SYSTEM:DJANGO")
            cursor.execute("SELECT id, version_num, created_by FROM veriq_schema_version")
            assert cursor.fetchone() == (10000, packaged_heads()[0], "SYSTEM:DJANGO")

    await run_orm_connection(alias, verify_complete)


async def test_exact_existing_table_without_initialization_marker_is_rejected(migration_settings):
    """Even if an existing table exactly matches the release definition.

    Only an interrupted table whose ownership is proven by a persisted initialization marker may enter resumption.
    """
    alias = orm_alias(migration_settings)
    table = next(iter(initial_table_statements().values()))

    def place_table() -> None:
        with connections[alias].cursor() as cursor:
            cursor.execute("SET FOREIGN_KEY_CHECKS=0")
            try:
                cursor.execute(table)
            finally:
                cursor.execute("SET FOREIGN_KEY_CHECKS=1")

    await run_orm_connection(alias, place_table)
    with pytest.raises(RuntimeError, match="MIGRATION_UNMARKED_SCHEMA"):
        await migrate(migration_settings)

    def verify() -> None:
        with connections[alias].cursor() as cursor:
            cursor.execute("SHOW TABLES")
            assert len(cursor.fetchall()) == 1

    await run_orm_connection(alias, verify)


async def test_mutated_current_table_is_rejected_even_when_already_applied(migrated_settings):
    """Change a frozen comment in this actual test database.

    Verifying that a valid migration record cannot mask real physical-structure drift.
    """
    alias = orm_alias(migrated_settings)

    def alter() -> None:
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute("ALTER TABLE veriq_workspaces COMMENT='Unexpected ownership'")
        assert any(
            issue.table == "veriq_workspaces" and issue.column == "physical_definition"
            for issue in inspect_schema_integrity(connection)
        )
        assert installed_heads(connection) == packaged_heads()

    await run_orm_connection(alias, alter)
    with pytest.raises(RuntimeError, match="MIGRATION_SCHEMA_DRIFT"):
        await migrate(migrated_settings)

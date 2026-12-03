"""Execute Django's first MySQL physical migration, commit table and trigger creation one by one.

Safely resume a confirmed initialization prefix.
"""

from dataclasses import dataclass
from typing import TYPE_CHECKING

from django.db import transaction

from srv.migrations.mysql_initial import (
    APP_LABEL,
    AUDITED_TABLE,
    INITIAL_HEAD,
    INITIAL_ID,
    INITIALIZING,
    RECORDER_TABLE,
    SCHEMA_ACTOR,
    initial_inventory,
    initial_table_statements,
    initial_trigger_statements,
)
from srv.persistence.schema_inspection import read_signatures, read_trigger_signatures
from srv.persistence.schema_integrity import recorder_rows, schema_session_violations

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor
    from django.db.backends.utils import CursorWrapper

_INSTALLATION = "veriq_installation"
_SEED = (INITIAL_ID, 1, 0, "", "", 0, 0, 0, SCHEMA_ACTOR, SCHEMA_ACTOR)
_AUDIT = (INITIAL_ID, INITIAL_HEAD, 0, SCHEMA_ACTOR, SCHEMA_ACTOR)


@dataclass(frozen=True)
class InitialProgress:
    """Record the verified first-installation progress.

    Only a fully matched SQL prefix may re-enter the same Django migration.
    """

    tables: int
    triggers: int
    seeded: bool


def _prefix_length(expected: tuple[str, ...], actual: set[str]) -> int:
    """Accept only a complete prefix from the first item in the release installation order.

    Rejecting initialization states with missing intermediate steps or pre-created later tables.
    """
    if set(expected[: len(actual)]) != actual:
        raise RuntimeError("MIGRATION_UNRECOGNIZED_PREFIX")
    return len(actual)


def _seed_state(cursor: "CursorWrapper", tables: set[str], complete: bool) -> bool:
    """Interrupted recovery accepts only unused tables and the two seed rows from a single commit.

    Any business data rejects disabling foreign key checks.
    """
    for table in tables - {_INSTALLATION, AUDITED_TABLE}:
        cursor.execute(f"SELECT 1 FROM `{table}` LIMIT 1")
        if cursor.fetchone() is not None:
            raise RuntimeError("MIGRATION_PENDING_SCHEMA_HAS_DATA")
    installation = ()
    if _INSTALLATION in tables:
        cursor.execute(
            f"SELECT id, singleton_key, initialized, setup_secret_hash, file_volume_id, "
            "has_setup_secret_hash, has_file_volume_id, deleted, created_by, updated_by "
            f"FROM `{_INSTALLATION}` LIMIT 2"
        )
        installation = tuple(cursor.fetchall())
    audited = ()
    if AUDITED_TABLE in tables:
        cursor.execute(
            f"SELECT id, version_num, deleted, created_by, updated_by FROM `{AUDITED_TABLE}` LIMIT 2"
        )
        audited = tuple(cursor.fetchall())
    if not installation and not audited:
        return False
    if complete and installation == (_SEED,) and audited == (_AUDIT,):
        return True
    raise RuntimeError("MIGRATION_PENDING_SCHEMA_HAS_DATA")


def _inspect_progress(cursor: "CursorWrapper") -> InitialProgress:
    """Rebuild progress from physical table and trigger signatures and committed seed rows.

    Perform no table changes before all checks pass.
    """
    if recorder_rows(cursor) != ((APP_LABEL, INITIALIZING),) or schema_session_violations(cursor):
        raise RuntimeError("MIGRATION_INITIALIZATION_UNCONFIRMED")
    inventory = initial_inventory()
    tables = read_signatures(cursor)
    for table, signature in tables.items():
        if inventory["tables"].get(table) != signature:
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
    triggers = read_trigger_signatures(cursor)
    for name, definition in triggers.items():
        if inventory["triggers"].get(name) != definition:
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
    application_tables = set(tables) - {RECORDER_TABLE}
    table_ddl = initial_table_statements()
    trigger_ddl = initial_trigger_statements()
    if table_ddl.keys() != inventory["tables"].keys() - {RECORDER_TABLE} or (
        trigger_ddl.keys() != inventory["triggers"].keys()
    ):
        raise RuntimeError("MIGRATION_ASSET_INVALID")
    table_count = _prefix_length(tuple(table_ddl), application_tables)
    trigger_count = _prefix_length(tuple(trigger_ddl), set(triggers))
    if trigger_count and table_count != len(table_ddl):
        raise RuntimeError("MIGRATION_UNRECOGNIZED_PREFIX")
    seeded = _seed_state(cursor, application_tables, trigger_count == len(trigger_ddl))
    return InitialProgress(table_count, trigger_count, seeded)


def _create_missing(cursor: "CursorWrapper", progress: InitialProgress) -> None:
    """Create tables and triggers that do not yet exist within a single migration session.

    Always restoring foreign key checks and the original SQL execution environment before continuing.
    """
    inventory = initial_inventory()
    tables = tuple(initial_table_statements().values())[progress.tables :]
    triggers = tuple(initial_trigger_statements().values())[progress.triggers :]
    cursor.execute("SELECT @@SESSION.sql_mode, @@SESSION.collation_connection")
    sql_mode, collation = cursor.fetchone()
    cursor.execute(
        "SET SESSION sql_mode=%s, collation_connection=%s",
        (inventory["sql_mode"], inventory["collation_connection"]),
    )
    try:
        if tables:
            # MySQL's native composite foreign keys allow cyclic references, so only an installation without business
            # data may create the complete definition in batches.
            cursor.execute("SET SESSION FOREIGN_KEY_CHECKS=0")
            try:
                for statement in tables:
                    cursor.execute(statement)
            finally:
                cursor.execute("SET SESSION FOREIGN_KEY_CHECKS=1")
        for statement in triggers:
            cursor.execute(statement)
    finally:
        cursor.execute("SET SESSION sql_mode=%s, collation_connection=%s", (sql_mode, collation))


def _seed(cursor: "CursorWrapper") -> None:
    """Write the installation singleton and audit record with fixed first row numbers in one transaction, so rollback.

    Retry do not change identity due to preallocated auto-increment numbers.
    """
    cursor.execute(
        f"INSERT INTO `{_INSTALLATION}` (id, singleton_key, created_by, updated_by) "
        "VALUES (%s, 1, %s, %s)",
        (INITIAL_ID, SCHEMA_ACTOR, SCHEMA_ACTOR),
    )
    cursor.execute(
        f"INSERT INTO `{AUDITED_TABLE}` (id, version_num) VALUES (%s, %s)",
        (INITIAL_ID, INITIAL_HEAD),
    )


def install_mysql_schema(_models: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Run Django's forward migration only under the protection of an explicit named lock.

    Persisted installation records; faking a completed installation is forbidden.
    """
    connection = schema_editor.connection
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT IS_USED_LOCK(CONCAT('veriq_migrate_', LEFT(SHA2(DATABASE(),256),48))) "
            "<=> CONNECTION_ID()"
        )
        if cursor.fetchone() != (1,):
            raise RuntimeError("MIGRATION_LOCK_REQUIRED")
        progress = _inspect_progress(cursor)
        _create_missing(cursor, progress)
        if not progress.seeded:
            with transaction.atomic(using=connection.alias):
                _seed(cursor)
        if not _inspect_progress(cursor).seeded:
            raise RuntimeError("MIGRATION_INITIALIZATION_UNCONFIRMED")

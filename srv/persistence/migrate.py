"""Hold a database-level named lock on the same physical MySQL connection.

Let Django perform structural migrations, and confirm the dual-version records.
"""

import asyncio
from contextlib import suppress
from dataclasses import dataclass
from hashlib import sha256
from threading import Event
from typing import TYPE_CHECKING

from django.db import connections
from django.db.migrations.executor import MigrationExecutor
from django.db.migrations.recorder import MigrationRecorder

from srv.config.settings import Settings
from srv.migrations.attachment_originals import ORIGINALS_PENDING, REQUIREMENT_ATTACHMENTS
from srv.migrations.database_evidence import DATABASE_EVIDENCE_PENDING
from srv.migrations.mysql_initial import (
    APP_LABEL,
    INITIAL_HEAD,
    INITIAL_NAME,
    INITIALIZING,
    RECORDER_TABLE,
    initial_inventory,
)
from srv.migrations.release_manifest import ADDITIONS, RELEASE_HEAD, RELEASE_HISTORY, SchemaAddition
from srv.migrations.requirement_batch_originals import BATCH_NAME, BATCH_PENDING, BATCH_SIGNATURE
from srv.migrations.requirement_documents import REQUIREMENTS_TABLE
from srv.migrations.requirement_revision_title import TITLE_NAME, TITLE_PENDING, TITLE_SIGNATURE
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.persistence.schema_inspection import read_signatures, read_trigger_signatures
from srv.persistence.schema_integrity import (
    audited_rows,
    inspect_schema_integrity,
    installed_heads,
    packaged_heads,
    recorder_rows,
    schema_session_violations,
)

if TYPE_CHECKING:
    from django.db.backends.base.base import BaseDatabaseWrapper
    from django.db.backends.utils import CursorWrapper


def _migration_lock_name(database: object) -> str:
    """Derive the named lock shared by migration.

    Restore from the logical database name selected on the current connection, keeping independent processes of the same
    installation mutually exclusive.
    """
    if not isinstance(database, str) or not database:
        raise RuntimeError("MIGRATION_SCHEMA_UNKNOWN")
    return "veriq_migrate_" + sha256(database.encode("utf-8")).hexdigest()[:48]


def _migrate_initial(connection: "BaseDatabaseWrapper") -> None:
    """Distinguish an empty database, a trusted installation prefix, and an applied version.

    Rejecting unmarked existing tables, duplicate records, or physical structure drift.
    """
    initial = (APP_LABEL, INITIAL_NAME)
    marker = (APP_LABEL, INITIALIZING)
    with connection.cursor() as cursor:
        if schema_session_violations(cursor):
            raise RuntimeError("MIGRATION_SESSION_UNSAFE")
        current = read_signatures(cursor)
        frozen = initial_inventory()["tables"]
        if any(frozen.get(name) != signature for name, signature in current.items()):
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        records = recorder_rows(cursor) if RECORDER_TABLE in current else ()
        if not records and (current.keys() - {RECORDER_TABLE} or read_trigger_signatures(cursor)):
            raise RuntimeError("MIGRATION_UNMARKED_SCHEMA")
        if records not in ((), (marker,), (initial,), (initial, marker)):
            raise RuntimeError("MIGRATION_RECORDER_DRIFT")

    framework = MigrationRecorder(connection)
    if initial not in records:
        if marker not in records:
            framework.record_applied(*marker)
        MigrationExecutor(connection).migrate([initial])

    if inspect_schema_integrity(connection, release_prefix=0):
        raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
    with connection.cursor() as cursor:
        records = recorder_rows(cursor)
        if records not in ((initial,), (initial, marker)) or audited_rows(cursor) != (
            (INITIAL_HEAD, 0),
        ):
            raise RuntimeError("MIGRATION_RECORDER_DRIFT")
    if marker in records:
        framework.record_unapplied(*marker)


@dataclass(frozen=True)
class _AdditionStatus:
    """Hold the validated prefix and maintenance action observed by one migration connection."""

    installed: int
    prefix: int
    markers: tuple[tuple[str, str], ...]
    deleting_marker: bool


def _pending_tables(
    cursor: "CursorWrapper",
    target: SchemaAddition,
    markers: tuple[tuple[str, str], ...],
    audit: tuple[tuple[str, int], ...],
    active_head: tuple[tuple[str, int], ...],
) -> int:
    """Return the empty table prefix committed before the current additive step finished."""
    marker = (APP_LABEL, target.pending)
    if markers and markers != (marker,):
        raise RuntimeError("MIGRATION_RECORDER_DRIFT")
    signatures = read_signatures(cursor)
    present = signatures.keys() & target.tables.keys()
    if present != set(tuple(target.tables)[: len(present)]):
        raise RuntimeError("MIGRATION_UNRECOGNIZED_PREFIX")
    if present and not markers:
        raise RuntimeError("MIGRATION_UNMARKED_SCHEMA")
    audit_complete = (
        len(present) == len(target.tables)
        and markers
        and audit == ((f"{APP_LABEL}.{target.name}", 0),)
    )
    if audit_complete:
        altered_shapes = {
            BATCH_NAME: (REQUIREMENT_ATTACHMENTS, BATCH_SIGNATURE),
            TITLE_NAME: (REQUIREMENTS_TABLE, TITLE_SIGNATURE),
        }
        if target.name in altered_shapes:
            table, expected = altered_shapes[target.name]
            if signatures.get(table) != expected:
                raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
    if audit != active_head and not audit_complete:
        raise RuntimeError("MIGRATION_RECORDER_DRIFT")
    for table in present:
        cursor.execute(f"SELECT 1 FROM `{table}` LIMIT 1")
        if cursor.fetchone() is not None:
            raise RuntimeError("MIGRATION_PENDING_SCHEMA_HAS_DATA")

    return len(present)


def _read_addition_status(cursor: "CursorWrapper") -> _AdditionStatus:
    """Reconcile Django and audit markers with the recognized partial schema."""
    saved = recorder_rows(cursor)
    applied = tuple(row for row in saved if row in RELEASE_HISTORY)
    markers = tuple(row for row in saved if row not in RELEASE_HISTORY)
    if not applied or applied != RELEASE_HISTORY[: len(applied)] or len(markers) > 1:
        raise RuntimeError("MIGRATION_RECORDER_DRIFT")
    installed = len(applied) - 1
    prior = ADDITIONS[:installed]
    prefix = sum(len(step.tables) for step in prior)
    active_head = ((f"{APP_LABEL}.{applied[-1][1]}", 0),)
    audit = audited_rows(cursor)
    deleting_marker = bool(prior and markers == ((APP_LABEL, prior[-1].pending),))
    if deleting_marker or installed == len(ADDITIONS):
        if audit != active_head or (markers and not deleting_marker):
            raise RuntimeError("MIGRATION_RECORDER_DRIFT")
    else:
        prefix += _pending_tables(cursor, ADDITIONS[installed], markers, audit, active_head)
    return _AdditionStatus(installed, prefix, markers, deleting_marker)


def _advance_addition(connection: "BaseDatabaseWrapper") -> bool:
    """Advance one verified release step or clean up its committed pending marker."""
    with connection.cursor() as cursor:
        status = _read_addition_status(cursor)
    if inspect_schema_integrity(
        connection,
        release_prefix=status.prefix,
        batch_installed=(APP_LABEL, BATCH_NAME) in RELEASE_HISTORY[: status.installed + 1],
        batch_alter_pending=status.markers == ((APP_LABEL, BATCH_PENDING),),
        title_installed=(APP_LABEL, TITLE_NAME) in RELEASE_HISTORY[: status.installed + 1],
        title_alter_pending=status.markers == ((APP_LABEL, TITLE_PENDING),),
        originals_alter_pending=status.markers == ((APP_LABEL, ORIGINALS_PENDING),),
        connection_alter_pending=status.markers == ((APP_LABEL, DATABASE_EVIDENCE_PENDING),),
    ):
        raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
    recorder = MigrationRecorder(connection)
    if status.deleting_marker:
        recorder.record_unapplied(*status.markers[0])
        return True
    if status.installed == len(ADDITIONS):
        if installed_heads(connection) != (RELEASE_HEAD,):
            raise RuntimeError("MIGRATION_RECORDER_DRIFT")
        return False
    step = ADDITIONS[status.installed]
    if not status.markers:
        recorder.record_applied(APP_LABEL, step.pending)
    MigrationExecutor(connection).migrate([(APP_LABEL, step.name)])
    return True


def _migrate_release(connection: "BaseDatabaseWrapper") -> None:
    """Finish initialization and advance additive migrations in release order."""
    if packaged_heads() != (RELEASE_HEAD,):
        raise RuntimeError("MIGRATION_PACKAGED_HEAD_UNEXPECTED")
    initial = (APP_LABEL, INITIAL_NAME)
    with connection.cursor() as cursor:
        current = read_signatures(cursor)
        records = recorder_rows(cursor) if RECORDER_TABLE in current else ()
    if initial not in records or (APP_LABEL, INITIALIZING) in records:
        _migrate_initial(connection)
    for _ in range(len(ADDITIONS) * 2 + 1):
        if not _advance_addition(connection):
            return
    raise RuntimeError("MIGRATION_RECORDER_DRIFT")


def _release_lock(connection: "BaseDatabaseWrapper", name: str, owner: int, driver: object) -> None:
    """Only the original physical MySQL connection may release the lock after confirming the connection ID.

    A driver reconnect or invalidation is treated as unconfirmed.
    """
    if connection.connection is not driver:
        raise RuntimeError("MIGRATION_LOCK_RELEASE_UNCONFIRMED")
    with connection.cursor() as cursor:
        cursor.execute("SELECT CONNECTION_ID()")
        if cursor.fetchone() != (owner,):
            raise RuntimeError("MIGRATION_LOCK_RELEASE_UNCONFIRMED")
        cursor.execute("SELECT RELEASE_LOCK(%s)", (name,))
        if cursor.fetchone() != (1,):
            raise RuntimeError("MIGRATION_LOCK_RELEASE_UNCONFIRMED")


def _run_migration(alias: str, timeout: int, stopped: Event) -> None:
    """Hold the database-level named lock; cancellation during the wait abandons the migration.

    The primary exception after acquiring the lock takes precedence over attached cleanup failures.
    """
    connection = connections[alias]
    with connection.cursor() as cursor:
        cursor.execute("SELECT VERSION(), DATABASE(), CONNECTION_ID()")
        version, database, owner = cursor.fetchone()
        if not str(version).startswith("8.4.") or "mariadb" in str(version).lower():
            raise ValueError("VeriQ requires MySQL 8.4")
        name = _migration_lock_name(database)
        driver = connection.connection
        try:
            cursor.execute("SELECT GET_LOCK(%s, %s)", (name, timeout))
            acquired = cursor.fetchone()
        except Exception:
            # When the acquisition result is unknown, the outer layer closes the same dedicated connection to release a
            # possibly held lock; a new session's state cannot prove whether the original lock was acquired.
            raise RuntimeError("MIGRATION_LOCK_ACQUIRE_UNCONFIRMED") from None
    if acquired == (0,):
        raise RuntimeError("MIGRATION_LOCK_BUSY")
    if acquired != (1,):
        raise RuntimeError("MIGRATION_LOCK_ACQUIRE_UNCONFIRMED")

    try:
        if not stopped.is_set():
            _migrate_release(connection)
    except BaseException as error:
        released = False
        with suppress(BaseException):
            _release_lock(connection, name, owner, driver)
            released = True
        if not released:
            error.add_note("MIGRATION_LOCK_RELEASE_UNCONFIRMED")
        raise
    try:
        _release_lock(connection, name, owner, driver)
    except Exception:
        raise RuntimeError("MIGRATION_LOCK_RELEASE_UNCONFIRMED") from None


async def migrate(settings: Settings, *, lock_timeout_seconds: int = 60) -> None:
    """Wait for the MySQL installation lock on a dedicated Django connection in an independent thread.

    Report completion only after applying and verifying the actual migration.
    """
    if (
        not isinstance(lock_timeout_seconds, int)
        or isinstance(lock_timeout_seconds, bool)
        or not 0 <= lock_timeout_seconds <= 60
    ):
        raise ValueError("MIGRATION_LOCK_TIMEOUT_INVALID")
    alias = orm_alias(settings)
    stopped = Event()
    worker = asyncio.create_task(
        run_orm_connection(alias, lambda: _run_migration(alias, lock_timeout_seconds, stopped))
    )
    try:
        await asyncio.shield(worker)
    except asyncio.CancelledError as cancellation:
        stopped.set()
        (outcome,) = await asyncio.shield(asyncio.gather(worker, return_exceptions=True))
        if isinstance(outcome, Exception):
            cancellation.add_note("MIGRATION_CANCELLED_WORKER_FAILED")
        raise

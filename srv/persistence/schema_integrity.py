"""Check real MySQL tables, native foreign keys, derived triggers.

The two migration-head records against the release package's frozen structure.
"""

from collections.abc import Collection
from functools import cache
from itertools import islice
from typing import TypedDict, Unpack, TYPE_CHECKING

from django.db.migrations.loader import MigrationLoader

from srv.config.django_setup import setup_django
from srv.migrations.attachment_originals import (
    AGENT_ATTACHMENTS,
    DEFECT_STORAGE_SIGNATURE,
    ORIGINALS_RESTORE_SIGNATURES,
    REQUIREMENT_ATTACHMENTS,
)
from srv.migrations.database_evidence import DATABASE_CONNECTION_SIGNATURE, DATABASE_EVIDENCE
from srv.migrations.defect_attachments import DEFECT_ATTACHMENTS
from srv.migrations.evidence_connections import WORKSPACE_EVIDENCE_CONNECTIONS
from srv.migrations.mysql_initial import (
    APP_LABEL,
    AUDITED_TABLE,
    RECORDER_TABLE,
    RESTORE_REFERENCE_VARIABLE,
    initial_inventory,
)
from srv.migrations.release_manifest import (
    ADDITIONAL_TABLES,
    MANUAL_AUTO_INCREMENT_SIGNATURES,
    RELEASE_HISTORY,
)
from srv.migrations.requirement_batch_originals import BATCH_SIGNATURE
from srv.migrations.requirement_documents import REQUIREMENTS_TABLE
from srv.migrations.requirement_parsing import PARSING, PARSING_RESTORED_SIGNATURE
from srv.migrations.requirement_revision_title import TITLE_SIGNATURE
from srv.persistence.schema_inspection import (
    SchemaViolation,
    read_signatures,
    read_trigger_signatures,
)

if TYPE_CHECKING:
    from django.db.backends.base.base import BaseDatabaseWrapper
    from django.db.backends.utils import CursorWrapper


@cache
def expected_tables() -> frozenset[str]:
    """Return the complete physical table names managed and backed up, including the application migration audit table.

    The internal Django framework recorder is checked separately.
    """
    return (frozenset(initial_inventory()["tables"]) - {RECORDER_TABLE}) | frozenset(
        ADDITIONAL_TABLES
    )


@cache
def witness_tables() -> frozenset[str]:
    """Return the frozen optional-relation witness table names.

    Restore uses them to distinguish original business rows from derived relation rows rebuilt by triggers and verified
    separately.
    """
    return frozenset(initial_inventory()["witnesses"])


@cache
def packaged_heads() -> tuple[str, ...]:
    """Read the current leaf nodes of the release package from the registered Django migration graph.

    Obtaining native migration heads without a database.
    """
    setup_django()
    graph = MigrationLoader(None).graph
    return tuple(f"{app}.{name}" for app, name in graph.leaf_nodes(APP_LABEL))


def recorder_rows(cursor: "CursorWrapper") -> tuple[tuple[str, str], ...]:
    """Read the migrations Django has recorded from the same MySQL session.

    Preserving duplicate rows for readiness checks or initialization rejection.
    """
    cursor.execute(f"SELECT app, name FROM `{RECORDER_TABLE}` ORDER BY app, name")
    return tuple(cursor.fetchall())


def audited_rows(cursor: "CursorWrapper") -> tuple[tuple[str, int], ...]:
    """Read release versions and logical deletion flags, preserving duplicate rows.

    Logically deleted entries for readiness and restore so real migration-record drift can be checked.
    """
    cursor.execute(f"SELECT version_num, deleted FROM `{AUDITED_TABLE}` ORDER BY version_num")
    return tuple(cursor.fetchall())


def installed_heads(connection: "BaseDatabaseWrapper") -> tuple[str, ...]:
    """Return the complete migration heads only when both framework.

    Application audit records equal the current release heads; missing tables and incomplete installations return an
    empty tuple.
    """
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE() "
            "AND table_type='BASE TABLE' AND table_name IN (%s, %s)",
            (RECORDER_TABLE, AUDITED_TABLE),
        )
        if len(cursor.fetchall()) != 2:
            return ()
        applied = recorder_rows(cursor)
        audited = audited_rows(cursor)
    expected = packaged_heads()
    return (
        expected
        if applied == RELEASE_HISTORY and audited == tuple((head, 0) for head in expected)
        else ()
    )


def schema_session_violations(cursor: "CursorWrapper") -> set[SchemaViolation]:
    """Check the current maintenance session's foreign-key and check-constraint gates, restore-privilege switch.

    The database default collation that derived relations depend on.
    """
    cursor.execute(
        f"SELECT @@SESSION.foreign_key_checks, COALESCE({RESTORE_REFERENCE_VARIABLE}, 0), "
        "(SELECT default_collation_name FROM information_schema.schemata WHERE schema_name=DATABASE())"
    )
    foreign_keys, restoring, collation = cursor.fetchone()
    issues = set()
    if foreign_keys != 1:
        issues.add(SchemaViolation("database", 8, "foreign_key_checks"))
    if restoring != 0:
        issues.add(SchemaViolation("database", 8, "restore_references"))
    if collation != initial_inventory()["database_collation"]:
        issues.add(SchemaViolation("database", 8, "database_collation"))
    cursor.execute("SHOW SESSION VARIABLES LIKE 'check_constraint_checks'")
    check_gate = cursor.fetchone()
    if check_gate and str(check_gate[1]).upper() not in {"ON", "1"}:
        issues.add(SchemaViolation("database", 8, "check_constraint_checks"))
    return issues


class SchemaProgress(TypedDict, total=False):
    """Keep optional parameters explicit for inspect_schema_integrity callers."""

    release_prefix: int | None
    monitoring_routine: bool
    connection_alter_pending: bool
    originals_alter_pending: bool
    batch_installed: bool
    batch_alter_pending: bool
    title_installed: bool
    title_alter_pending: bool


def inspect_schema_integrity(
    connection: "BaseDatabaseWrapper",
    declared_tables: Collection[str] | None = None,
    **options: Unpack[SchemaProgress],
) -> set[SchemaViolation]:
    """Batch-compare the actual database with the release fingerprints, using independent physical-definition.

    Trigger signatures to detect altered columns, missing constraints, or unpublished objects.
    """
    inventory = initial_inventory()
    frozen_tables = dict(inventory["tables"])
    frozen_tables.update(islice(ADDITIONAL_TABLES.items(), options.get("release_prefix", None)))
    if DATABASE_EVIDENCE in frozen_tables:
        frozen_tables[WORKSPACE_EVIDENCE_CONNECTIONS] = DATABASE_CONNECTION_SIGNATURE
    originals_installed = AGENT_ATTACHMENTS in frozen_tables
    if originals_installed:
        frozen_tables[DEFECT_ATTACHMENTS] = DEFECT_STORAGE_SIGNATURE
    batch_required = options.get("release_prefix", None) is None or options.get(
        "batch_installed", False
    )
    if batch_required:
        frozen_tables[REQUIREMENT_ATTACHMENTS] = BATCH_SIGNATURE
    if options.get("release_prefix", None) is None or options.get("title_installed", False):
        frozen_tables[REQUIREMENTS_TABLE] = TITLE_SIGNATURE
    frozen_triggers = inventory["triggers"]
    with connection.cursor() as cursor:
        issues = schema_session_violations(cursor)
        actual_tables = read_signatures(cursor)
        actual_triggers = read_trigger_signatures(
            cursor, monitoring_routine=options.get("monitoring_routine", False)
        )
    if declared_tables is not None:
        application_tables = frozen_tables.keys() - {RECORDER_TABLE}
        for name in application_tables ^ set(declared_tables):
            issues.add(SchemaViolation(name, 8, "head_table_set"))
    for name in frozen_tables.keys() ^ actual_tables.keys():
        issues.add(SchemaViolation(name, 0, "table_set"))
    for name in frozen_tables.keys() & actual_tables.keys():
        if actual_tables[name] not in (
            frozen_tables[name],
            MANUAL_AUTO_INCREMENT_SIGNATURES.get(name),
            PARSING_RESTORED_SIGNATURE if name == PARSING else None,
            (
                ORIGINALS_RESTORE_SIGNATURES.get(name)
                if originals_installed and not (batch_required and name == REQUIREMENT_ATTACHMENTS)
                else None
            ),
            (
                TITLE_SIGNATURE
                if options.get("title_alter_pending", False) and name == REQUIREMENTS_TABLE
                else None
            ),
            (
                BATCH_SIGNATURE
                if options.get("batch_alter_pending", False) and name == REQUIREMENT_ATTACHMENTS
                else None
            ),
            (
                DEFECT_STORAGE_SIGNATURE
                if options.get("originals_alter_pending", False) and name == DEFECT_ATTACHMENTS
                else None
            ),
            (
                DATABASE_CONNECTION_SIGNATURE
                if options.get("connection_alter_pending", False)
                and name == WORKSPACE_EVIDENCE_CONNECTIONS
                else None
            ),
        ):
            issues.add(SchemaViolation(name, 8, "physical_definition"))
    issues.update(_compare_triggers(frozen_triggers, actual_triggers))
    return issues


def _compare_triggers(
    frozen_triggers: dict[str, tuple[str, str]], actual_triggers: dict[str, tuple[str, str]]
) -> set[SchemaViolation]:
    """Identify missing, added or altered trigger definitions by owning table and name."""
    issues = set()
    for name in frozen_triggers.keys() | actual_triggers.keys():
        expected = frozen_triggers.get(name)
        actual = actual_triggers.get(name)
        relation = expected or actual
        if expected != actual and relation is not None:
            issues.add(SchemaViolation(relation[0], 8, name))
    return issues

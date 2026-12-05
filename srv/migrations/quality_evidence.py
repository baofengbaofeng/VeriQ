"""Install the frozen workspace evidence source and run system log definitions."""

from pathlib import Path
from typing import TYPE_CHECKING

from srv.migrations.manual_test_management import MANUAL_HEAD
from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR
from srv.persistence.schema_inspection import read_signatures

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

QUALITY_EVIDENCE_NAME = "0004_quality_evidence"
QUALITY_EVIDENCE_HEAD = f"{APP_LABEL}.{QUALITY_EVIDENCE_NAME}"
QUALITY_EVIDENCE_PENDING = "initializing_0004"
WORKSPACE_EVIDENCE_SOURCES = "veriq_workspace_evidence_sources"
RUN_SYSTEM_LOGS = "veriq_run_system_logs"
QUALITY_EVIDENCE_SIGNATURES = {
    WORKSPACE_EVIDENCE_SOURCES: "33e8e06452872134b5fb7dcda5115618bff7e8dec2f13fb8435dbb68229e14f6",
    RUN_SYSTEM_LOGS: "e551c2a29dc898420e6132c59c8f2d50c7a73b76744c11af4dc168c4e4b2215f",
}


def quality_evidence_statements() -> dict[str, str]:
    """Read the two released definitions in the order used for resuming interrupted DDL."""
    return {
        table: Path(__file__)
        .with_name(f"mysql_{table.removeprefix('veriq_')}.sql")
        .read_text(encoding="utf-8")
        for table in QUALITY_EVIDENCE_SIGNATURES
    }


def install_quality_evidence(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Create the verified table prefix and advance the schema audit record."""
    with schema_editor.connection.cursor() as cursor:
        actual = read_signatures(cursor)
        for table, statement in quality_evidence_statements().items():
            if table not in actual:
                cursor.execute(statement)
        actual = read_signatures(cursor)
        if any(actual.get(name) != digest for name, digest in QUALITY_EVIDENCE_SIGNATURES.items()):
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (QUALITY_EVIDENCE_HEAD, SCHEMA_ACTOR, MANUAL_HEAD),
        )

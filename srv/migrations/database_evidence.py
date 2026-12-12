"""Expand approved connection kinds and install run-scoped database observations."""

from pathlib import Path
from typing import TYPE_CHECKING

from srv.migrations.evidence_connections import (
    EVIDENCE_CONNECTIONS_SIGNATURES,
    WORKSPACE_EVIDENCE_CONNECTIONS,
)
from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR
from srv.migrations.provider_output_limit import PROVIDER_OUTPUT_HEAD
from srv.persistence.schema_inspection import read_signatures

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

DATABASE_EVIDENCE_NAME = "0010_database_evidence"
DATABASE_EVIDENCE_HEAD = f"{APP_LABEL}.{DATABASE_EVIDENCE_NAME}"
DATABASE_EVIDENCE_PENDING = "initializing_0010"
DATABASE_EVIDENCE = "veriq_database_evidence"
DATABASE_EVIDENCE_SIGNATURES = {
    DATABASE_EVIDENCE: "b97321d0c20d0733571d390446bd272e88c789c1acaeb7edccf269fbd99e8347"
}
DATABASE_CONNECTION_SIGNATURE = "9e17ce2e555756f57d08155585b4c7ef6019796510299a5148906989024c2d00"
ALTER_CONNECTION_KIND = (
    "ALTER TABLE veriq_workspace_evidence_connections DROP CHECK ck_workspace_evidence_connections_kind, "
    "ADD CONSTRAINT ck_workspace_evidence_connections_kind CHECK ((`kind` in ('LOCAL','ELK','SSH','GIT','DATABASE'))), "
    "ADD UNIQUE KEY unq_evidence_connection_workspace_id (workspace_id,business_id)"
)


def database_evidence_statements() -> dict[str, str]:
    """Load the immutable snapshot table definition."""
    return {
        DATABASE_EVIDENCE: Path(__file__)
        .with_name("mysql_database_evidence.sql")
        .read_text(encoding="utf8")
    }


def install_database_evidence(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Resume only the verified pre-alter, post-alter, or post-create release prefix."""
    with schema_editor.connection.cursor() as cursor:
        tables = read_signatures(cursor)
        if (
            tables.get(WORKSPACE_EVIDENCE_CONNECTIONS)
            == EVIDENCE_CONNECTIONS_SIGNATURES[WORKSPACE_EVIDENCE_CONNECTIONS]
        ):
            cursor.execute(ALTER_CONNECTION_KIND)
            tables = read_signatures(cursor)
        if tables.get(WORKSPACE_EVIDENCE_CONNECTIONS) != DATABASE_CONNECTION_SIGNATURE:
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        if DATABASE_EVIDENCE not in tables:
            cursor.execute(database_evidence_statements()[DATABASE_EVIDENCE])
            tables = read_signatures(cursor)
        if tables.get(DATABASE_EVIDENCE) != DATABASE_EVIDENCE_SIGNATURES[DATABASE_EVIDENCE]:
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (DATABASE_EVIDENCE_HEAD, SCHEMA_ACTOR, PROVIDER_OUTPUT_HEAD),
        )

"""Install the additive workspace-owned evidence connection inventory."""

from pathlib import Path
from typing import TYPE_CHECKING

from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR
from srv.migrations.quality_evidence import QUALITY_EVIDENCE_HEAD
from srv.persistence.schema_inspection import read_signatures

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

EVIDENCE_CONNECTIONS_NAME = "0005_evidence_connections"
EVIDENCE_CONNECTIONS_HEAD = f"{APP_LABEL}.{EVIDENCE_CONNECTIONS_NAME}"
EVIDENCE_CONNECTIONS_PENDING = "initializing_0005"
WORKSPACE_EVIDENCE_CONNECTIONS = "veriq_workspace_evidence_connections"
EVIDENCE_CONNECTIONS_SIGNATURES = {
    WORKSPACE_EVIDENCE_CONNECTIONS: "786d44825acc85f41c504f83e538d9e1eac3628e4b8f6b8c6d56eab540f82e98"
}


def evidence_connection_statements() -> dict[str, str]:
    """Load the frozen DDL for the workspace evidence connection table."""
    return {
        WORKSPACE_EVIDENCE_CONNECTIONS: Path(__file__)
        .with_name("mysql_workspace_evidence_connections.sql")
        .read_text(encoding="utf-8")
    }


def install_evidence_connections(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Verify the new physical table before updating the existing schema ledger."""
    with schema_editor.connection.cursor() as cursor:
        actual = read_signatures(cursor)
        for table, statement in evidence_connection_statements().items():
            if table not in actual:
                cursor.execute(statement)
        actual = read_signatures(cursor)
        if any(
            actual.get(name) != digest for name, digest in EVIDENCE_CONNECTIONS_SIGNATURES.items()
        ):
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (EVIDENCE_CONNECTIONS_HEAD, SCHEMA_ACTOR, QUALITY_EVIDENCE_HEAD),
        )

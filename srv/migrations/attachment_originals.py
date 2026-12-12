"""Install domain-owned attachment originals and migrate existing defect bytes in place."""

from pathlib import Path
from typing import TYPE_CHECKING

from srv.migrations.database_evidence import DATABASE_EVIDENCE_HEAD
from srv.migrations.defect_attachments import DEFECT_ATTACHMENTS, DEFECT_ATTACHMENTS_SIGNATURES
from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR
from srv.persistence.schema_inspection import read_signatures

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

ORIGINALS_NAME = "0011_attachment_originals"
ORIGINALS_HEAD = f"{APP_LABEL}.{ORIGINALS_NAME}"
ORIGINALS_PENDING = "initializing_0011"
AGENT_ATTACHMENTS = "veriq_agent_attachments"
REQUIREMENT_ATTACHMENTS = "veriq_requirement_attachments"
ORIGINALS_SIGNATURES = {
    AGENT_ATTACHMENTS: "dd804ce1195d563bcc8a34e7c20b3f44332ead6fcd2fc7f942e0cd8b8f33be67",
    REQUIREMENT_ATTACHMENTS: "121a0922eb56b739cb25043758f2aadb056afd91d4e72cbe47072fc38ba32a70",
}
DEFECT_STORAGE_SIGNATURE = "a442c38d7f2eda82c227e8950c0982d7e821f44d3e4bf981c68087a06174190a"
# MySQL 8.4.8 reserializes string literals in CHECK clauses when restore raises a sequence.
ORIGINALS_RESTORE_SIGNATURES = {
    AGENT_ATTACHMENTS: "5ad22d768d36b0b8956f3c00ee8f390c89a56fafc349711b67d534a9295b4e3f",
    REQUIREMENT_ATTACHMENTS: "7d150feb486ac22a31d5f53b298a9d5450a0b519907bcfbc29b0de6ce199a48e",
    DEFECT_ATTACHMENTS: "441eb1cfe3bbe2819bdd98df9783f0cb94c9a44d83966ab75c9a55d7dd345f5f",
}


def attachment_original_statements() -> dict[str, str]:
    """Return both immutable table definitions in migration order."""
    return {
        table: Path(__file__)
        .with_name(f"mysql_{table.removeprefix('veriq_')}.sql")
        .read_text(encoding="utf-8")
        for table in ORIGINALS_SIGNATURES
    }


def install_attachment_originals(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Resume atomic DDL boundaries before advancing the audited release head."""
    with schema_editor.connection.cursor() as cursor:
        tables = read_signatures(cursor)
        if tables.get(DEFECT_ATTACHMENTS) == DEFECT_ATTACHMENTS_SIGNATURES[DEFECT_ATTACHMENTS]:
            # MySQL fills every existing digest from its row's payload and enforces that equality
            # in the same ALTER; the historical audit attribution and row identifiers are preserved.
            cursor.execute(
                Path(__file__)
                .with_name("mysql_defect_attachment_storage.sql")
                .read_text(encoding="utf-8")
            )
            tables = read_signatures(cursor)
        if tables.get(DEFECT_ATTACHMENTS) != DEFECT_STORAGE_SIGNATURE:
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        for table, statement in attachment_original_statements().items():
            if table not in tables:
                cursor.execute(statement)
                tables = read_signatures(cursor)
            if tables.get(table) != ORIGINALS_SIGNATURES[table]:
                raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (ORIGINALS_HEAD, SCHEMA_ACTOR, DATABASE_EVIDENCE_HEAD),
        )

"""Allow multiple uniquely identified originals to belong to one requirement revision."""

from typing import TYPE_CHECKING

from srv.migrations.attachment_originals import (
    ORIGINALS_HEAD,
    ORIGINALS_RESTORE_SIGNATURES,
    ORIGINALS_SIGNATURES,
    REQUIREMENT_ATTACHMENTS,
)
from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR
from srv.persistence.schema_inspection import read_signatures

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

BATCH_NAME = "0012_requirement_batch_originals"
BATCH_HEAD = f"{APP_LABEL}.{BATCH_NAME}"
BATCH_PENDING = "initializing_0012"
BATCH_SIGNATURE = "695b79d24ba3ae746a856875fc23511681b9e65f9b1d9e5e2b0f417f46622b47"
ALTER_OWNER_INDEX = (
    "ALTER TABLE `veriq_requirement_attachments` "
    "DROP INDEX `unq_requirement_attachments_owner`, "
    "ADD INDEX `idx_requirement_attachments_owner` (`document_id`)"
)


def install_batch_originals(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Replace only the owner index, and resume after MySQL commits the atomic ALTER."""
    with schema_editor.connection.cursor() as cursor:
        signature = read_signatures(cursor).get(REQUIREMENT_ATTACHMENTS)
        if signature in (
            ORIGINALS_SIGNATURES[REQUIREMENT_ATTACHMENTS],
            ORIGINALS_RESTORE_SIGNATURES[REQUIREMENT_ATTACHMENTS],
        ):
            cursor.execute(ALTER_OWNER_INDEX)
            signature = read_signatures(cursor).get(REQUIREMENT_ATTACHMENTS)
        if signature != BATCH_SIGNATURE:
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (BATCH_HEAD, SCHEMA_ACTOR, ORIGINALS_HEAD),
        )

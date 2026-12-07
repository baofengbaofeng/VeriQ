"""Install the private attachment relation for test defects."""

from pathlib import Path
from typing import TYPE_CHECKING

from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR
from srv.migrations.run_log_polls import RUN_LOG_POLLS_HEAD
from srv.persistence.schema_inspection import read_signatures

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

DEFECT_ATTACHMENTS_NAME = "0008_defect_attachments"
DEFECT_ATTACHMENTS_HEAD = f"{APP_LABEL}.{DEFECT_ATTACHMENTS_NAME}"
DEFECT_ATTACHMENTS_PENDING = "initializing_0008"
DEFECT_ATTACHMENTS = "veriq_defect_attachments"
DEFECT_ATTACHMENTS_SIGNATURES = {
    DEFECT_ATTACHMENTS: "35b2380c297d486ddd756e8ee2602fd6684d638d68754d8fae2a38484a6cfd77"
}


def defect_attachment_statements() -> dict[str, str]:
    """Read the frozen definition of the attachment table."""
    return {
        DEFECT_ATTACHMENTS: Path(__file__)
        .with_name("mysql_defect_attachments.sql")
        .read_text(encoding="utf-8")
    }


def install_defect_attachments(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Resume committed attachment DDL before recording the new installation head."""
    with schema_editor.connection.cursor() as cursor:
        if DEFECT_ATTACHMENTS not in read_signatures(cursor):
            cursor.execute(defect_attachment_statements()[DEFECT_ATTACHMENTS])
        if (
            read_signatures(cursor).get(DEFECT_ATTACHMENTS)
            != DEFECT_ATTACHMENTS_SIGNATURES[DEFECT_ATTACHMENTS]
        ):
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (DEFECT_ATTACHMENTS_HEAD, SCHEMA_ACTOR, RUN_LOG_POLLS_HEAD),
        )

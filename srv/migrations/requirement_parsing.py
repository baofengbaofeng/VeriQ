"""Install automatic parsing and editable text for immutable requirement revisions."""

from pathlib import Path
from typing import TYPE_CHECKING

from srv.migrations.requirement_revision_title import TITLE_HEAD
from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR
from srv.persistence.schema_inspection import read_signatures

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

PARSING_NAME = "0014_requirement_parsing"
PARSING_HEAD = f"{APP_LABEL}.{PARSING_NAME}"
PARSING_PENDING = "initializing_0014"
PARSING = "veriq_requirement_parsing"
PARSING_SIGNATURES = {PARSING: "d8ad2ad9b1eee8b41718d564fe04641c1033bddd00036c62af9bf4711d346c42"}
# MySQL 8.4 reserializes CHECK literals when restoring the AUTO_INCREMENT watermark.
PARSING_RESTORED_SIGNATURE = "bc7ad633684dd3d53f49b6f975901ef90315e83a73c8bb93229f7feab51406c1"


def parsing_statements() -> dict[str, str]:
    """Load the frozen DDL for the requirement parsing table."""
    return {
        PARSING: Path(__file__)
        .with_name("mysql_requirement_parsing.sql")
        .read_text(encoding="utf-8")
    }


def install_parsing(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Resume committed DDL and verify its physical definition before advancing the audit head."""
    with schema_editor.connection.cursor() as cursor:
        if PARSING not in read_signatures(cursor):
            cursor.execute(parsing_statements()[PARSING])
        if read_signatures(cursor).get(PARSING) != PARSING_SIGNATURES[PARSING]:
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (PARSING_HEAD, SCHEMA_ACTOR, TITLE_HEAD),
        )

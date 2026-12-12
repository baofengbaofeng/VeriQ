"""Store a display title independently on each immutable requirement revision."""

from typing import TYPE_CHECKING

from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR
from srv.migrations.requirement_batch_originals import BATCH_HEAD
from srv.migrations.requirement_documents import REQUIREMENTS_SIGNATURES, REQUIREMENTS_TABLE
from srv.persistence.schema_inspection import read_signatures

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

TITLE_NAME = "0013_requirement_revision_title"
TITLE_HEAD = f"{APP_LABEL}.{TITLE_NAME}"
TITLE_PENDING = "initializing_0013"
TITLE_SIGNATURE = "97909c88a79d764cfa5fff704f84e97590a27e35266434953e96cc5c00348e29"
ADD_TITLE = (
    "ALTER TABLE `veriq_requirement_documents` ADD COLUMN `title` VARCHAR(200) NOT NULL DEFAULT '' "
    "COMMENT 'Display title of the requirement revision.' AFTER `key`"
)


def install_revision_title(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Add the revision title and verify its physical definition before recording it."""
    with schema_editor.connection.cursor() as cursor:
        signature = read_signatures(cursor).get(REQUIREMENTS_TABLE)
        if signature == REQUIREMENTS_SIGNATURES[REQUIREMENTS_TABLE]:
            cursor.execute(ADD_TITLE)
            signature = read_signatures(cursor).get(REQUIREMENTS_TABLE)
        if signature != TITLE_SIGNATURE:
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (TITLE_HEAD, SCHEMA_ACTOR, BATCH_HEAD),
        )

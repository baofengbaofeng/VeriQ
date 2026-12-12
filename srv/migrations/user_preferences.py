"""Install account-owned display and sort preferences."""

from pathlib import Path
from typing import TYPE_CHECKING

from srv.migrations.requirement_parsing import PARSING_HEAD
from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR
from srv.persistence.schema_inspection import read_signatures

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

PREFERENCES_NAME = "0015_user_preferences"
PREFERENCES_HEAD = f"{APP_LABEL}.{PREFERENCES_NAME}"
PREFERENCES_PENDING = "initializing_0015"
PREFERENCES = "veriq_user_preferences"
PREFERENCES_SIGNATURES = {
    PREFERENCES: "e6f1e1cb4eded8744cd226e7d045cde33cfd4cc7da2b6de9ea019d31ee38b18a"
}


def preference_statements() -> dict[str, str]:
    """Load the frozen DDL for the employee preference table."""
    return {
        PREFERENCES: Path(__file__)
        .with_name("mysql_user_preferences.sql")
        .read_text(encoding="utf-8")
    }


def install_preferences(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Resume committed DDL and verify its physical definition before advancing the audit head."""
    with schema_editor.connection.cursor() as cursor:
        if PREFERENCES not in read_signatures(cursor):
            cursor.execute(preference_statements()[PREFERENCES])
        if read_signatures(cursor).get(PREFERENCES) != PREFERENCES_SIGNATURES[PREFERENCES]:
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (PREFERENCES_HEAD, SCHEMA_ACTOR, PARSING_HEAD),
        )

"""Install the frozen physical definitions for manual tests and defects."""

from pathlib import Path
from typing import TYPE_CHECKING

from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR
from srv.migrations.requirement_documents import REQUIREMENTS_HEAD
from srv.persistence.schema_inspection import read_signatures

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

MANUAL_NAME = "0003_manual_test_management"
MANUAL_HEAD = f"{APP_LABEL}.{MANUAL_NAME}"
MANUAL_PENDING = "initializing_0003"
MANUAL_SIGNATURES = {
    "veriq_manual_executions": "d06ac3ed21e833052f2aeeac02aa00559fe9b58ac867b1a3210bb3fe0e35c315",
    "veriq_manual_step_results": "92e0dec1a0b135fcea13dd74664946b391e269fc782c46c54dea0eeeda7b9a66",
    "veriq_test_defects": "6a675085de618b19ea340cc2aed5f0493aa2d0a450ef55d1a21ee6a250820122",
}


def manual_statements() -> dict[str, str]:
    """Read table definitions in dependency order for upgrade and build inspection."""
    return {
        table: Path(__file__)
        .with_name(f"mysql_{table.removeprefix('veriq_')}.sql")
        .read_text(encoding="utf-8")
        for table in MANUAL_SIGNATURES
    }


def install_manual_tests(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Complete the verified prefix and advance the schema audit record."""
    with schema_editor.connection.cursor() as cursor:
        actual = read_signatures(cursor)
        for table, statement in manual_statements().items():
            if table not in actual:
                cursor.execute(statement)
        actual = read_signatures(cursor)
        if any(actual.get(name) != digest for name, digest in MANUAL_SIGNATURES.items()):
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (MANUAL_HEAD, SCHEMA_ACTOR, REQUIREMENTS_HEAD),
        )

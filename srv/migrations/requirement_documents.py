"""Install workspace requirement documents without replacing existing tables."""

from pathlib import Path
from typing import TYPE_CHECKING

from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, INITIAL_HEAD, SCHEMA_ACTOR
from srv.persistence.schema_inspection import read_signatures

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

REQUIREMENTS_NAME = "0002_requirement_documents"
REQUIREMENTS_HEAD = f"{APP_LABEL}.{REQUIREMENTS_NAME}"
REQUIREMENTS_PENDING = "initializing_0002"
REQUIREMENTS_TABLE = "veriq_requirement_documents"
REQUIREMENT_LINKS_TABLE = "veriq_requirement_case_links"
REQUIREMENTS_SIGNATURES = {
    REQUIREMENTS_TABLE: "9bd3b0aff17ec3122f2d2cce1c27a1125f28b3623924d2bddf9fe0ea93191e09",
    REQUIREMENT_LINKS_TABLE: "60f54e278369e32e9c0267b622947e319d5410590d1e04acaeba5baeed104608",
}


def requirements_statements() -> dict[str, str]:
    """Return the physical definitions in parent-before-child order."""
    return {
        table: Path(__file__)
        .with_name(f"mysql_{table.removeprefix('veriq_')}.sql")
        .read_text(encoding="utf-8")
        for table in REQUIREMENTS_SIGNATURES
    }


def install_requirements(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Create the requirement tables and advance the audit head on the maintenance connection.

    The entry point verifies the previous schema and its pending marker before calling Django.
    """
    with schema_editor.connection.cursor() as cursor:
        actual = read_signatures(cursor)
        for table, statement in requirements_statements().items():
            if table not in actual:
                cursor.execute(statement)
        actual = read_signatures(cursor)
        if any(actual.get(name) != digest for name, digest in REQUIREMENTS_SIGNATURES.items()):
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (REQUIREMENTS_HEAD, SCHEMA_ACTOR, INITIAL_HEAD),
        )

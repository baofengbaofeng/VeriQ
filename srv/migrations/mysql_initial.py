"""Read the frozen MySQL table definitions, derived-relation triggers.

Physical signatures inside the release package, shared by initialization and readiness checks.
"""

from functools import cache
import json
from pathlib import Path
import re
from typing import TypedDict, cast

APP_LABEL = "veriq_schema"
INITIAL_NAME = "0001_initial"
INITIAL_HEAD = f"{APP_LABEL}.{INITIAL_NAME}"
RECORDER_TABLE = "django_migrations"
AUDITED_TABLE = "veriq_schema_version"
INITIALIZING = "initializing_0001"
SCHEMA_ACTOR = "SYSTEM:DJANGO"
INITIAL_ID = 10000
RESTORE_REFERENCE_VARIABLE = "@veriq_restore_references"
_DIR = Path(__file__).parent
_STATEMENT_BREAK = "\n\n"
_TABLE_START = re.compile(r"\ACREATE TABLE `([a-z_0-9]+)` \(")
_TRIGGER_START = re.compile(r"\ACREATE TRIGGER `([a-z_0-9]+)` ")


class InitialInventory(TypedDict):
    """Record the release-frozen tables, triggers, and their dependent session configuration.

    Checking the current installation structure always reads expected values from release assets.
    """

    tables: dict[str, str]
    triggers: dict[str, tuple[str, str]]
    witnesses: list[str]
    collation_connection: str
    database_collation: str
    sql_mode: str


@cache
def initial_inventory() -> InitialInventory:
    """Read the signature inventory confirmed by a real MySQL database from the package; initialization.

    Readiness checks both use the same frozen baseline.
    """
    raw = json.loads((_DIR / "mysql_initial_inventory.json").read_text(encoding="utf-8"))
    raw["triggers"] = {name: tuple(spec) for name, spec in raw["triggers"].items()}
    return cast(InitialInventory, raw)


def _statements(asset: str, start: re.Pattern[str]) -> dict[str, str]:
    """Each explicitly separated SQL block corresponds to a single safe name.

    Semicolons inside trigger bodies remain part of the statement.
    """
    statements: dict[str, str] = {}
    for statement in (_DIR / asset).read_text(encoding="utf-8").strip().split(_STATEMENT_BREAK):
        match = start.match(statement)
        if match is None or match[1] in statements:
            raise RuntimeError("MIGRATION_ASSET_INVALID")
        statements[match[1]] = statement
    return statements


@cache
def initial_table_statements() -> dict[str, str]:
    """Read table statements in release-frozen order; initialization.

    Restore use this to confirm the installed tables really form a complete prefix starting from the first item.
    """
    return _statements("mysql_initial_tables.sql", _TABLE_START)


@cache
def initial_trigger_statements() -> dict[str, str]:
    """Load derived-relation triggers in frozen order.

    Restoring only the whitespace of release asset continuation lines to preserve statements matching the real database
    trigger signatures.
    """
    return {
        name: sql.replace("\n  ", " ")
        for name, sql in _statements("mysql_initial_triggers.sql", _TRIGGER_START).items()
    }

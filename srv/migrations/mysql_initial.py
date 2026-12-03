"""读取发行包内冻结的 MySQL 建表、派生关系触发器和物理签名，供初始化与就绪检查共用。"""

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
    """记录发行冻结的表、触发器及其依赖的会话配置，核验当前安装结构时始终从发行资产读取预期值。"""

    tables: dict[str, str]
    triggers: dict[str, tuple[str, str]]
    witnesses: list[str]
    collation_connection: str
    database_collation: str
    sql_mode: str


@cache
def initial_inventory() -> InitialInventory:
    """从安装包读取 MySQL 实库确认过的签名清单，初始化和就绪检查均使用同一冻结基线。"""
    raw = json.loads((_DIR / "mysql_initial_inventory.json").read_text(encoding="utf-8"))
    raw["triggers"] = {name: tuple(spec) for name, spec in raw["triggers"].items()}
    return cast(InitialInventory, raw)


def _statements(asset: str, start: re.Pattern[str]) -> dict[str, str]:
    """每个显式分隔的 SQL 块对应单个安全名称，触发器正文内的分号仍作为语句的一部分。"""
    statements: dict[str, str] = {}
    for statement in (_DIR / asset).read_text(encoding="utf-8").strip().split(_STATEMENT_BREAK):
        match = start.match(statement)
        if match is None or match[1] in statements:
            raise RuntimeError("MIGRATION_ASSET_INVALID")
        statements[match[1]] = statement
    return statements


@cache
def initial_table_statements() -> dict[str, str]:
    """按发行冻结的顺序读取建表语句，初始化恢复借此确认已安装的表确实构成从首项开始的完整前缀。"""
    return _statements("mysql_initial_tables.sql", _TABLE_START)


@cache
def initial_trigger_statements() -> dict[str, str]:
    """按冻结顺序加载派生关系触发器，仅还原发行资产续行的空白以保留实库触发器签名对应的语句。"""
    return {
        name: sql.replace("\n  ", " ")
        for name, sql in _statements("mysql_initial_triggers.sql", _TRIGGER_START).items()
    }

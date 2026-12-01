"""核对业务唯一键、真实外键及关系触发器，避免正确版本号掩盖失效的完整性保护。"""

from functools import lru_cache
import json
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.engine import Connection

from .schema_inspection import SchemaViolation


@lru_cache(maxsize=1)
def _head_shapes() -> tuple[dict[str, str], frozenset[str]]:
    """冻结终态与迁移一同发布；新增迁移必须更新签名，不能从待检查库学习定义。"""
    root = Path(__file__).parent / "migrations"
    signatures: dict[str, str] = json.loads((root / "schema_head_0038.json").read_text())
    migration = json.loads((root / "schema_0038.json").read_text())
    witnesses = frozenset(relation["name"] for relation in migration["relations"])
    return signatures, witnesses


def _sql(value: str) -> str:
    """数据库返回的排版差异不改变固定 SQL 定义；不用于修改或执行业务查询。"""
    return " ".join(value.split())


def inspect_schema_integrity(
    connection: Connection, expected_tables: set[str]
) -> set[SchemaViolation]:
    """对照已注册模型和冻结迁移计划执行只读核验，不关闭任何数据库约束。"""
    from .migrations.optional_schema_0038 import expected_optional_triggers
    from .migrations.schema_0038_checks import read_shapes, shape_digest

    issues: set[SchemaViolation] = set()
    if connection.exec_driver_sql("SELECT @@SESSION.foreign_key_checks").scalar_one() != 1:
        issues.add(SchemaViolation("database", 8, "foreign_key_checks"))
    optional_check_gate = connection.exec_driver_sql(
        "SHOW SESSION VARIABLES LIKE 'check_constraint_checks'"
    ).first()
    if optional_check_gate and str(optional_check_gate[1]).upper() not in {"ON", "1"}:
        issues.add(SchemaViolation("database", 8, "check_constraint_checks"))

    signatures, witnesses = _head_shapes()
    shapes = read_shapes(connection)
    for name in expected_tables ^ signatures.keys():
        issues.add(SchemaViolation(name, 8, "head_table_set"))
    for name in expected_tables:
        shape = shapes.get(name)
        if shape is None or shape_digest(
            shape, retain_table_collation=name in witnesses
        ) != signatures.get(name):
            issues.add(SchemaViolation(name, 8, "physical_definition"))

    expected = expected_optional_triggers()
    actual = {
        row["TRIGGER_NAME"]: row
        for row in connection.execute(
            text(
                "SELECT TRIGGER_NAME,EVENT_OBJECT_TABLE,ACTION_TIMING,EVENT_MANIPULATION,ACTION_STATEMENT "
                "FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()"
            )
        ).mappings()
        if row["EVENT_OBJECT_TABLE"] in expected_tables
    }
    for name in expected.keys() | actual.keys():
        spec, installed = expected.get(name), actual.get(name)
        if spec is None:
            issues.add(SchemaViolation(actual[name]["EVENT_OBJECT_TABLE"], 8, name))
        elif (
            installed is None
            or installed["EVENT_OBJECT_TABLE"] != spec.table
            or installed["ACTION_TIMING"] + " " + installed["EVENT_MANIPULATION"]
            != spec.timing_event
            or _sql(installed["ACTION_STATEMENT"]) != _sql(spec.statement)
        ):
            issues.add(SchemaViolation(spec.table, 8, name))
    return issues

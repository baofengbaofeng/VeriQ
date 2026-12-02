"""核对真实表结构、命名外键与派生关系触发器。"""

from sqlalchemy.engine import Connection

from .migrations.logical_references_0040 import (
    RESTORE_REFERENCE_VARIABLE,
    expected_trigger_definition,
    installed_trigger_definitions,
)
from .migrations.relational_standard_0041 import (
    current_schema_shapes,
    layout_violations,
    physical_foreign_keys,
)
from .schema_inspection import SchemaViolation


def _head_shapes() -> tuple[dict[str, str], frozenset[str]]:
    """冻结终态与迁移一同发布；新增迁移必须更新签名，不能从待检查库学习定义。"""
    return current_schema_shapes()


def inspect_schema_integrity(
    connection: Connection, expected_tables: set[str]
) -> set[SchemaViolation]:
    """对照已注册模型和冻结迁移计划执行只读核验，不关闭任何数据库约束。"""
    from .migrations.optional_schema_0038 import expected_optional_triggers
    from .migrations.schema_0038_checks import read_shapes, shape_digest

    issues: set[SchemaViolation] = set()
    if (
        connection.exec_driver_sql(f"SELECT COALESCE({RESTORE_REFERENCE_VARIABLE},0)").scalar_one()
        != 0
    ):
        issues.add(SchemaViolation("database", 8, "restore_references"))
    if connection.exec_driver_sql("SELECT @@SESSION.foreign_key_checks").scalar_one() != 1:
        issues.add(SchemaViolation("database", 8, "foreign_key_checks"))
    optional_check_gate = connection.exec_driver_sql(
        "SHOW SESSION VARIABLES LIKE 'check_constraint_checks'"
    ).first()
    if optional_check_gate and str(optional_check_gate[1]).upper() not in {"ON", "1"}:
        issues.add(SchemaViolation("database", 8, "check_constraint_checks"))

    signatures, witnesses = _head_shapes()
    shapes = read_shapes(connection)
    foreign = physical_foreign_keys()
    for table in layout_violations(connection):
        issues.add(SchemaViolation(table, 8, "column_layout"))
    for name in expected_tables ^ shapes.keys():
        issues.add(SchemaViolation(name, 0, "table_set"))
    for name in expected_tables ^ signatures.keys():
        issues.add(SchemaViolation(name, 8, "head_table_set"))
    for name in expected_tables:
        shape = shapes.get(name)
        if (
            shape is None
            or "definition" not in shape["tables"]
            or shape_digest({**shape, "foreign_keys": {}}, retain_table_collation=name in witnesses)
            != signatures.get(name)
            or shape["foreign_keys"] != foreign.get(name, {})
        ):
            issues.add(SchemaViolation(name, 8, "physical_definition"))

    expected = expected_optional_triggers()
    actual = {
        name: spec
        for name, spec in installed_trigger_definitions(connection).items()
        if spec[0] in expected_tables
    }
    for name in expected.keys() | actual.keys():
        spec, installed = expected.get(name), actual.get(name)
        if spec is None:
            issues.add(SchemaViolation(actual[name][0], 8, name))
        elif installed != expected_trigger_definition(spec):
            issues.add(SchemaViolation(spec.table, 8, name))
    return issues

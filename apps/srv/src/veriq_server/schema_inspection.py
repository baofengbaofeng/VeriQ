"""从目标 MySQL 的实际结构检查七条物理表规则，不读取任何业务行或连接凭据。"""

from collections import defaultdict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from sqlalchemy import text
from sqlalchemy.engine import Connection


@dataclass(frozen=True, order=True)
class SchemaViolation:
    """仅保存结构定位与规则号，不携带业务值、数据库账号或配置秘密。"""

    table: str
    rule: int
    column: str


def schema_violations(
    columns: Iterable[Mapping[Any, Any]],
    indexes: Iterable[Mapping[Any, Any]],
    expected_tables: set[str],
) -> tuple[SchemaViolation, ...]:
    """核对真实 INFORMATION_SCHEMA 列及索引；微秒精度与自增生成按已批准的引擎口径处理。"""
    tables: dict[str, dict[str, Mapping[Any, Any]]] = defaultdict(dict)
    for column in columns:
        tables[column["TABLE_NAME"]][column["COLUMN_NAME"]] = column
    issues: set[SchemaViolation] = set()
    for name in expected_tables ^ set(tables):
        issues.add(SchemaViolation(name, 0, "table_set"))
    for name in expected_tables & set(tables):
        fields = tables[name]
        primary = [column for column in fields.values() if column["COLUMN_KEY"] == "PRI"]
        if (
            len(primary) != 1
            or primary[0]["COLUMN_NAME"] != "id"
            or primary[0]["DATA_TYPE"] != "bigint"
            or "auto_increment" not in str(primary[0]["EXTRA"]).lower()
        ):
            issues.add(SchemaViolation(name, 1, "id"))
        for field, rule in (
            ("created_at", 2),
            ("created_by", 3),
            ("updated_at", 4),
            ("updated_by", 5),
        ):
            audit_column = fields.get(field)
            if (
                audit_column is None
                or audit_column["IS_NULLABLE"] != "NO"
                or audit_column["COLUMN_DEFAULT"] is None
            ):
                issues.add(SchemaViolation(name, rule, field))
                continue
            if field.endswith("_at"):
                if not str(audit_column["COLUMN_DEFAULT"]).upper().startswith("CURRENT_TIMESTAMP"):
                    issues.add(SchemaViolation(name, rule, field))
                if (
                    field == "updated_at"
                    and "ON UPDATE CURRENT_TIMESTAMP" not in str(audit_column["EXTRA"]).upper()
                ):
                    issues.add(SchemaViolation(name, rule, field))
        for field, column in fields.items():
            if column["DATA_TYPE"] in {"tinytext", "text", "mediumtext", "longtext", "json"}:
                continue
            generated = "auto_increment" in str(column["EXTRA"]).lower()
            if column["IS_NULLABLE"] != "NO" or (
                column["COLUMN_DEFAULT"] is None and not generated
            ):
                issues.add(SchemaViolation(name, 6, field))
    for index in indexes:
        name, index_name = index["TABLE_NAME"], index["INDEX_NAME"]
        if name not in expected_tables or index_name == "PRIMARY":
            continue
        prefix = "idx_" if index["NON_UNIQUE"] else "unq_"
        if not index_name.startswith(prefix):
            issues.add(SchemaViolation(name, 7, index_name))
    return tuple(sorted(issues))


def inspect_mysql_schema(
    connection: Connection, expected_tables: set[str]
) -> tuple[SchemaViolation, ...]:
    """只读检查已连接的库，包括工具版本表和关系校验索引；不访问业务正文。"""
    columns = connection.execute(
        text(
            "SELECT TABLE_NAME,COLUMN_NAME,DATA_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA,COLUMN_KEY "
            "FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() "
            "ORDER BY TABLE_NAME,ORDINAL_POSITION"
        )
    ).mappings()
    indexes = connection.execute(
        text(
            "SELECT DISTINCT TABLE_NAME,INDEX_NAME,NON_UNIQUE FROM INFORMATION_SCHEMA.STATISTICS "
            "WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,INDEX_NAME"
        )
    ).mappings()
    from .schema_integrity import inspect_schema_integrity

    issues = set(schema_violations(columns, indexes, expected_tables))
    issues.update(inspect_schema_integrity(connection, expected_tables))
    return tuple(sorted(issues))

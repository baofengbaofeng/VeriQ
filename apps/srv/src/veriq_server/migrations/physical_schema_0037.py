"""执行 0037 的停写迁移。每张表的原子 DDL 即进度凭证，重入时先验证实库。"""

from collections import Counter
from collections.abc import Iterable
from pathlib import Path
from typing import Literal, NotRequired, TypedDict, cast
import json
import re

import sqlalchemy as sa
from sqlalchemy.engine import Connection
from sqlalchemy.engine.reflection import Inspector

from .version_table import (
    UNKNOWN_LEGACY,
    VERSION_TABLE,
    bootstrap_0037_version_table,
    inspect_0037_version_table,
)

_INSTALLATION = "veriq_installation"
_SINGLETON_CHECK = "ck_installation_singleton_key"
_ACTOR_COLUMNS = ("created_by", "updated_by")
_SERVICE_REQUEST_TABLES = {"veriq_jobs", "veriq_runs"}


class Field(TypedDict):
    type: str
    collation: str | None
    nullable: bool
    old: bool
    default: str | None
    legacy_default: NotRequired[str]


class ForeignKey(TypedDict):
    columns: list[str]
    table: str
    references: list[str]
    ondelete: NotRequired[str]
    onupdate: NotRequired[str]


class TableSchema(TypedDict):
    aliases: dict[str, str]
    legacy_primary_key: list[str]
    columns: dict[str, Field]
    indexes: dict[str, list[str]]
    checks: dict[str, str]
    foreign_keys: dict[str, ForeignKey]


class LiveColumn(TypedDict):
    name: str
    type: str
    collation: str | None
    nullable: str
    default_value: str | None
    extra: str


IndexShape = tuple[bool, tuple[str, ...]]
ForeignKeyShape = tuple[tuple[str, ...], str, tuple[str, ...], str | None, str | None]
TableStage = Literal["legacy", "audit_pending", "converted"]


def _quote(identifier: str) -> str:
    """标识符来自冻结清单或数据库反射；始终按 MySQL 标识符规则转义。"""
    return "`" + identifier.replace("`", "``") + "`"


def _column_list(columns: list[str] | tuple[str, ...]) -> str:
    return ", ".join(_quote(column) for column in columns)


def _alter(connection: Connection, table: str, clauses: list[str]) -> None:
    if clauses:
        connection.exec_driver_sql(f"ALTER TABLE {_quote(table)} " + ", ".join(clauses))


def _load_columns(connection: Connection) -> dict[str, dict[str, LiveColumn]]:
    """一次读取物理列结构，仅用列名关联清单，完全避开 ORM 属性和未来模型。"""
    rows = connection.exec_driver_sql(
        "SELECT table_name AS table_name, column_name AS name, column_type AS type, "
        "collation_name AS collation, is_nullable AS nullable, "
        "column_default AS default_value, extra AS extra "
        "FROM information_schema.columns WHERE table_schema = DATABASE()"
    ).mappings()
    tables: dict[str, dict[str, LiveColumn]] = {}
    for row in rows:
        tables.setdefault(row["table_name"], {})[row["name"]] = cast(LiveColumn, dict(row))
    return tables


def _check_column(
    table: str, physical_name: str, live: LiveColumn, field: Field, *, legacy: bool, pending: bool
) -> None:
    if (live["type"], live["collation"], live["nullable"] == "YES") != (
        field["type"],
        field["collation"],
        field["nullable"],
    ):
        raise RuntimeError(f"Unexpected 0037 column type or nullability: {table}.{physical_name}")
    default = field.get("legacy_default") if legacy else field["default"]
    extra = live["extra"].lower()
    if not legacy:
        if " ON UPDATE " in (default or ""):
            assert default is not None
            default, on_update = default.split(" ON UPDATE ", 1)
            if f"on update {on_update.lower()}" not in extra:
                raise RuntimeError(f"Missing ON UPDATE clause: {table}.{physical_name}")
        if pending and physical_name in _ACTOR_COLUMNS:
            default = UNKNOWN_LEGACY
    current = live["default_value"]
    if not legacy and default == "(X'')":
        # INFORMATION_SCHEMA escapes the quoted expression literal as X\'\'.
        matches_default = (
            current is not None
            and current.replace("\\'", "'").upper() == "X''"
            and "default_generated" in extra
        )
    else:
        matches_default = current == (default.strip("'") if default is not None else None)
    if not matches_default:
        raise RuntimeError(f"Unexpected 0037 column default: {table}.{physical_name}")
    identity = physical_name == "id" and (not legacy or table == _INSTALLATION)
    if ("auto_increment" in extra) != identity:
        raise RuntimeError(f"Unexpected 0037 autoincrement state: {table}.{physical_name}")


def _table_stage(
    table: str, schema: TableSchema, columns: dict[str, LiveColumn], inspector: Inspector
) -> TableStage:
    primary = inspector.get_pk_constraint(table)["constrained_columns"]
    aliases = {new: old for old, new in schema["aliases"].items()}
    legacy_columns = {
        aliases.get(name, name): field for name, field in schema["columns"].items() if field["old"]
    }
    legacy = primary == schema["legacy_primary_key"] and columns.keys() == legacy_columns.keys()
    converted = primary == ["id"] and columns.keys() == schema["columns"].keys()
    if not (legacy or converted):
        raise RuntimeError(f"Unexpected 0037 column set or primary key: {table}")
    pending = converted and columns["created_by"]["default_value"] == UNKNOWN_LEGACY
    fields = legacy_columns if legacy else schema["columns"]
    for name, field in fields.items():
        _check_column(table, name, columns[name], field, legacy=legacy, pending=pending)

    checks = dict(schema["checks"])
    if table == _INSTALLATION and not legacy:
        checks[_SINGLETON_CHECK] = "(`singleton_key` = 1)"

    # MySQL may re-encode ASCII enum literals when it rebuilds the checked column.
    # Compare the same ASCII bytes and keep every operator, column and literal.
    def check_expressions(items: Iterable[tuple[str | None, str]]) -> dict[str | None, str]:
        return {
            name: re.sub(r"_(?:ascii|utf8mb4)('[A-Z_]+')", r"\1", expression)
            for name, expression in items
        }

    actual_checks = {
        item["name"]: item["sqltext"] for item in inspector.get_check_constraints(table)
    }
    if check_expressions(actual_checks.items()) != check_expressions(checks.items()):
        raise RuntimeError(f"Unexpected 0037 CHECK constraints: {table}")
    return "legacy" if legacy else ("audit_pending" if pending else "converted")


def _indexes(inspector: Inspector, table: str) -> dict[str, IndexShape]:
    """只接受可原样改名的历史普通或唯一索引，遇到未知表达式或排序时拒绝变更。"""
    indexes: dict[str, IndexShape] = {}
    for index in inspector.get_indexes(table):
        name = index["name"]
        columns = index.get("column_names") or []
        if (
            not name
            or None in columns
            or index.get("column_sorting")
            or index.get("dialect_options")
        ):
            raise RuntimeError(f"Unexpected 0037 index definition: {table}.{name}")
        indexes[name] = (index["unique"], tuple(cast(list[str], columns)))
    return indexes


def _index_transition(
    table: str, schema: TableSchema, indexes: dict[str, IndexShape], *, legacy: bool
) -> list[str]:
    desired = {
        name: (name.startswith("unq_"), tuple(columns))
        for name, columns in schema["indexes"].items()
    }
    if not legacy:
        if indexes != desired:
            raise RuntimeError(f"Unexpected 0037 physical indexes: {table}")
        return []

    aliases = schema["aliases"]
    prior_primary = (True, tuple(aliases.get(c, c) for c in schema["legacy_primary_key"]))
    prior = {
        (unique, tuple(aliases.get(c, c) for c in columns)): name
        for name, (unique, columns) in indexes.items()
    }
    if len(prior) != len(indexes) or set(prior) | {prior_primary} != set(desired.values()):
        raise RuntimeError(f"Unexpected 0037 legacy indexes: {table}")

    clauses: list[str] = []
    for target, shape in desired.items():
        source = prior.get(shape)
        if source is None:
            clauses.append(f"ADD UNIQUE INDEX {_quote(target)} ({_column_list(shape[1])})")
        elif source != target:
            clauses.append(f"RENAME INDEX {_quote(source)} TO {_quote(target)}")
    return clauses


def _fk_shapes(inspector: Inspector, table: str, schema: str | None) -> dict[str, ForeignKeyShape]:
    result: dict[str, ForeignKeyShape] = {}
    for item in inspector.get_foreign_keys(table):
        name = item.get("name")
        if not name or item["referred_schema"] not in (None, schema):
            raise RuntimeError(f"Unexpected 0037 foreign key target: {table}")
        rule = item.get("options", {})
        result[name] = (
            tuple(item["constrained_columns"]),
            item["referred_table"],
            tuple(item["referred_columns"]),
            rule.get("ondelete"),
            rule.get("onupdate"),
        )
    return result


def _desired_fks(
    manifest: dict[str, TableSchema], table: str, *, legacy: bool
) -> dict[str, ForeignKeyShape]:
    def physical_columns(name: str, columns: list[str]) -> tuple[str, ...]:
        aliases = {new: old for old, new in manifest[name]["aliases"].items()} if legacy else {}
        return tuple(aliases.get(column, column) for column in columns)

    return {
        name: (
            physical_columns(table, foreign["columns"]),
            foreign["table"],
            physical_columns(foreign["table"], foreign["references"]),
            foreign.get("ondelete"),
            foreign.get("onupdate"),
        )
        for name, foreign in manifest[table]["foreign_keys"].items()
    }


def _foreign_clause(name: str, shape: ForeignKeyShape) -> str:
    columns, target, references, delete, update = shape
    clause = (
        f"ADD CONSTRAINT {_quote(name)} FOREIGN KEY ({_column_list(columns)}) "
        f"REFERENCES {_quote(target)} ({_column_list(references)})"
    )
    if delete:
        clause += f" ON DELETE {delete}"
    if update:
        clause += f" ON UPDATE {update}"
    return clause


def _column_definition(name: str, field: Field, default: str | None) -> str:
    field_type = "BOOL" if field["type"] == "tinyint(1)" else field["type"]
    sql = f"{_quote(name)} {field_type}"
    if field["collation"]:
        sql += f" COLLATE {field['collation']}"
    if not field["nullable"]:
        sql += " NOT NULL"
    if default is not None:
        sql += f" DEFAULT {default}"
    return sql


def _switch_table(
    connection: Connection, table: str, schema: TableSchema, index_clauses: list[str]
) -> None:
    """一次原子变更表的列、主键和索引；旧列既不丢弃也不重新生成业务值。"""
    clauses = ["DROP PRIMARY KEY", "ADD COLUMN id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY"]
    aliases = {new: old for old, new in schema["aliases"].items()}
    for name, field in schema["columns"].items():
        if name == "id":
            continue
        default = field["default"]
        column = _column_definition(name, field, default)
        if name in aliases:
            clauses.append(f"CHANGE COLUMN {_quote(aliases[name])} {column}")
        elif not field["old"]:
            if name in _ACTOR_COLUMNS:
                column = _column_definition(name, field, f"'{UNKNOWN_LEGACY}'")
            clauses.append(f"ADD COLUMN {column}")
        elif default is not None and default.strip("'") != field.get("legacy_default"):
            if default.startswith(("CURRENT_TIMESTAMP", "(")):
                clauses.append(f"MODIFY COLUMN {column}")
            else:
                clauses.append(f"ALTER COLUMN {_quote(name)} SET DEFAULT {default}")
    if table == _INSTALLATION:
        clauses.append(f"ADD CONSTRAINT {_SINGLETON_CHECK} CHECK (singleton_key = 1)")
    _alter(connection, table, clauses + index_clauses)


def _backfill_requester_audit(connection: Connection, table: str) -> None:
    """用旧请求令牌追溯真实服务主体，保留用于授权的员工归因及既有时间。"""
    employee_job = "AND requested.kind IN ('TEST', 'VALIDATE')" if table == "veriq_jobs" else ""
    connection.execute(
        sa.text(
            f"UPDATE {_quote(table)} AS requested "
            "LEFT JOIN veriq_service_tokens AS token "
            "ON token.business_id = requested.requester_service_token_id "
            "LEFT JOIN veriq_service_accounts AS account "
            "ON account.business_id = token.service_account_id "
            "AND account.workspace_id = requested.workspace_id "
            "SET requested.created_by = CASE "
            "WHEN account.business_id <> '' THEN CONCAT('SERVICE:', account.business_id) "
            f"WHEN requested.requester_service_token_id IS NULL {employee_job} "
            "AND requested.initiator_user_id <> '' "
            "THEN CONCAT('USER:', requested.initiator_user_id) "
            "ELSE :unknown END, requested.updated_at = requested.updated_at "
            "WHERE requested.created_by = :unknown"
        ),
        {"unknown": UNKNOWN_LEGACY},
    )


def _finalize_audit(connection: Connection, table: str, schema: TableSchema) -> None:
    """从权威旧字段回填已知身份，显式保留历史更新时间。"""
    if table in _SERVICE_REQUEST_TABLES:
        _backfill_requester_audit(connection, table)
    else:
        for column in _ACTOR_COLUMNS:
            source = schema["aliases"].get(column)
            if source is None:
                continue
            connection.execute(
                sa.text(
                    f"UPDATE {_quote(table)} "
                    f"SET {_quote(column)} = CONCAT('USER:', {_quote(source)}), "
                    f"updated_at = updated_at WHERE {_quote(column)} = :unknown "
                    f"AND {_quote(source)} <> ''"
                ),
                {"unknown": UNKNOWN_LEGACY},
            )
    _alter(
        connection,
        table,
        [
            f"ALTER COLUMN {_quote(column)} SET DEFAULT {schema['columns'][column]['default']}"
            for column in _ACTOR_COLUMNS
        ],
    )


def _require_mysql_84(connection: Connection) -> None:
    if connection.dialect.name != "mysql":
        raise RuntimeError("0037 requires MySQL 8.4")
    version, foreign_key_checks = connection.exec_driver_sql(
        "SELECT VERSION(), @@SESSION.foreign_key_checks"
    ).one()
    if not version.startswith("8.4."):
        raise RuntimeError("0037 requires MySQL 8.4")
    if foreign_key_checks != 1:
        raise RuntimeError("0037 requires enabled foreign key checks")
    if (
        connection.exec_driver_sql(
            "SELECT 1 FROM information_schema.table_constraints "
            "WHERE constraint_schema = DATABASE() AND constraint_type = 'CHECK' "
            "AND enforced <> 'YES' LIMIT 1"
        ).first()
        is not None
    ):
        raise RuntimeError("0037 requires enforced CHECK constraints")


def upgrade_physical_schema(connection: Connection, legacy_revision: str) -> None:
    """先全库预检，再拆除旧外键、变更表、恢复并复核约束，最后引导版本表。"""
    _require_mysql_84(connection)
    manifest = cast(
        dict[str, TableSchema],
        json.loads(Path(__file__).with_name("schema_0037.json").read_text(encoding="utf-8")),
    )
    inspector = sa.inspect(connection)
    if set(inspector.get_table_names()) != manifest.keys() | {VERSION_TABLE}:
        raise RuntimeError("Unexpected table set for 0037")
    version_table_old, version_audit_pending = inspect_0037_version_table(
        connection, legacy_revision
    )
    all_columns = _load_columns(connection)
    stages = {
        table: _table_stage(table, schema, all_columns[table], inspector)
        for table, schema in manifest.items()
    }
    has_legacy = "legacy" in stages.values()
    has_converted = any(stage != "legacy" for stage in stages.values())
    initial_installation_key = "id" if stages[_INSTALLATION] == "legacy" else "singleton_key"
    if (
        connection.exec_driver_sql(
            f"SELECT 1 FROM {_INSTALLATION} WHERE {_quote(initial_installation_key)} <> 1 LIMIT 1"
        ).first()
        is not None
    ):
        raise RuntimeError("Unexpected installation singleton key for 0037")
    index_clauses = {
        table: _index_transition(
            table, schema, _indexes(inspector, table), legacy=stages[table] == "legacy"
        )
        for table, schema in manifest.items()
    }
    foreign_keys = {
        table: _fk_shapes(inspector, table, inspector.default_schema_name) for table in manifest
    }
    for table, current in foreign_keys.items():
        desired = _desired_fks(manifest, table, legacy=has_legacy)
        if Counter(current.values()) - Counter(desired.values()) or (
            has_legacy and has_converted and current
        ):
            raise RuntimeError(f"Unexpected 0037 foreign keys: {table}")

    if has_legacy:
        for table, current in foreign_keys.items():
            _alter(connection, table, [f"DROP FOREIGN KEY {_quote(name)}" for name in current])
            current.clear()
    for table, schema in manifest.items():
        if stages[table] == "legacy":
            _switch_table(connection, table, schema, index_clauses[table])
    # 全部业务键换名后才关联服务令牌，重入时同样不会混用旧 id 和 business_id。
    for table, schema in manifest.items():
        if stages[table] != "converted":
            _finalize_audit(connection, table, schema)

    # MySQL 用开启的外键校验重建约束并验证所有已有记录，包括工作区复合引用。
    for table, current in foreign_keys.items():
        remaining = Counter(current.values())
        missing: list[str] = []
        for name, shape in _desired_fks(manifest, table, legacy=False).items():
            if remaining[shape]:
                remaining[shape] -= 1
            else:
                missing.append(_foreign_clause(name, shape))
        _alter(connection, table, missing)

    inspector.clear_cache()
    final_columns = _load_columns(connection)
    for table, schema in manifest.items():
        if _table_stage(table, schema, final_columns[table], inspector) != "converted":
            raise RuntimeError(f"Incomplete 0037 physical schema: {table}")
        _index_transition(table, schema, _indexes(inspector, table), legacy=False)
        actual_fks = _fk_shapes(inspector, table, inspector.default_schema_name)
        desired_fks = _desired_fks(manifest, table, legacy=False)
        if Counter(actual_fks.values()) != Counter(desired_fks.values()):
            raise RuntimeError(f"Incomplete 0037 foreign keys: {table}")

    bootstrap_0037_version_table(connection, old=version_table_old, pending=version_audit_pending)
    if (version_table_old or version_audit_pending) and any(
        inspect_0037_version_table(connection, legacy_revision)
    ):
        raise RuntimeError("Incomplete 0037 Alembic version table")

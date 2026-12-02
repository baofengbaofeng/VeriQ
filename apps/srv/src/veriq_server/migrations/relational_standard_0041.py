"""冻结 MySQL 表布局，并以原生外键恢复已登记的业务引用。"""

from collections import defaultdict
from functools import cache
from hashlib import sha256
import json
from pathlib import Path
import re
from typing import TypedDict, cast

from sqlalchemy.engine import Connection

from .logical_references_0040 import (
    _catalog as reference_catalog,
    _require_matching_witnesses,
    _require_valid_references,
    current_schema_shapes as previous_shapes,
    expected_trigger_definition,
    installed_trigger_definitions,
    reference_triggers,
)
from .optional_schema_0038 import _q, expected_optional_triggers
from .schema_0038_checks import read_shapes, shape_digest

REVISION = "0041_relational_standard"
AUTO_INCREMENT_FLOOR = 10000
_DELETED = "deleted"
_TAIL = (_DELETED, "created_by", "created_at", "updated_by", "updated_at")
_VARCHAR = re.compile(r"varchar\((\d+)\)")
_WIDTHS = {10, 16, 45, 100, 200, 255, 512}
_COMMENT = " COMMENT '"
_TABLE_COLUMNS = """
    SELECT table_name, column_name, column_type, column_comment
    FROM information_schema.columns
    WHERE table_schema=DATABASE() ORDER BY table_name, ordinal_position
"""
_TABLE_COMMENTS = """
    SELECT table_name, table_comment FROM information_schema.tables WHERE table_schema=DATABASE()
"""


class _Table(TypedDict):
    comment: str
    columns: dict[str, str]


class _Plan(TypedDict):
    tables: dict[str, _Table]
    signatures: dict[str, str]


@cache
def _plan() -> _Plan:
    return cast(_Plan, json.loads(Path(__file__).with_name("schema_0041.json").read_text()))


def current_schema_shapes() -> tuple[dict[str, str], frozenset[str]]:
    return _plan()["signatures"], previous_shapes()[1]


@cache
def physical_foreign_keys() -> dict[str, dict[str, list[list[object]]]]:
    """沿用 0040 冻结的复合列和删除动作，为 MySQL 分配确定且唯一的约束名。"""
    result: dict[str, dict[str, list[list[object]]]] = {}
    names: set[str] = set()
    for table, constraints in sorted(reference_catalog()["relations"].items()):
        named: dict[str, list[list[object]]] = {}
        for old_name, parts in sorted(constraints.items()):
            columns = "_".join(part[1] for part in parts)
            name = f"fk_{table.removeprefix('veriq_')}_{columns}"
            if len(name) > 64 or name in names:
                digest = sha256(f"{table}\0{old_name}".encode()).hexdigest()[:10]
                name = f"{name[:53].rstrip('_')}_{digest}"
            if name in names:
                raise RuntimeError("Duplicate 0041 foreign key name")
            names.add(name)
            named[name] = parts
        result[table] = named
    return result


def _constraint(name: str, rows: list[list[object]]) -> str:
    child = ", ".join(_q(str(row[1])) for row in rows)
    parent = ", ".join(_q(str(row[3])) for row in rows)
    return (
        f"ADD CONSTRAINT {_q(name)} FOREIGN KEY ({child}) "
        f"REFERENCES {_q(str(rows[0][2]))} ({parent}) ON DELETE {rows[0][4]} "
        f"ON UPDATE {rows[0][5]}"
    )


def _column_comment(definition: str) -> str:
    return definition.rsplit(_COMMENT, 1)[1].removesuffix("'")


def layout_violations(connection: Connection) -> set[str]:
    """实际位次与英文注释单独核对，不能由旧版按列名排序的哈希代替。"""
    columns: dict[str, list[tuple[str, str, str]]] = defaultdict(list)
    for table, column, dtype, comment in connection.exec_driver_sql(_TABLE_COLUMNS):
        columns[table].append((column, dtype, comment))
    comments = dict(connection.exec_driver_sql(_TABLE_COMMENTS).tuples().all())
    invalid = set(comments) ^ _plan()["tables"].keys()
    for name, table in _plan()["tables"].items():
        fields = columns[name]
        order = tuple(column for column, _, _ in fields)
        if (
            order != tuple(table["columns"])
            or order[:1] != ("id",)
            or order[-5:] != _TAIL
            or comments.get(name) != table["comment"]
            or any(
                note != _column_comment(table["columns"][column])
                or (
                    (width := _VARCHAR.fullmatch(dtype)) is not None
                    and int(width[1]) not in _WIDTHS
                )
                for column, dtype, note in fields
            )
        ):
            invalid.add(name)
    return invalid


def _layout_ddl(table: _Table, first_pass: bool, sequence: int) -> list[str]:
    clauses = []
    previous: str | None = None
    for name, definition in table["columns"].items():
        operation = "ADD" if name == _DELETED and first_pass else "MODIFY"
        position = "FIRST" if previous is None else f"AFTER {_q(previous)}"
        clauses.append(f"{operation} COLUMN {_q(name)} {definition} {position}")
        previous = name
    return [
        *clauses,
        f"COMMENT='{table['comment']}'",
        f"AUTO_INCREMENT={max(AUTO_INCREMENT_FLOOR, sequence)}",
    ]


def _alter(connection: Connection, table: str, clauses: list[str]) -> None:
    if clauses:
        connection.exec_driver_sql(f"ALTER TABLE {_q(table)} " + ", ".join(clauses))


def _trigger_state(connection: Connection) -> dict[str, tuple[str, str, str]]:
    expected = expected_optional_triggers()
    old = reference_triggers()
    actual = installed_trigger_definitions(connection)
    if set(actual) - expected.keys() - old.keys() or any(
        actual.get(name) != expected_trigger_definition(spec) for name, spec in expected.items()
    ):
        raise RuntimeError("0041 missing or unexpected witness trigger")
    if any(actual[name] != expected_trigger_definition(old[name]) for name in actual.keys() & old):
        raise RuntimeError("0041 unexpected reference trigger definition")
    return actual


def upgrade_relational_standard(connection: Connection) -> None:
    """先停写并核对现有行，再逐表变更并建立外键，最后去掉重复保护。"""
    if connection.exec_driver_sql("SELECT @@SESSION.foreign_key_checks").scalar_one() != 1:
        raise RuntimeError("0041 requires FOREIGN_KEY_CHECKS=1")
    old_signatures, witnesses = previous_shapes()
    target_foreign = physical_foreign_keys()
    target_signatures, _ = current_schema_shapes()
    live = read_shapes(connection)
    if set(live) != set(_plan()["tables"]):
        raise RuntimeError("0041 unexpected table inventory")
    layouts = layout_violations(connection)
    triggers = _trigger_state(connection)
    previous = set()
    for name, shape in live.items():
        stored = shape["foreign_keys"]
        digest = shape_digest(
            {**shape, "foreign_keys": {}}, retain_table_collation=name in witnesses
        )
        if digest == old_signatures[name] and not stored:
            previous.add(name)
        elif (
            name in layouts
            or digest != target_signatures[name]
            or any(value != target_foreign.get(name, {}).get(key) for key, value in stored.items())
        ):
            raise RuntimeError(f"0041 unexpected starting table definition: {name}")
    _require_valid_references(connection)
    _require_matching_witnesses(connection)
    for name in sorted(previous):
        sql = connection.exec_driver_sql(f"SHOW CREATE TABLE {_q(name)}").one()[1]
        sequence = re.search(r"\bAUTO_INCREMENT=(\d+)", sql)
        clauses = _layout_ddl(
            _plan()["tables"][name],
            name != "veriq_ai_providers",
            int(sequence[1]) if sequence else 0,
        )
        check = _q(f"ck_{name.removeprefix('veriq_')}_deleted")
        _alter(connection, name, [*clauses, f"ADD CONSTRAINT {check} CHECK (deleted IN (0,1))"])
    for name, expected in target_foreign.items():
        _alter(
            connection,
            name,
            [
                _constraint(key, rows)
                for key, rows in expected.items()
                if key not in live[name]["foreign_keys"]
            ],
        )
    for name in sorted(triggers.keys() & reference_triggers()):
        connection.exec_driver_sql(f"DROP TRIGGER {_q(name)}")
    if layout_violations(connection):
        raise RuntimeError("0041 incomplete table layout")
    for name, shape in read_shapes(connection).items():
        digest = shape_digest(
            {**shape, "foreign_keys": {}}, retain_table_collation=name in witnesses
        )
        if digest != target_signatures[name] or shape["foreign_keys"] != target_foreign.get(
            name, {}
        ):
            raise RuntimeError(f"0041 incomplete table definition: {name}")

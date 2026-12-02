"""以冻结的 0039 关联目录安装事务锁定约束并移除物理外键。"""

from collections import defaultdict
from dataclasses import dataclass
from functools import lru_cache
import json
from pathlib import Path
from typing import Any, TypedDict, cast

from sqlalchemy.engine import Connection

from .optional_schema_0038 import (
    OptionalTrigger,
    _manifest,
    _q,
    _same_field,
    _trigger,
    expected_optional_triggers,
)
from .schema_0038_checks import read_shapes, shape_digest

RESTORE_REFERENCE_VARIABLE = "@veriq_restore_references"
_RESTORE = (
    f"(COALESCE({RESTORE_REFERENCE_VARIABLE},0)=1 "
    "AND (IS_USED_LOCK(CONCAT('veriq_migrate_', LEFT(SHA2(DATABASE(),256),48))) <=> CONNECTION_ID()))"
)
_CHILD_ERROR = (
    "SIGNAL SQLSTATE '23000' SET MYSQL_ERRNO=1452, "
    "MESSAGE_TEXT='Cannot add or update a child row: foreign key constraint fails';"
)
_PARENT_ERROR = (
    "SIGNAL SQLSTATE '23000' SET MYSQL_ERRNO=1451, "
    "MESSAGE_TEXT='Cannot delete or update a parent row: foreign key constraint fails';"
)
# MySQL 在重写 jobs 表时把既有 ASCII 列 CHECK 中的字面量由 utf8mb4 规范化为 ascii。
_JOBS_BEFORE_ALTER = "0ed644ee70f4a7fce1392f70af6cee69aca15a213e786a277abb3d04670f683b"


class _Catalog(TypedDict):
    relations: dict[str, dict[str, list[list[Any]]]]
    signatures: dict[str, str]


@lru_cache(maxsize=1)
def _catalog() -> _Catalog:
    return cast(
        _Catalog,
        json.loads(Path(__file__).with_name("schema_0040.json").read_text(encoding="utf-8")),
    )


def current_schema_shapes() -> tuple[dict[str, str], frozenset[str]]:
    signatures = _catalog()["signatures"]
    witnesses = frozenset(relation["name"] for relation in _manifest()["relations"])
    return signatures, witnesses


def installed_trigger_definitions(connection: Connection) -> dict[str, tuple[str, str, str]]:
    """读取实际触发器的归属、时机和 SQL 正文。"""
    return {
        name: (table, timing + " " + manipulation, " ".join(body.split()))
        for name, table, timing, manipulation, body in connection.exec_driver_sql(
            "SELECT TRIGGER_NAME,EVENT_OBJECT_TABLE,ACTION_TIMING,EVENT_MANIPULATION,ACTION_STATEMENT "
            "FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()"
        )
    }


def expected_trigger_definition(spec: OptionalTrigger) -> tuple[str, str, str]:
    return spec.table, spec.timing_event, " ".join(spec.statement.split())


@dataclass(frozen=True)
class Reference:
    child: str
    parent: str
    columns: tuple[tuple[str, str], ...]
    cascade: bool

    def parent_exists(self, row: str) -> str:
        match = " AND ".join(
            f"p.{_q(remote)} = {row}.{_q(local)}" for local, remote in self.columns
        )
        return f"EXISTS (SELECT 1 FROM {_q(self.parent)} p WHERE {match} FOR SHARE)"

    def child_matches(self, row: str, *, alias: str = "") -> str:
        return " AND ".join(
            f"{alias}{_q(local)} = {row}.{_q(remote)}" for local, remote in self.columns
        )


@lru_cache(maxsize=1)
def _references() -> tuple[Reference, ...]:
    return tuple(
        Reference(
            child,
            parts[0][2],
            tuple((part[1], part[3]) for part in parts),
            parts[0][4] == "CASCADE",
        )
        for child, constraints in _catalog()["relations"].items()
        for parts in constraints.values()
    )


def _changed(columns: tuple[str, ...]) -> str:
    comparisons = " AND ".join(f"(OLD.{_q(col)} <=> NEW.{_q(col)})" for col in columns)
    return f"NOT ({comparisons})"


def _outgoing_check(ref: Reference, *, update: bool) -> str:
    cols = tuple(local for local, _ in ref.columns)
    present = " AND ".join(f"NEW.{_q(col)} IS NOT NULL" for col in cols)
    changed = _changed(cols) + " AND " if update else ""
    return f"IF {changed}{present} AND NOT {ref.parent_exists('NEW')} THEN {_CHILD_ERROR} END IF;"


def _incoming_check(ref: Reference, *, update: bool) -> str:
    cols = tuple(remote for _, remote in ref.columns)
    changed = _changed(cols) + " AND " if update else ""
    matches = ref.child_matches("OLD", alias="c.")
    exists = f"EXISTS (SELECT 1 FROM {_q(ref.child)} c WHERE {matches} FOR SHARE)"
    return f"IF {changed}{exists} THEN {_PARENT_ERROR} END IF;"


@lru_cache(maxsize=1)
def reference_triggers() -> dict[str, OptionalTrigger]:
    outgoing = defaultdict(list)
    incoming = defaultdict(list)
    for ref in _references():
        outgoing[ref.child].append(ref)
        incoming[ref.parent].append(ref)
    triggers = {}
    for table in sorted(outgoing.keys() | incoming.keys()):
        prefix = "trg_ref_" + table.removeprefix("veriq_")
        cascades = [ref for ref in incoming[table] if ref.cascade]
        statements = {
            ("bi", "BEFORE INSERT"): [
                _outgoing_check(ref, update=False) for ref in outgoing[table]
            ],
            ("bu", "BEFORE UPDATE"): [
                *(_outgoing_check(ref, update=True) for ref in outgoing[table]),
                *(_incoming_check(ref, update=True) for ref in incoming[table]),
            ],
            ("bd", "BEFORE DELETE"): [
                _incoming_check(ref, update=False) for ref in incoming[table] if not ref.cascade
            ],
            ("ad", "AFTER DELETE"): [
                f"DELETE FROM {_q(ref.child)} WHERE {ref.child_matches('OLD')};" for ref in cascades
            ],
        }
        for (suffix, timing), checks in statements.items():
            if checks:
                name = f"{prefix}_{suffix}"
                body = " ".join(checks)
                if suffix != "ad":
                    body = f"IF NOT {_RESTORE} THEN {body} END IF;"
                triggers[name] = OptionalTrigger(name, timing, table, body)
    return triggers


def _require_shape(connection: Connection, *, final: bool) -> dict[str, dict[str, Any]]:
    shapes = read_shapes(connection)
    signatures, witnesses = current_schema_shapes()
    previous = _catalog()["relations"]
    if set(shapes) != set(signatures):
        raise RuntimeError("0040 table set does not match the frozen schema")
    existing = {}
    for table, shape in shapes.items():
        foreign = shape["foreign_keys"]
        allowed = {signatures[table]}
        if not final and table == "veriq_jobs":
            allowed.add(_JOBS_BEFORE_ALTER)
        digest = shape_digest(
            {**shape, "foreign_keys": {}}, retain_table_collation=table in witnesses
        )
        if (
            (final and foreign)
            or any(
                previous.get(table, {}).get(name) != definition
                for name, definition in foreign.items()
            )
            or digest not in allowed
        ):
            raise RuntimeError(f"0040 unexpected physical schema for {table}")
        if foreign:
            existing[table] = foreign
    return existing


def _require_valid_references(connection: Connection) -> None:
    for ref in _references():
        matches = " AND ".join(f"p.{_q(remote)}=c.{_q(local)}" for local, remote in ref.columns)
        present = " AND ".join(f"c.{_q(local)} IS NOT NULL" for local, _ in ref.columns)
        if connection.exec_driver_sql(
            f"SELECT 1 FROM {_q(ref.child)} c WHERE {present} "
            f"AND NOT EXISTS (SELECT 1 FROM {_q(ref.parent)} p WHERE {matches}) LIMIT 1"
        ).first():
            raise RuntimeError(f"0040 invalid logical reference from {ref.child} to {ref.parent}")


def _require_matching_witnesses(connection: Connection) -> None:
    for relation in _manifest()["relations"]:
        witness, source = relation["name"], relation["source"]
        flag = _q("has_" + relation["present"])
        matches = (
            " AND ".join(_same_field("p", "w", field) for field in relation["fields"]) or "TRUE"
        )
        invalid = connection.exec_driver_sql(
            f"SELECT 1 FROM {_q(source)} p LEFT JOIN {_q(witness)} w ON w.source_row_id=p.id "
            f"WHERE (p.{flag}=1 AND (w.id IS NULL OR NOT ({matches}))) "
            f"OR (p.{flag}=0 AND w.id IS NOT NULL) LIMIT 1"
        ).first()
        if invalid:
            raise RuntimeError(f"0040 witness does not match source: {witness}")


def upgrade_logical_references(connection: Connection) -> None:
    """先核验现有数据并重建完整保护，再删除物理键。允许从已完成部分 DDL 的版本重跑。"""
    existing = _require_shape(connection, final=False)
    _require_valid_references(connection)
    _require_matching_witnesses(connection)
    original_guards = expected_optional_triggers()
    replacement_guards = reference_triggers()
    installed = installed_trigger_definitions(connection)
    if set(installed) - original_guards.keys() - replacement_guards.keys():
        raise RuntimeError("0040 unrecognized existing trigger")
    for name, spec in original_guards.items():
        if installed.get(name) != expected_trigger_definition(spec):
            raise RuntimeError(f"0040 unexpected witness trigger: {name}")
    for trigger in replacement_guards.values():
        _trigger(connection, set(installed), trigger)
    for table, foreign in existing.items():
        drops = ", ".join(f"DROP FOREIGN KEY {_q(name)}" for name in foreign)
        connection.exec_driver_sql(f"ALTER TABLE {_q(table)} {drops}")
    _require_shape(connection, final=True)

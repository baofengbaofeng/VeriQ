"""0038 在停写期间规范化可选字段。冻结的声明独立于运行版本的 ORM 模型。"""

from collections import defaultdict
from dataclasses import dataclass
import json
import logging
from pathlib import Path
from typing import Any, cast

from sqlalchemy import Connection, inspect

from .schema_0038_checks import verify_stage

_LOG = logging.getLogger(__name__)
_BATCH = 1000


def _q(name: str) -> str:
    return "`" + name.replace("`", "``") + "`"


def _same_field(left: str, right: str, name: str) -> str:
    # ascii_bin 等 PAD SPACE 排序规则把尾随空格视为相同；投影必须与来源逐字节一致。
    return f"CAST({left}.{_q(name)} AS BINARY) <=> CAST({right}.{_q(name)} AS BINARY)"


def _names(names: list[str]) -> str:
    return ", ".join(map(_q, names))


def _alter(conn: Connection, table: str, clauses: list[str]) -> None:
    if clauses:
        conn.exec_driver_sql(f"ALTER TABLE {_q(table)} " + ", ".join(clauses))


def _index_names(conn: Connection, table: str) -> set[str]:
    rows = conn.exec_driver_sql(f"SHOW INDEX FROM {_q(table)}").mappings()
    return {str(row["Key_name"]) for row in rows}


def _indexes(conn: Connection, table: str, indexes: dict[str, str]) -> None:
    current = _index_names(conn, table)
    for name, ddl in indexes.items():
        if name not in current:
            conn.exec_driver_sql(ddl)


def _prepare(conn: Connection, table: str, spec: dict[str, Any]) -> None:
    """为原始值增加暂存标记，移交将由新关系表承接的约束。"""
    inspector = inspect(conn)
    columns = {c["name"]: c for c in inspector.get_columns(table)}
    fields = list(spec["fields"])
    first = "has_" + fields[0]
    if first in columns and not columns[first]["nullable"]:
        return
    checks = {c["name"] for c in inspector.get_check_constraints(table)}
    foreign = {c["name"] for c in inspector.get_foreign_keys(table)}
    _alter(
        conn,
        table,
        [
            *(
                f"ADD COLUMN {_q('has_' + f)} BOOLEAN NULL"
                for f in fields
                if "has_" + f not in columns
            ),
            *(f"DROP CHECK {_q(n)}" for n in spec["drop_checks"] if n in checks),
            *(f"DROP FOREIGN KEY {_q(n)}" for n in spec["drop_fk"] if n in foreign),
        ],
    )
    _indexes(conn, table, spec["indexes"])


def _convert(conn: Connection, table: str, spec: dict[str, Any]) -> None:
    fields = spec["fields"]
    first = "has_" + next(iter(fields))
    columns = {c["name"]: c for c in inspect(conn).get_columns(table)}
    if not columns[first]["nullable"]:
        return
    existing = _index_names(conn, table)
    _alter(conn, table, [f"DROP INDEX {_q(n)}" for n in spec["drop_unique"] if n in existing])
    assignments = []
    for field, details in fields.items():
        assignments.extend(
            [
                f"{_q('has_' + field)} = ({_q(field)} IS NOT NULL)",
                f"{_q(field)} = COALESCE({_q(field)}, {details['empty']})",
            ]
        )
    # 保留旧行的真实修改时间。
    assignments.append("updated_at = updated_at")
    cursor = 0
    while True:
        end = conn.exec_driver_sql(
            f"SELECT MAX(id) FROM (SELECT id FROM {_q(table)} WHERE id > {cursor} "
            f"AND {_q(first)} IS NULL ORDER BY id LIMIT {_BATCH}) AS batch_ids"
        ).scalar()
        if end is None:
            break
        conn.exec_driver_sql(
            f"UPDATE {_q(table)} SET {', '.join(assignments)} WHERE id > {cursor} AND id <= {int(end)} "
            f"AND {_q(first)} IS NULL"
        )
        conn.exec_driver_sql("COMMIT")
        cursor = int(end)
        _LOG.info("0038 normalized %s through row %s", table, cursor)
    # 同一条原子 ALTER 同时收紧该表字段和检查，标记非空表示这个阶段已完成。
    _alter(
        conn,
        table,
        [
            *("MODIFY COLUMN " + f["column"] for f in fields.values()),
            *(f"MODIFY COLUMN {_q('has_' + f)} BOOLEAN NOT NULL DEFAULT 0" for f in fields),
            *(f"ADD CONSTRAINT {_q(name)} CHECK ({sql})" for name, sql in spec["checks"].items()),
        ],
    )


def _relation_columns(relation: dict[str, Any]) -> list[str]:
    return [
        "source_row_id",
        *relation["fields"],
        "created_at",
        "updated_at",
        "created_by",
        "updated_by",
    ]


def _backfill(conn: Connection, rel: dict[str, Any]) -> None:
    table, source = _q(rel["name"]), _q(rel["source"])
    flag = _q("has_" + rel["present"])
    names = _relation_columns(rel)
    values = ["p.id", *["p." + _q(v) for v in names[1:]]]
    cursor = 0
    while True:
        end = conn.exec_driver_sql(
            f"SELECT MAX(id) FROM (SELECT id FROM {source} WHERE id > {cursor} AND {flag} = 1 "
            f"ORDER BY id LIMIT {_BATCH}) AS batch_ids"
        ).scalar()
        if end is None:
            break
        conn.exec_driver_sql(
            f"INSERT INTO {table} ({_names(names)}) SELECT {', '.join(values)} FROM {source} AS p "
            f"LEFT JOIN {table} AS w ON w.source_row_id = p.id WHERE p.{flag} = 1 "
            f"AND p.id > {cursor} AND p.id <= {int(end)} AND w.source_row_id IS NULL"
        )
        conn.exec_driver_sql("COMMIT")
        cursor = int(end)
        _LOG.info("0038 backfilled %s through source row %s", rel["name"], cursor)
    comparisons = " AND ".join(_same_field("w", "p", f) for f in rel["fields"])
    mismatch = conn.exec_driver_sql(
        f"SELECT w.id FROM {table} w LEFT JOIN {source} p ON p.id=w.source_row_id "
        f"WHERE p.id IS NULL OR p.{flag}=0 OR NOT ({comparisons}) LIMIT 1"
    ).first()
    if mismatch:
        raise RuntimeError(
            f"0038 inconsistent existing witness in {rel['name']}, row {mismatch[0]}"
        )


@dataclass(frozen=True)
class OptionalTrigger:
    name: str
    timing_event: str
    table: str
    body: str

    @property
    def statement(self) -> str:
        return f"BEGIN {self.body} END"


def _trigger(conn: Connection, installed: set[str], trigger: OptionalTrigger) -> None:
    name = trigger.name
    # 停写且持有迁移锁时可以重装中断留下的部分触发器，保证版本定义一致。
    if name in installed:
        conn.exec_driver_sql(f"DROP TRIGGER {_q(name)}")
    conn.exec_driver_sql(
        f"CREATE TRIGGER {_q(name)} {trigger.timing_event} ON {_q(trigger.table)} FOR EACH ROW {trigger.statement}"
    )


def _guard_definitions(rel: dict[str, Any]) -> list[OptionalTrigger]:
    """关系行仅能与真实来源一致；锁定读取使并发直接写无法利用旧快照破坏映射。"""
    flag = _q("has_" + rel["present"])
    fields = rel["fields"]
    table = rel["name"]
    source = _q(rel["source"])
    signal = "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source';"

    def matches(row: str) -> str:
        tests = [f"p.id = {row}.source_row_id", f"p.{flag} = 1"]
        tests.extend(_same_field("p", row, f) for f in fields)
        return f"EXISTS (SELECT 1 FROM {source} p WHERE {' AND '.join(tests)} FOR SHARE)"

    prefix = "trg_" + table.removeprefix("veriq_")
    same = " AND ".join(_same_field("OLD", "NEW", f) for f in ["source_row_id", *fields])
    return [
        OptionalTrigger(
            prefix + "_bi", "BEFORE INSERT", table, f"IF NOT {matches('NEW')} THEN {signal} END IF;"
        ),
        OptionalTrigger(
            prefix + "_bu",
            "BEFORE UPDATE",
            table,
            f"IF NOT ({same}) OR NOT {matches('NEW')} THEN {signal} END IF;",
        ),
        OptionalTrigger(
            prefix + "_bd", "BEFORE DELETE", table, f"IF {matches('OLD')} THEN {signal} END IF;"
        ),
    ]


def _guards(conn: Connection, installed: set[str], rel: dict[str, Any]) -> None:
    for trigger in _guard_definitions(rel):
        _trigger(conn, installed, trigger)


def _source_definitions(source: str, relations: list[dict[str, Any]]) -> list[OptionalTrigger]:
    inserts: list[str] = []
    removals: list[str] = []
    replacements: list[str] = []
    for rel in relations:
        table = _q(rel["name"])
        flag = _q("has_" + rel["present"])
        fields = rel["fields"]
        names = _relation_columns(rel)
        source_values = ["NEW.id", *["NEW." + _q(f) for f in fields]]

        def insertion(fresh: bool) -> str:
            audits = (
                ["NEW.created_at", "NEW.updated_at", "NEW.created_by", "NEW.updated_by"]
                if fresh
                else ["NEW.updated_at", "NEW.updated_at", "NEW.updated_by", "NEW.updated_by"]
            )
            return f"INSERT INTO {table} ({_names(names)}) VALUES ({', '.join(source_values + audits)});"

        changed = " OR ".join("NOT (" + _same_field("OLD", "NEW", f) + ")" for f in fields)
        inserts.append(f"IF NEW.{flag} = 1 THEN {insertion(True)} END IF;")
        removals.append(
            f"IF OLD.{flag}=1 AND (NEW.{flag}=0 OR {changed}) THEN "
            f"DELETE FROM {table} WHERE source_row_id=OLD.id; END IF;"
        )
        replacements.append(
            f"IF NEW.{flag}=1 AND (OLD.{flag}=0 OR {changed}) THEN {insertion(False)} END IF;"
        )
    prefix = "trg_" + source.removeprefix("veriq_") + "_relations"
    # 先清理依赖投递的已读记录，然后按依赖顺序重新创建关系。
    return [
        OptionalTrigger(prefix + "_ai", "AFTER INSERT", source, " ".join(inserts)),
        OptionalTrigger(
            prefix + "_au", "AFTER UPDATE", source, " ".join([*reversed(removals), *replacements])
        ),
    ]


def _manifest() -> dict[str, Any]:
    return cast(
        dict[str, Any],
        json.loads(Path(__file__).with_name("schema_0038.json").read_text(encoding="utf-8")),
    )


def expected_optional_triggers() -> dict[str, OptionalTrigger]:
    """对外提供冻结的 0038 触发器定义，供就绪检查验证时机、事件、来源表和完整正文。"""
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    triggers = []
    for relation in _manifest()["relations"]:
        triggers.extend(_guard_definitions(relation))
        groups[relation["source"]].append(relation)
    for source, relations in groups.items():
        triggers.extend(_source_definitions(source, relations))
    return {trigger.name: trigger for trigger in triggers}


def _preflight_history(conn: Connection) -> None:
    """先检查旧版本可写入、但无法证明完整计划或活动编译期限的组合。"""
    for table, fields in (
        ("veriq_runs", ("plan_id", "plan_revision", "plan_sequence")),
        ("veriq_jobs", ("server_compile_expires_at",)),
    ):
        columns = {c["name"] for c in inspect(conn).get_columns(table)}
        presence = []
        for field in fields:
            legacy = f"({_q(field)} IS NOT NULL)"
            flag = "has_" + field
            presence.append(f"COALESCE({_q(flag)}, {legacy})" if flag in columns else legacy)
        if table == "veriq_runs":
            mismatch = f"{presence[0]} <> {presence[1]} OR {presence[0]} <> {presence[2]}"
        else:
            mismatch = f"{presence[0]} = 1 AND state <> 'RUNNING'"
        row = conn.exec_driver_sql(
            f"SELECT business_id FROM {_q(table)} WHERE {mismatch} LIMIT 1"
        ).first()
        if row:
            raise RuntimeError(f"0038 inconsistent historical state: {table}.{row[0]}")


def upgrade_optional_schema(conn: Connection) -> None:
    manifest = _manifest()
    verify_stage(conn, manifest, final=False)
    _preflight_history(conn)
    for table, spec in manifest["sources"].items():
        _prepare(conn, table, spec)
    for table, spec in manifest["sources"].items():
        _convert(conn, table, spec)
    existing = set(inspect(conn).get_table_names())
    installed = set(
        conn.exec_driver_sql(
            "SELECT trigger_name FROM information_schema.triggers WHERE trigger_schema=DATABASE()"
        ).scalars()
    )
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for rel in manifest["relations"]:
        if rel["name"] not in existing:
            conn.exec_driver_sql(rel["ddl"])
        _backfill(conn, rel)
        _guards(conn, installed, rel)
        groups[rel["source"]].append(rel)
    for source, relations in groups.items():
        for trigger in _source_definitions(source, relations):
            _trigger(conn, installed, trigger)
    verify_stage(conn, manifest, final=True)

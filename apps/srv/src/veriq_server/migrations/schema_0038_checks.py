"""0038 停写升级的实库结构指纹。只收集定义，不读取行数、索引基数或自增进度。"""

from hashlib import sha256
import json
from typing import Any

from sqlalchemy import Connection

# 每个查询的头两列为表名及对象名。列序与外键顺序均显式保留。
_QUERIES = {
    "tables": """SELECT table_name, 'definition', engine, table_collation
        FROM information_schema.tables WHERE table_schema=DATABASE()""",
    "columns": """SELECT table_name, column_name, column_type, collation_name, is_nullable,
        column_default, extra, generation_expression
        FROM information_schema.columns WHERE table_schema=DATABASE()""",
    "indexes": """SELECT table_name, index_name, seq_in_index, column_name, non_unique, index_type,
        collation, sub_part, is_visible, expression FROM information_schema.statistics
        WHERE table_schema=DATABASE() ORDER BY table_name, index_name, seq_in_index""",
    "foreign_keys": """SELECT k.table_name, k.constraint_name, k.ordinal_position, k.column_name,
        k.referenced_table_name, k.referenced_column_name, r.delete_rule, r.update_rule,
        k.referenced_table_schema=DATABASE()
        FROM information_schema.key_column_usage k JOIN information_schema.referential_constraints r
        ON k.constraint_schema=r.constraint_schema AND k.table_name=r.table_name AND k.constraint_name=r.constraint_name
        WHERE k.table_schema=DATABASE() ORDER BY k.table_name,k.constraint_name,k.ordinal_position""",
    "checks": """SELECT t.table_name, c.constraint_name, c.check_clause, t.enforced
        FROM information_schema.check_constraints c JOIN information_schema.table_constraints t
        ON t.constraint_schema=c.constraint_schema AND t.constraint_name=c.constraint_name
        WHERE t.table_schema=DATABASE() AND t.constraint_type='CHECK'""",
}

Shape = dict[str, dict[str, list[list[Any]]]]


def read_shapes(conn: Connection) -> dict[str, Shape]:
    """一次读取各类定义，按名称关联；物理行号或框架表的出现顺序不参与比对。"""
    result: dict[str, Shape] = {}
    for kind, sql in _QUERIES.items():
        for table, name, *data in conn.exec_driver_sql(sql):
            shape = result.setdefault(table, {key: {} for key in _QUERIES})
            shape[kind].setdefault(name, []).append(data)
    return result


def shape_digest(shape: Shape, *, retain_table_collation: bool = True) -> str:
    if not retain_table_collation:
        # 原表保留本身的默认排序规则；每一列的实际排序规则仍参与比较。
        engine = shape["tables"]["definition"][0][0]
        shape = {**shape, "tables": {"definition": [[engine]]}}
    body = json.dumps(shape, sort_keys=True, ensure_ascii=True, separators=(",", ":"))
    return sha256(body.encode("ascii")).hexdigest()


def verify_stage(conn: Connection, manifest: dict[str, Any], *, final: bool) -> None:
    """新表必须是完整原子 CREATE 的结果；原表只接受 0037、目标或冻结 DDL 阶段的结构。"""
    if conn.exec_driver_sql("SELECT @@SESSION.foreign_key_checks").scalar_one() != 1:
        raise RuntimeError("0038 requires FOREIGN_KEY_CHECKS=1 before schema conversion")
    check_flag = conn.exec_driver_sql(
        "SHOW SESSION VARIABLES LIKE 'check_constraint_checks'"
    ).first()
    if check_flag and str(check_flag[1]).upper() not in ("ON", "1"):
        raise RuntimeError("0038 requires CHECK constraints to be enforced")
    shapes = read_shapes(conn)
    witnesses = {r["name"] for r in manifest["relations"]}
    for name, stages in manifest["physical_shapes"].items():
        shape = shapes.get(name)
        if shape is None and name in witnesses and not final:
            continue
        actual = (
            shape_digest(shape, retain_table_collation=name in witnesses)
            if shape is not None
            else "missing"
        )
        allowed = {stages["final"]}
        if not final:
            allowed.update(stages.get("stages", ()))
        if actual not in allowed:
            raise RuntimeError(f"0038 unexpected physical schema for {name}: {actual}")

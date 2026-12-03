"""对照发行包的冻结结构核对真实 MySQL 表、原生外键、派生触发器及两份迁移头记录。"""

from collections.abc import Collection
from functools import cache
from typing import TYPE_CHECKING

from django.db.migrations.loader import MigrationLoader

from srv.config.django_setup import setup_django
from srv.migrations.mysql_initial import (
    APP_LABEL,
    AUDITED_TABLE,
    RECORDER_TABLE,
    RESTORE_REFERENCE_VARIABLE,
    initial_inventory,
)
from srv.persistence.schema_inspection import (
    SchemaViolation,
    read_signatures,
    read_trigger_signatures,
)

if TYPE_CHECKING:
    from django.db.backends.base.base import BaseDatabaseWrapper
    from django.db.backends.utils import CursorWrapper


@cache
def expected_tables() -> frozenset[str]:
    """返回管理及备份的完整物理表名，包括应用迁移审计表，内部 Django 框架记录器单独核对。"""
    return frozenset(initial_inventory()["tables"]) - {RECORDER_TABLE}


@cache
def witness_tables() -> frozenset[str]:
    """返回冻结的可选关系见证表名，恢复时据此区分原始业务行及由触发器重建并单独核对的派生关联行。"""
    return frozenset(initial_inventory()["witnesses"])


@cache
def packaged_heads() -> tuple[str, ...]:
    """从已注册的 Django 迁移图读取发行包当前叶节点，无需数据库即可取得原生迁移头。"""
    setup_django()
    graph = MigrationLoader(None).graph
    return tuple(f"{app}.{name}" for app, name in graph.leaf_nodes(APP_LABEL))


def recorder_rows(cursor: "CursorWrapper") -> tuple[tuple[str, str], ...]:
    """从同一 MySQL 会话读取 Django 已记录的迁移，保留重复行供就绪检查或初始化拒绝。"""
    cursor.execute(f"SELECT app, name FROM `{RECORDER_TABLE}` ORDER BY app, name")
    return tuple(cursor.fetchall())


def audited_rows(cursor: "CursorWrapper") -> tuple[tuple[str, int], ...]:
    """读取发行版本和逻辑删除标记，为就绪和恢复保留重复行及逻辑删除项，以便核对真实迁移记录的漂移。"""
    cursor.execute(f"SELECT version_num, deleted FROM `{AUDITED_TABLE}` ORDER BY version_num")
    return tuple(cursor.fetchall())


def installed_heads(connection: "BaseDatabaseWrapper") -> tuple[str, ...]:
    """当且仅当框架及应用审计记录均等于当前发行头时返回完整迁移头，缺表和未完成安装返回空元组。"""
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE() "
            "AND table_type='BASE TABLE' AND table_name IN (%s, %s)",
            (RECORDER_TABLE, AUDITED_TABLE),
        )
        if len(cursor.fetchall()) != 2:
            return ()
        applied = tuple(f"{app}.{name}" for app, name in recorder_rows(cursor))
        audited = audited_rows(cursor)
    expected = packaged_heads()
    return (
        expected if applied == expected and audited == tuple((head, 0) for head in expected) else ()
    )


def schema_session_violations(cursor: "CursorWrapper") -> set[SchemaViolation]:
    """核对当前维护会话的外键和检查约束门禁、恢复特权开关以及派生关系依赖的数据库默认排序规则。"""
    cursor.execute(
        f"SELECT @@SESSION.foreign_key_checks, COALESCE({RESTORE_REFERENCE_VARIABLE}, 0), "
        "(SELECT default_collation_name FROM information_schema.schemata WHERE schema_name=DATABASE())"
    )
    foreign_keys, restoring, collation = cursor.fetchone()
    issues = set()
    if foreign_keys != 1:
        issues.add(SchemaViolation("database", 8, "foreign_key_checks"))
    if restoring != 0:
        issues.add(SchemaViolation("database", 8, "restore_references"))
    if collation != initial_inventory()["database_collation"]:
        issues.add(SchemaViolation("database", 8, "database_collation"))
    cursor.execute("SHOW SESSION VARIABLES LIKE 'check_constraint_checks'")
    check_gate = cursor.fetchone()
    if check_gate and str(check_gate[1]).upper() not in {"ON", "1"}:
        issues.add(SchemaViolation("database", 8, "check_constraint_checks"))
    return issues


def inspect_schema_integrity(
    connection: "BaseDatabaseWrapper", declared_tables: Collection[str] | None = None
) -> set[SchemaViolation]:
    """批量比较实际库与发行指纹，使用独立的物理定义和触发器签名识别改列、缺约束或未发布对象。"""
    inventory = initial_inventory()
    frozen_tables = inventory["tables"]
    frozen_triggers = inventory["triggers"]
    with connection.cursor() as cursor:
        issues = schema_session_violations(cursor)
        actual_tables = read_signatures(cursor)
        actual_triggers = read_trigger_signatures(cursor)
    if declared_tables is not None:
        application_tables = frozen_tables.keys() - {RECORDER_TABLE}
        for name in application_tables ^ set(declared_tables):
            issues.add(SchemaViolation(name, 8, "head_table_set"))
    for name in frozen_tables.keys() ^ actual_tables.keys():
        issues.add(SchemaViolation(name, 0, "table_set"))
    for name in frozen_tables.keys() & actual_tables.keys():
        if frozen_tables[name] != actual_tables[name]:
            issues.add(SchemaViolation(name, 8, "physical_definition"))
    for name in frozen_triggers.keys() | actual_triggers.keys():
        expected = frozen_triggers.get(name)
        actual = actual_triggers.get(name)
        relation = expected or actual
        if expected != actual and relation is not None:
            issues.add(SchemaViolation(relation[0], 8, name))
    return issues

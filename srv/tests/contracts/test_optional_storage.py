"""冻结 MySQL 列和 Django 模型保留缺失、空字节和零之间的差异，也保留可选关系的物理目标。"""

import re

from srv.agent.models import FormReceiptRow
from srv.devices.models import RuntimeBindingRow
from srv.migrations.mysql_initial import initial_inventory, initial_table_statements
from srv.reports.models import ArtifactRow


def test_optional_storage_has_no_nullable_non_document_columns():
    """扫描全部发行建表语句，允许文本与文档表达空值，其余项目列使用非空值和存在标记。"""
    for table, statement in initial_table_statements().items():
        if table == "django_migrations":
            continue
        for name, data_type, definition in re.findall(
            r"(?m)^  `([a-z_0-9]+)` ([a-z]+)([^\n]*)", statement
        ):
            assert "NOT NULL" in definition or data_type in {
                "text",
                "mediumtext",
                "longtext",
                "json",
            }, (table, name)


def test_absence_is_distinct_from_empty_bytes_and_zero():
    """同一空内容可通过存在标记区分已存空字节、未存内联内容以及有效的零修订。"""
    present = ArtifactRow(content=b"", has_content=True)
    absent = ArtifactRow(content=b"", has_content=False)
    assert (
        present.content == absent.content
        and present.has_content
        and not absent.has_content
    )
    zero = FormReceiptRow(revision=0, has_revision=True)
    assert zero.revision == 0 and zero.has_revision


def test_runtime_and_plan_keys_reference_real_typed_relations():
    """检查冻结见证表的实际外键目标和计划序号的唯一列顺序。"""
    tables = initial_table_statements()
    witnesses = initial_inventory()["witnesses"]
    assert "veriq_runtime_user_owners" in witnesses
    owners = tables["veriq_runtime_user_owners"]
    assert set(re.findall(r"REFERENCES `([^\x60]+)`", owners)) == {
        "veriq_runtimes",
        "veriq_users",
    }
    assert "(`plan_id`,`plan_sequence`)" in tables["veriq_run_plans"]


def test_artifact_absence_has_explicit_physical_defaults():
    """内联内容和存在标记对应的物理默认值始终允许空制品记录占位。"""
    statement = initial_table_statements()["veriq_artifacts"]
    assert "`has_content` tinyint(1) NOT NULL DEFAULT '0'" in statement
    assert "`content` longblob NOT NULL DEFAULT (X'')" in statement


def test_missing_runtime_binding_activity_denies_dispatch_by_default():
    """物理绑定缺省为未启用，Django 投影按布尔列读取，而非推断设备自动获准调度。"""
    statement = initial_table_statements()["veriq_runtime_bindings"]
    assert "`active` tinyint(1) NOT NULL DEFAULT '0'" in statement
    assert (
        RuntimeBindingRow._meta.get_field("active").get_internal_type()
        == "BooleanField"
    )

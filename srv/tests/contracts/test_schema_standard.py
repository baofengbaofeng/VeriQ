"""核对 Django 发行迁移图、全部非托管模型及已冻结的 MySQL 物理定义，避免资产与运行投影分叉。"""

import re

from django.apps import apps
from django.db import models
from django.db.migrations.loader import MigrationLoader
import pytest

from srv.accounts.models import EmployeeRow
from srv.migrations.mysql_initial import (
    APP_LABEL,
    AUDITED_TABLE,
    INITIAL_NAME,
    RECORDER_TABLE,
    initial_inventory,
    initial_table_statements,
    initial_trigger_statements,
)
from srv.persistence.schema_integrity import expected_tables, packaged_heads, witness_tables


@pytest.fixture(scope="module")
def table_statements():
    """读取生产 Django 初始迁移使用的冻结 MySQL 语句，为结构断言提供完整的物理表集合。"""
    return initial_table_statements()


def test_migration_graph_and_inventory_match_runtime_models(table_statements):
    """从 Django 实际注册表核对唯一迁移头、全部工具资产和运行时非托管模型使用的具体物理表。"""
    graph = MigrationLoader(None).graph
    assert graph.root_nodes(APP_LABEL) == graph.leaf_nodes(APP_LABEL) == [(APP_LABEL, INITIAL_NAME)]
    assert packaged_heads() == (f"{APP_LABEL}.{INITIAL_NAME}",)
    inventory = initial_inventory()
    assert (
        set(table_statements) == expected_tables() == inventory["tables"].keys() - {RECORDER_TABLE}
    )
    assert len(table_statements) == 84 and AUDITED_TABLE in table_statements
    assert len(witness_tables()) == 26 and witness_tables() <= table_statements.keys()
    assert len(initial_trigger_statements()) == 104
    assert initial_trigger_statements().keys() == inventory["triggers"].keys()
    registered = [model for model in apps.get_models() if model.__module__.startswith("srv.")]
    assert registered and all(not model._meta.managed for model in registered)
    assert {model._meta.db_table for model in registered} <= expected_tables()


def test_frozen_primary_and_audit_fields_generate_current_table_identity(table_statements):
    """每张应用表具备自增物理主键、最后五个审计字段、删除域约束和明确的自增起始水位。"""
    foreign_keys = []
    for table, statement in table_statements.items():
        identity, *fields = re.findall(r"^  `([a-z_0-9]+)` .*", statement, re.MULTILINE)
        assert identity == "id", table
        assert "`id` bigint NOT NULL AUTO_INCREMENT COMMENT '" in statement, table
        assert "PRIMARY KEY (`id`)" in statement, table
        assert "AUTO_INCREMENT=10000" in statement, table
        assert fields[-5:] == [
            "deleted",
            "created_by",
            "created_at",
            "updated_by",
            "updated_at",
        ], table
        assert "`deleted` tinyint(1) NOT NULL DEFAULT '0'" in statement, table
        assert "CHECK ((`deleted` in (0,1)))" in statement, table
        assert "ON UPDATE CURRENT_TIMESTAMP(6)" in statement, table
        assert all(
            name.startswith("unq_")
            for name in re.findall(r"^  UNIQUE KEY `([^`]+)`", statement, re.MULTILINE)
        )
        assert all(
            name.startswith("idx_")
            for name in re.findall(r"^  KEY `([^`]+)`", statement, re.MULTILINE)
        )
        foreign_keys.extend(re.findall(r"CONSTRAINT `([^`]+)` FOREIGN KEY", statement))
    assert len(set(foreign_keys)) == len(foreign_keys) == 136
    assert all(name.startswith("fk_") for name in foreign_keys)


def test_employee_business_uuid_and_physical_identity_remain_distinct():
    """员工关联继续公开唯一业务编号，Django 模型使用物理自增主键定位既有员工记录。"""
    business_id = EmployeeRow._meta.get_field("business_id")
    assert business_id.unique and not business_id.primary_key
    assert isinstance(EmployeeRow._meta.pk, models.BigAutoField)
    assert EmployeeRow._meta.pk.name == "id"

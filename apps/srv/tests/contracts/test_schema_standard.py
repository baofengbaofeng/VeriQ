"""物理表规范与稳定业务身份的回归门禁，不以 ORM 属性名代替真实 MySQL 列定义。"""

import pytest
import json
from pathlib import Path
from sqlalchemy import BigInteger, JSON, Text, inspect, insert
from sqlalchemy.dialects.mysql import dialect
from sqlalchemy.schema import CreateTable

from veriq_server.db import Base, User
from veriq_server.migrations.logical_references_0040 import _references
from veriq_server.schema_integrity import _head_shapes
import veriq_server.table_queries  # noqa: F401


def test_readiness_head_manifest_covers_all_models_and_frozen_migration_shapes():
    """终态门禁必须覆盖全部模型，且不能与冻结迁移的目标定义分叉。"""
    root = Path(__file__).parents[2] / "src/veriq_server/migrations"
    previous = json.loads((root / "schema_head_0038.json").read_text())
    signatures, _ = _head_shapes()
    migration = json.loads((root / "schema_0038.json").read_text())
    assert set(signatures) == set(Base.metadata.tables) | {"veriq_alembic_version"}
    for name, stages in migration["physical_shapes"].items():
        assert previous[name] == stages["final"], name
    expected = {
        (
            table.name,
            foreign.referred_table.name,
            tuple((item.parent.name, item.column.name) for item in foreign.elements),
            foreign.ondelete == "CASCADE",
        )
        for table in Base.metadata.tables.values()
        for foreign in table.foreign_key_constraints
    }
    frozen = {(ref.child, ref.parent, ref.columns, ref.cascade) for ref in _references()}
    assert len(expected) == len(_references())
    assert frozen == expected


@pytest.mark.parametrize("table", list(Base.metadata.tables.values()), ids=lambda t: t.name)
def test_physical_primary_key_is_generated_bigint_id(table):
    keys = list(table.primary_key)
    assert len(keys) == 1 and keys[0].name == "id", table.name
    assert isinstance(keys[0].type, BigInteger), table.name
    assert table._autoincrement_column is keys[0], table.name


@pytest.mark.parametrize("table", list(Base.metadata.tables.values()), ids=lambda t: t.name)
def test_physical_audit_fields_have_database_defaults(table):
    columns = {column.name: column for column in table.columns}
    for name in ("created_at", "created_by", "updated_at", "updated_by"):
        assert name in columns, (table.name, name)
        column = columns[name]
        assert not column.nullable, (table.name, name)
        assert column.server_default is not None, (table.name, name)
    assert "CURRENT_TIMESTAMP" in str(columns["created_at"].server_default.arg).upper()
    ddl = str(CreateTable(table).compile(dialect=dialect())).upper()
    assert "ON UPDATE CURRENT_TIMESTAMP" in ddl
    assert "FOREIGN KEY" not in ddl


@pytest.mark.parametrize("table", list(Base.metadata.tables.values()), ids=lambda t: t.name)
def test_business_indexes_have_explicit_standard_names(table):
    from sqlalchemy import UniqueConstraint

    for index in table.indexes:
        assert index.name and index.name.startswith("unq_" if index.unique else "idx_")
    for constraint in table.constraints:
        if isinstance(constraint, UniqueConstraint):
            assert constraint.name and constraint.name.startswith("unq_"), table.name


def test_employee_business_uuid_and_orm_identity_remain_stable():
    identity = "dcdd2569-4aef-4f5c-9515-54649dff989b"
    row = User(id=identity, email="schema@example.test", display_name="schema", password_hash="x")
    assert row.id == identity
    assert [column.name for column in inspect(User).primary_key] == ["business_id"]
    sql = str(insert(User).values(id=identity).compile(dialect=dialect()))
    assert "business_id" in sql
    assert User.id.property.columns[0].name == "business_id"


@pytest.mark.parametrize("table", list(Base.metadata.tables.values()), ids=lambda t: t.name)
def test_ordinary_physical_columns_are_nonnull_with_database_defaults(table):
    for column in table.columns:
        if isinstance(column.type, (Text, JSON)) or str(column.type).upper().endswith("TEXT"):
            continue
        assert not column.nullable, (table.name, column.name)
        if column is not table._autoincrement_column:
            assert column.server_default is not None, (table.name, column.name)
            assert str(column.server_default.arg).strip().upper() != "NULL"

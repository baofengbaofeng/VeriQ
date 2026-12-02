"""恢复数据库生成的关系时核验快照与源记录一致，保持业务键和原始审计来源。"""

import pytest
from sqlalchemy import Column, Integer, MetaData, String, Table, create_engine, select

from veriq_server.witness_restore import restore_witness_rows


@pytest.fixture
def storage():
    engine = create_engine("sqlite://")
    table = Table(
        "relation_fixture",
        MetaData(),
        Column("id", Integer, primary_key=True),
        Column("source_row_id", Integer, unique=True),
        Column("target", String),
        Column("deleted", Integer),
        Column("created_by", String),
        Column("updated_by", String),
        Column("created_at", String),
        Column("updated_at", String),
    )
    table.metadata.create_all(engine)
    with engine.begin() as connection:
        connection.execute(
            table.insert().values(
                id=41,
                source_row_id=7,
                target="business-uuid",
                deleted=0,
                created_by="new",
                updated_by="new",
                created_at="new",
                updated_at="new",
            )
        )
    yield engine, table
    engine.dispose()


def archived():
    return dict(
        id=9,
        source_row_id=7,
        target="business-uuid",
        deleted=1,
        created_by="USER:original",
        updated_by="SYSTEM:original",
        created_at="old-created",
        updated_at="old-updated",
    )


def test_generated_witness_business_reference_and_audit_survive_restore(storage):
    engine, table = storage
    with engine.begin() as connection:
        restore_witness_rows(connection, table, [archived()], expected_rows=1)
        row = connection.execute(select(table)).mappings().one()
        assert dict(row) == dict(archived(), id=41)


def test_inconsistent_witness_snapshot_is_rejected_before_audit_change(storage):
    engine, table = storage
    with engine.begin() as connection:
        with pytest.raises(ValueError, match="WITNESS"):
            restore_witness_rows(
                connection, table, [dict(archived(), target="wrong")], expected_rows=1
            )
        assert connection.scalar(select(table.c.created_by)) == "new"


def test_missing_generated_witness_and_duplicate_archived_rows_are_rejected(storage):
    engine, table = storage
    with engine.begin() as connection:
        with pytest.raises(ValueError, match="WITNESS"):
            restore_witness_rows(
                connection, table, [dict(archived(), source_row_id=99)], expected_rows=1
            )
        with pytest.raises(ValueError, match="WITNESS"):
            restore_witness_rows(connection, table, [archived(), archived()], expected_rows=2)

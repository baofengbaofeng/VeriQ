"""实际 ORM 和 Core 写入必须记录可信主体，创建审计不可在后续更新中被覆盖。"""

import pytest
from sqlalchemy import (
    Column,
    Integer,
    MetaData,
    String,
    Table,
    create_engine,
    insert,
    select,
    text,
    update,
)
from sqlalchemy.orm import Session, registry

from veriq_server.audit_context import use_audit_actor
import veriq_server.audit_writes  # noqa: F401


@pytest.fixture
def storage():
    engine = create_engine("sqlite://")
    table = Table(
        "audit_write_fixture",
        MetaData(),
        Column("id", Integer, primary_key=True),
        Column("business_id", String, unique=True),
        Column("value", String),
        Column("created_by", String, server_default="SYSTEM:UNATTRIBUTED"),
        Column("updated_by", String, server_default="SYSTEM:UNATTRIBUTED"),
        Column("created_at", String, server_default=text("CURRENT_TIMESTAMP")),
        Column("updated_at", String, server_default=text("CURRENT_TIMESTAMP")),
        info={
            "audit_keys": {k: k for k in ("created_by", "updated_by", "created_at", "updated_at")}
        },
    )
    mapper = registry()

    class Entry:
        pass

    mapper.map_imperatively(Entry, table, primary_key=[table.c.business_id])
    table.metadata.create_all(engine)
    yield engine, table, Entry
    mapper.dispose()
    engine.dispose()


def test_orm_create_update_and_creation_audit_are_transactional(storage):
    engine, table, Entry = storage
    with Session(engine) as session:
        row = Entry()
        row.business_id, row.value = "one", "before"
        with use_audit_actor("SYSTEM:INSERT"):
            session.add(row)
            session.commit()
        with use_audit_actor("SYSTEM:UPDATE"):
            row.value = "after"
            session.commit()
        assert row.created_by == "SYSTEM:INSERT"
        assert row.updated_by == "SYSTEM:UPDATE"
        with use_audit_actor("SYSTEM:FAILED"):
            row.value = "rolled-back"
            session.flush()
            session.rollback()
        assert session.scalar(select(table.c.updated_by)) == "SYSTEM:UPDATE"


def test_core_and_bulk_cannot_spoof_or_overwrite_creation_actor(storage):
    engine, table, Entry = storage
    with Session(engine) as session:
        with use_audit_actor("SYSTEM:BULK"):
            session.execute(
                insert(Entry),
                [
                    {"business_id": "one", "value": "v", "created_by": "USER:fake"},
                    {"business_id": "two", "value": "v"},
                ],
            )
            session.commit()
        assert session.scalars(select(table.c.created_by)).all() == ["SYSTEM:BULK", "SYSTEM:BULK"]
        with use_audit_actor("SYSTEM:CORE"):
            session.execute(update(table).values(value="changed", created_by="USER:fake"))
            session.commit()
        assert session.execute(select(table.c.created_by, table.c.updated_by)).all() == [
            ("SYSTEM:BULK", "SYSTEM:CORE"),
            ("SYSTEM:BULK", "SYSTEM:CORE"),
        ]


def test_insert_from_select_preserves_shape_and_trusted_actor(storage):
    from sqlalchemy import literal
    from veriq_server.audit_writes import audited_insert_select

    engine, table, Entry = storage
    with Session(engine) as session, use_audit_actor("SYSTEM:FANOUT"):
        statement = audited_insert_select(
            insert(Entry), ["business_id", "value"], select(literal("copied"), literal("row"))
        )
        session.execute(statement)
        session.commit()
        assert session.execute(select(table.c.created_by, table.c.updated_by)).one() == (
            "SYSTEM:FANOUT",
            "SYSTEM:FANOUT",
        )


def test_embedded_multirow_and_upsert_preserve_creation_actor(storage):
    from sqlalchemy.dialects.sqlite import insert as sqlite_insert
    from veriq_server.audit_context import audit_actor
    from veriq_server.audit_writes import audited_insert_rows

    engine, table, Entry = storage
    with Session(engine) as session:
        with use_audit_actor("SYSTEM:INITIAL"):
            session.execute(
                audited_insert_rows(
                    sqlite_insert(Entry),
                    [
                        {"business_id": "one", "value": "a", "created_by": "USER:fake"},
                        {"business_id": "two", "value": "b"},
                    ],
                )
            )
            session.commit()
        with use_audit_actor("SYSTEM:UPSERT"):
            statement = audited_insert_rows(
                sqlite_insert(Entry), [{"business_id": "one", "value": "changed"}]
            )
            session.execute(
                statement.on_conflict_do_update(
                    index_elements=[table.c.business_id],
                    set_={"value": statement.excluded.value, "updated_by": audit_actor()},
                )
            )
            session.commit()
        assert session.execute(
            select(table.c.created_by, table.c.updated_by).where(table.c.business_id == "one")
        ).one() == ("SYSTEM:INITIAL", "SYSTEM:UPSERT")


def test_orm_bulk_update_does_not_expire_immutable_creation_fields(storage):
    from sqlalchemy import inspect

    engine, table, Entry = storage
    with Session(engine, expire_on_commit=False) as session:
        with use_audit_actor("SYSTEM:CREATE"):
            session.execute(insert(Entry), [{"business_id": "one", "value": "before"}])
            session.commit()
        row = session.scalars(select(Entry)).one()
        with use_audit_actor("SYSTEM:BULK_UPDATE"):
            session.execute(update(Entry).where(Entry.business_id == "one").values(value="after"))
        assert not {"created_at", "created_by"} & inspect(row).expired_attributes
        assert row.created_by == "SYSTEM:CREATE"

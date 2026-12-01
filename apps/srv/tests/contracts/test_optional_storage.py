"""物理列非空时，API、ORM 和批量语句仍区分缺失值与合法空值。"""

from sqlalchemy import JSON, Text, func, select, update
from sqlalchemy.dialects.mysql import dialect

from veriq_server.db import AgentFormReceipt, Artifact, Base, User


def test_optional_storage_has_no_nullable_non_document_columns():
    unexpected = [
        (table.name, column.name)
        for table in Base.metadata.tables.values()
        for column in table.columns
        if column.nullable and not isinstance(column.type, (Text, JSON))
    ]
    assert unexpected == []


def test_absence_is_distinct_from_empty_bytes_and_zero():
    artifact = Artifact(content=b"")
    assert artifact.content == b""
    assert getattr(artifact, "has_content", None) is True
    artifact.content = None
    assert artifact.content is None
    assert artifact.has_content is False
    receipt = AgentFormReceipt(revision=0)
    assert receipt.revision == 0
    assert receipt.has_revision is True


def test_set_based_optional_updates_and_indexed_predicates():
    stmt = update(User).values(oauth_revoked_before=func.utc_timestamp(6))
    sql = str(stmt.compile(dialect=dialect()))
    assert "has_oauth_revoked_before" in sql
    absent = select(User.id).where(User.oauth_revoked_before.is_(None))
    predicate = str(absent.compile(dialect=dialect())).partition("WHERE")[2]
    assert "has_oauth_revoked_before" in predicate


def test_runtime_and_plan_keys_reference_real_typed_relations():
    tables = Base.metadata.tables
    relations = {name: table for name, table in tables.items() if table.info.get("witness_source")}
    assert "veriq_runtime_user_owners" in relations
    owners = relations["veriq_runtime_user_owners"]
    references = {fk.column.table.name for fk in owners.foreign_keys}
    assert references == {"veriq_runtimes", "veriq_users"}
    plans = relations["veriq_run_plans"]
    assert {("plan_id", "plan_sequence")} <= {
        tuple(column.name for column in key.columns) for key in plans.constraints
    }


def test_server_generated_defaults_do_not_expire_omitted_optional_attributes_after_flush():
    from sqlalchemy import inspect

    # MySQL 没有 INSERT RETURNING；Python 默认值使异步会话在 flush 后能直接读取缺省字段。
    for name in ("has_content", "content_value"):
        assert inspect(Artifact).attrs[name].columns[0].default is not None


def test_missing_runtime_binding_activity_denies_dispatch_by_default():
    from veriq_server.db import RuntimeBinding

    active = RuntimeBinding.__table__.c.active
    assert active.default.arg is False
    assert str(active.server_default.arg) == "0"

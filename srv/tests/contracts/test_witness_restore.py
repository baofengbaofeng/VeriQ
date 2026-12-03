"""用 Django 游标核验派生行恢复的内容、计数约束和审计保留，避免 SQLite 测试依赖远程数据库。"""

import pytest
from django.db import connections

from srv.persistence.witness_restore import restore_witness_rows

_TABLE = "relation_fixture"
_COLUMNS = (
    "id",
    "source_row_id",
    "target",
    "deleted",
    "created_by",
    "updated_by",
    "created_at",
    "updated_at",
)


@pytest.fixture
def storage(django_db_blocker, tmp_path):
    """建立私有 SQLite 库，让恢复代码直接访问实际 Django 游标与数据库返回的原始行。"""
    alias = "veriq_test_witness_fixture"
    settings = {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": str(tmp_path / "witness.sqlite3"),
    }
    connections.databases[alias] = connections.configure_settings(
        {"default": settings}
    )["default"]
    with django_db_blocker.unblock():
        connection = connections[alias]
        try:
            with connection.cursor() as cursor:
                cursor.execute(
                    "CREATE TABLE relation_fixture (id INTEGER PRIMARY KEY, "
                    "source_row_id INTEGER UNIQUE NOT NULL, target TEXT NOT NULL, deleted INTEGER, "
                    "created_by TEXT, updated_by TEXT, created_at TEXT, updated_at TEXT)"
                )
                cursor.execute(
                    "INSERT INTO relation_fixture VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                    (41, 7, "business-uuid", 0, "new", "new", "new", "new"),
                )
            yield connection
        finally:
            connection.close()
            del connections[alias]
            del connections.databases[alias]


def archived():
    """构造原备份中的业务引用和审计来源，派生内部编号与目标数据库编号不同。"""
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
    """恢复有效派生行后核对原始审计与逻辑删除状态，保留目标数据库生成的内部编号。"""
    restore_witness_rows(storage, _TABLE, _COLUMNS, [archived()], expected_rows=1)
    with storage.cursor() as cursor:
        cursor.execute("SELECT * FROM relation_fixture")
        assert dict(zip(_COLUMNS, cursor.fetchone(), strict=True)) == dict(
            archived(), id=41
        )


def test_inconsistent_witness_snapshot_is_rejected_before_audit_change(storage):
    """归档引用与已生成的实际父子记录不一致时，拒绝修改现有审计信息。"""
    with pytest.raises(ValueError, match="WITNESS_SOURCE_MISMATCH"):
        restore_witness_rows(
            storage,
            _TABLE,
            _COLUMNS,
            [dict(archived(), target="wrong")],
            expected_rows=1,
        )
    with storage.cursor() as cursor:
        cursor.execute("SELECT created_by FROM relation_fixture")
        assert cursor.fetchone() == ("new",)


def test_missing_generated_witness_and_duplicate_archived_rows_are_rejected(storage):
    """缺少对应派生行或归档条数不一致时终止恢复，让调用方保留事务回滚。"""
    with pytest.raises(ValueError, match="WITNESS_SOURCE_MISMATCH"):
        restore_witness_rows(
            storage,
            _TABLE,
            _COLUMNS,
            [dict(archived(), source_row_id=99)],
            expected_rows=1,
        )
    with pytest.raises(ValueError, match="WITNESS_ROW_COUNT_MISMATCH"):
        restore_witness_rows(
            storage, _TABLE, _COLUMNS, [archived(), archived()], expected_rows=2
        )

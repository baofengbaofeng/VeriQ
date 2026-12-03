"""使用真实 SQL 选择未过期的 S3 对象，并区分历史无代际对象与显式存储代际，覆盖每种对象键的计算。"""

import sqlite3
from contextlib import closing

from srv.resources import snapshot_queries
from srv.resources.snapshot_queries import live_s3_artifacts, optional_snapshot_value


def test_backup_keeps_active_s3_and_omits_expired_and_local_objects(monkeypatch):
    """用真实查询比对活动、已过期的 S3 对象及本地制品，SQL 由生产备份入口生成并在数据库执行。"""
    with closing(sqlite3.connect(":memory:")) as database:
        database.row_factory = sqlite3.Row
        database.execute(
            "CREATE TABLE veriq_artifacts (workspace_id TEXT, sha256 TEXT, size_bytes INTEGER, "
            "storage_backend TEXT, expired_at TEXT, has_expired_at INTEGER, "
            "storage_incarnation TEXT, has_storage_incarnation INTEGER)"
        )
        database.executemany(
            "INSERT INTO veriq_artifacts VALUES ('workspace',?,0,?,?,?,'',0)",
            [
                ("live", "S3", "1970-01-01", 0),
                ("expired", "S3", "2025-01-01", 1),
                ("local", "FILE", "1970-01-01", 0),
            ],
        )

        def query(connection, statement):
            for row in connection.execute(statement):
                yield dict(row)

        monkeypatch.setattr(snapshot_queries, "snapshot_rows", query)
        assert [row["sha256"] for row in live_s3_artifacts(database)] == ["live"]


def test_snapshot_decodes_absent_incarnation_without_losing_explicit_values():
    assert (
        optional_snapshot_value(
            {"storage_incarnation": "", "has_storage_incarnation": 0}, "storage_incarnation"
        )
        is None
    )
    assert (
        optional_snapshot_value(
            {"storage_incarnation": "generation", "has_storage_incarnation": 1},
            "storage_incarnation",
        )
        == "generation"
    )

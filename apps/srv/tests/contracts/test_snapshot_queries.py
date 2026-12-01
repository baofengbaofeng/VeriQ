"""真实 SQL 选择活动 S3 对象，并区分旧版无代际对象与显式存储代际。"""

from sqlalchemy import Column, Integer, MetaData, String, Table, create_engine

from veriq_server.snapshot_queries import live_s3_artifacts, optional_snapshot_value


def test_backup_keeps_active_s3_and_omits_expired_and_local_objects():
    engine = create_engine("sqlite://")
    artifacts = Table(
        "artifacts",
        MetaData(),
        Column("id", Integer, primary_key=True),
        Column("storage_backend", String),
        Column("expired_at", String, nullable=False),
        Column("has_expired_at", Integer, nullable=False),
    )
    artifacts.metadata.create_all(engine)
    with engine.begin() as connection:
        connection.execute(
            artifacts.insert(),
            [
                dict(id=1, storage_backend="S3", expired_at="1970-01-01", has_expired_at=0),
                dict(id=2, storage_backend="S3", expired_at="2025-01-01", has_expired_at=1),
                dict(id=3, storage_backend="FILE", expired_at="1970-01-01", has_expired_at=0),
            ],
        )
        assert [row.id for row in connection.execute(live_s3_artifacts(artifacts))] == [1]
    engine.dispose()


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

"""在隔离 MySQL 与回环 S3 上验证当前物理模式的备份和恢复。"""

import json
import shutil
from contextlib import closing
from datetime import datetime
from hashlib import sha256

import boto3
import pytest
from database_safety import reset_isolated_tables
from moto.server import ThreadedMotoServer
from sqlalchemy import MetaData, text

from test_physical_schema_migration_mysql import _change_revision
from veriq_server.auth.role_policy import RolePolicy
from veriq_server.db import Base, Database
from veriq_server.migrate import migrate
from veriq_server.recovery import (
    _require_valid_snapshot_references,
    backup,
    installed_tables,
    restore,
)
from veriq_server.settings import Settings
from veriq_server.snapshot_io import encode_value, file_digest

_USER = "a678849e-8699-437d-b11b-73a3a595f1dd"
_WORKSPACE = "c58b28d5-bc72-415c-a0c7-487e28daa4e3"
_RUNTIME = "99c4a51c-271b-4458-854e-f08c13715f18"
_GENERATION = "0d71ca64-c1aa-4dba-b71f-74321c1c90cd"
_TOMBSTONE = "0fa257dc-aa2e-4e80-8bf2-14a7a35a9111"
_CREATED = datetime(2024, 12, 31, 22, 55, 1, 456789)
_UPDATED = datetime(2025, 1, 9, 18, 16, 3, 198765)
_LIVE_BYTES = b"active S3 round-trip\x00"
_EXPIRED_BYTES = b"expired S3 physical bytes\x00"
_LIVE_HASH = sha256(_LIVE_BYTES).hexdigest()
_EXPIRED_HASH = sha256(_EXPIRED_BYTES).hexdigest()
_TOMBSTONE_HASH = sha256(b"historic S3 object").hexdigest()
_LIVE_KEY = f"{_WORKSPACE}/{_LIVE_HASH}.{_GENERATION}"
_EXPIRED_KEY = f"{_WORKSPACE}/{_EXPIRED_HASH}.{_GENERATION}"
_TOMBSTONE_KEY = f"{_WORKSPACE}/{_TOMBSTONE_HASH}"
_SOURCE_BUCKET = "veriq-recovery-source"
_TARGET_BUCKET = "veriq-recovery-target"
_REJECTED_BUCKET = "veriq-recovery-rejected"
_SOURCE_NEXT_IDS = {
    "veriq_alembic_version": 21000,
    "veriq_users": 22000,
    "veriq_runtime_user_owners": 23000,
}
_TARGET_USER_NEXT_ID = 24000


@pytest.fixture
def recovery_storage(monkeypatch):
    """在独立本地进程端口提供三个空桶，所有测试客户端均指向此显式端点。"""
    for key, value in {
        "AWS_ACCESS_KEY_ID": "synthetic-test",
        "AWS_SECRET_ACCESS_KEY": "synthetic-test",
        "AWS_EC2_METADATA_DISABLED": "true",
    }.items():
        monkeypatch.setenv(key, value)
    monkeypatch.delenv("AWS_SESSION_TOKEN", raising=False)
    server = ThreadedMotoServer(ip_address="127.0.0.1", port=0, verbose=False)
    server.start()
    try:
        host, port = server.get_host_and_port()
        endpoint = f"http://{host}:{port}"
        with closing(boto3.client("s3", endpoint_url=endpoint, region_name="us-east-1")) as client:
            for bucket in (_SOURCE_BUCKET, _TARGET_BUCKET, _REJECTED_BUCKET):
                client.create_bucket(Bucket=bucket)
            yield endpoint, client
    finally:
        server.stop()


async def _seed_snapshot(connection):
    await connection.execute(
        text("INSERT INTO veriq_users (id, business_id, email) VALUES (211, :user, :email)"),
        {"user": _USER, "email": "recovery@example.invalid"},
    )
    policy = RolePolicy.load({}).storage()
    policy["version"] = 2
    policy["roles"]["EDITOR"].remove("edit")
    await connection.execute(
        text(
            "INSERT INTO veriq_workspaces (id, business_id, `key`, role_policy) "
            "VALUES (307, :workspace, 'backup', CAST(:policy AS JSON))"
        ),
        {"workspace": _WORKSPACE, "policy": json.dumps(policy)},
    )
    await connection.execute(
        text(
            "INSERT INTO veriq_runtimes "
            "(id, business_id, owner_user_id, has_owner_user_id, capabilities) "
            "VALUES (419, :runtime, :owner, 1, JSON_OBJECT())"
        ),
        {"runtime": _RUNTIME, "owner": _USER},
    )
    await connection.execute(
        text(
            "UPDATE veriq_runtime_user_owners "
            "SET id=721, deleted=1, created_at=:created, updated_at=:updated, "
            "created_by='SYSTEM:WITNESS_CREATED', updated_by='SYSTEM:WITNESS_REPAIRED' "
            "WHERE source_row_id=419"
        ),
        {"created": _CREATED, "updated": _UPDATED},
    )
    await connection.execute(
        text(
            "UPDATE veriq_alembic_version "
            "SET id=823, created_at=:created, updated_at=:updated, "
            "created_by='SYSTEM:UNKNOWN_LEGACY', updated_by='SYSTEM:VERSION_REPAIRED'"
        ),
        {"created": _CREATED, "updated": _UPDATED},
    )
    await connection.execute(
        text(
            "INSERT INTO veriq_artifacts "
            "(workspace_id, sha256, size_bytes, storage_backend, storage_incarnation, "
            "has_storage_incarnation) VALUES (:workspace, :digest, :size, 'S3', :generation, 1)"
        ),
        [
            {"workspace": _WORKSPACE, "digest": digest, "size": len(raw), "generation": _GENERATION}
            for digest, raw in ((_LIVE_HASH, _LIVE_BYTES), (_EXPIRED_HASH, _EXPIRED_BYTES))
        ],
    )
    await connection.execute(
        text(
            "UPDATE veriq_artifacts SET expired_at=:expired, has_expired_at=1 WHERE sha256=:digest"
        ),
        {"expired": _UPDATED, "digest": _EXPIRED_HASH},
    )
    await connection.execute(
        text(
            "INSERT INTO veriq_artifact_deletions (business_id, workspace_id, sha256, storage_backend) "
            "VALUES (:id, :workspace, :digest, 'S3')"
        ),
        {"id": _TOMBSTONE, "workspace": _WORKSPACE, "digest": _TOMBSTONE_HASH},
    )
    await connection.commit()


async def _read_row(connection, statement):
    return dict((await connection.execute(text(statement))).mappings().one())


async def _read_next_ids(connection):
    await connection.exec_driver_sql("SET SESSION information_schema_stats_expiry=0")
    return dict(
        (
            await connection.exec_driver_sql(
                "SELECT TABLE_NAME,AUTO_INCREMENT FROM INFORMATION_SCHEMA.TABLES "
                "WHERE TABLE_SCHEMA=DATABASE()"
            )
        ).all()
    )


def _archive_with_inconsistent_owner(source, target):
    """产生一份字节完整、关系载荷与 Runtime 来源不一致的独立测试归档。"""
    shutil.copytree(source, target)
    manifest_path = target / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    filename = manifest["tables"]["veriq_runtime_user_owners"]["file"]
    payload = target / filename
    owner = json.loads(payload.read_text(encoding="utf-8"))
    owner["owner_user_id"] = encode_value(_WORKSPACE)
    payload.write_text(json.dumps(owner) + "\n", encoding="utf-8")
    manifest["files"][filename] = {"size": payload.stat().st_size, "sha256": file_digest(payload)}
    manifest_path.write_text(json.dumps(manifest) + "\n", encoding="utf-8")
    return file_digest(manifest_path)


@pytest.mark.parametrize("physical", [False, True])
async def test_restored_data_checks_logical_and_physical_references(migration_database, physical):
    connection = migration_database
    if physical:
        await _change_revision(connection, "0041_relational_standard")
        await connection.exec_driver_sql("SET SESSION foreign_key_checks=0")
    else:
        await _change_revision(connection, "0040_logical_references")
        await connection.execute(text("DROP TRIGGER trg_ref_runtime_bindings_bi"))
    await connection.execute(
        text("INSERT INTO veriq_workspaces (business_id, `key`) VALUES (:workspace, 'scope')"),
        {"workspace": _WORKSPACE},
    )
    await connection.execute(
        text(
            "INSERT INTO veriq_runtime_bindings (runtime_id, workspace_id) VALUES (:runtime, :workspace)"
        ),
        {"runtime": _RUNTIME, "workspace": _WORKSPACE},
    )
    if physical:
        await connection.exec_driver_sql("SET SESSION foreign_key_checks=1")
    installed = MetaData()
    await connection.run_sync(installed.reflect)
    declared = MetaData() if physical else Base.metadata
    with pytest.raises(ValueError, match="BACKUP_FOREIGN_KEY_INVALID"):
        await _require_valid_snapshot_references(connection, installed, declared)
    await connection.rollback()
    if physical:
        # 临时表外键来自冻结迁移目录，未登记在 SQLAlchemy 的业务模型上。
        await connection.exec_driver_sql(
            "ALTER TABLE veriq_table_queries DROP FOREIGN KEY fk_table_queries_user_id"
        )
        with pytest.raises(ValueError, match="SCHEMA_DEFINITION_INCOMPATIBLE"):
            await installed_tables(connection)


async def test_recovery_preserves_version_runtime_relationship_and_s3_history(
    migration_database, site_environment, static_package, recovery_storage, tmp_path
):
    endpoint, s3 = recovery_storage
    settings = Settings(
        database_url=site_environment["mysql_dsn"],
        public_url="http://127.0.0.1:18889",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        artifact_backend="S3",
        artifact_s3_endpoint=endpoint,
        artifact_s3_bucket=_SOURCE_BUCKET,
        artifact_directory=str(tmp_path / "source-files"),
    )
    database = Database(settings)
    connection = migration_database
    archive = tmp_path / "backup"
    configuration = tmp_path / "veriq.json"
    try:
        await migrate(settings)
        await _seed_snapshot(connection)
        for table, next_id in _SOURCE_NEXT_IDS.items():
            await connection.exec_driver_sql(f"ALTER TABLE {table} AUTO_INCREMENT={next_id}")
        archived_version = await _read_row(connection, "SELECT * FROM veriq_alembic_version")
        archived_owner = await _read_row(connection, "SELECT * FROM veriq_runtime_user_owners")
        assert archived_version == {
            "id": 823,
            "version_num": "0041_relational_standard",
            "deleted": 0,
            "created_at": _CREATED,
            "updated_at": _UPDATED,
            "created_by": "SYSTEM:UNKNOWN_LEGACY",
            "updated_by": "SYSTEM:VERSION_REPAIRED",
        }
        assert archived_owner == {
            "id": 721,
            "source_row_id": 419,
            "owner_user_id": _USER,
            "deleted": 1,
            "created_at": _CREATED,
            "updated_at": _UPDATED,
            "created_by": "SYSTEM:WITNESS_CREATED",
            "updated_by": "SYSTEM:WITNESS_REPAIRED",
        }
        await connection.rollback()
        for key, contents in (
            (_LIVE_KEY, _LIVE_BYTES),
            (_EXPIRED_KEY, _EXPIRED_BYTES),
            (_TOMBSTONE_KEY, b""),
        ):
            s3.put_object(Bucket=_SOURCE_BUCKET, Key=key, Body=contents)
        receipt = await backup(
            database, settings, archive, services_stopped=True, configuration_path=configuration
        )
        manifest = json.loads((archive / "manifest.json").read_text(encoding="utf-8"))
        assert {
            table: manifest["tables"][table]["nextId"] for table in _SOURCE_NEXT_IDS
        } == _SOURCE_NEXT_IDS
        assert [entry["key"] for entry in manifest["s3Objects"]] == [_LIVE_KEY]
        assert manifest["s3Tombstones"] == [_TOMBSTONE_KEY]

        # 使用与首次清库相同的名单和专用库校验重建目标。
        await reset_isolated_tables(database)
        await migrate(settings)
        fresh_version = await _read_row(connection, "SELECT * FROM veriq_alembic_version")
        await connection.rollback()
        restore_options = dict(
            services_stopped=True,
            allow_restore=True,
            confirm_empty_target=True,
            allow_s3_inventory=True,
            configuration_path=configuration,
        )

        rejected_archive = tmp_path / "inconsistent-backup"
        rejected_files = tmp_path / "rejected-files"
        rejected_receipt = _archive_with_inconsistent_owner(archive, rejected_archive)
        rejected_settings = settings.model_copy(
            update={
                "artifact_s3_bucket": _REJECTED_BUCKET,
                "artifact_directory": str(rejected_files),
            }
        )
        with pytest.raises(ValueError, match="BACKUP_WITNESS_SOURCE_MISMATCH"):
            await restore(
                database,
                rejected_settings,
                rejected_archive,
                expected_digest=rejected_receipt,
                **restore_options,
            )
        assert (rejected_files / ".veriq-restore-incomplete").is_file()
        async with database.engine.connect() as restore_connection:
            assert await restore_connection.scalar(text("SELECT @@SESSION.foreign_key_checks")) == 1
        assert await _read_row(connection, "SELECT * FROM veriq_alembic_version") == fresh_version
        for table in (
            "veriq_users",
            "veriq_runtimes",
            "veriq_runtime_user_owners",
            "veriq_artifacts",
        ):
            assert await connection.scalar(text(f"SELECT COUNT(*) FROM {table}")) == 0
        failed_next_ids = await _read_next_ids(connection)
        assert failed_next_ids["veriq_users"] >= _SOURCE_NEXT_IDS["veriq_users"]
        await connection.rollback()
        await connection.exec_driver_sql(
            f"ALTER TABLE veriq_users AUTO_INCREMENT={_TARGET_USER_NEXT_ID}"
        )

        target_files = tmp_path / "target-files"
        target_settings = settings.model_copy(
            update={"artifact_s3_bucket": _TARGET_BUCKET, "artifact_directory": str(target_files)}
        )
        await restore(
            database, target_settings, archive, expected_digest=receipt, **restore_options
        )
        async with database.engine.connect() as restore_connection:
            assert await restore_connection.scalar(text("SELECT @@SESSION.foreign_key_checks")) == 1
        assert not (target_files / ".veriq-restore-incomplete").exists()
        assert (
            await _read_row(connection, "SELECT * FROM veriq_alembic_version") == archived_version
        )
        for table, identifier, business_id in (
            ("veriq_users", 211, _USER),
            ("veriq_workspaces", 307, _WORKSPACE),
            ("veriq_runtimes", 419, _RUNTIME),
        ):
            assert await _read_row(connection, f"SELECT id,business_id FROM {table}") == {
                "id": identifier,
                "business_id": business_id,
            }
        recovered_owner = await _read_row(connection, "SELECT * FROM veriq_runtime_user_owners")
        assert recovered_owner.pop("id") != archived_owner.pop("id")
        assert recovered_owner == archived_owner
        installed_next_ids = await _read_next_ids(connection)
        assert installed_next_ids["veriq_users"] == _TARGET_USER_NEXT_ID
        assert (
            installed_next_ids["veriq_alembic_version"] == _SOURCE_NEXT_IDS["veriq_alembic_version"]
        )
        assert (
            installed_next_ids["veriq_runtime_user_owners"]
            > _SOURCE_NEXT_IDS["veriq_runtime_user_owners"]
        )
        recovered_policy = json.loads(
            await connection.scalar(text("SELECT role_policy FROM veriq_workspaces"))
        )
        assert RolePolicy.load(recovered_policy).version == 2
        assert "edit" not in recovered_policy["roles"]["EDITOR"]
        artifact_rows = (
            await connection.execute(text("SELECT sha256,has_expired_at FROM veriq_artifacts"))
        ).all()
        assert dict(artifact_rows) == {_LIVE_HASH: 0, _EXPIRED_HASH: 1}
        assert {item["Key"] for item in s3.list_objects_v2(Bucket=_TARGET_BUCKET)["Contents"]} == {
            _LIVE_KEY,
            _TOMBSTONE_KEY,
        }
        for key, expected in ((_LIVE_KEY, _LIVE_BYTES), (_TOMBSTONE_KEY, b"")):
            body = s3.get_object(Bucket=_TARGET_BUCKET, Key=key)["Body"]
            try:
                assert body.read() == expected
            finally:
                body.close()
    finally:
        await database.close()

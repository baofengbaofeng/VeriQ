"""Verify backup restore of the current physical schema on isolated MySQL and loopback S3, preserving row numbers.

References, and external artifact objects.
"""

import asyncio
import json
import shutil
from contextlib import closing
from datetime import datetime
from hashlib import sha256
from threading import Event

import boto3
import pytest
from database_safety import reset_isolated_tables
from moto.server import ThreadedMotoServer
from django.db import connections, transaction

from srv.accounts.auth.role_policy import RolePolicy
from srv.persistence import recovery
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.persistence.migrate import migrate
from srv.persistence.schema_integrity import packaged_heads, witness_tables
from srv.migrations.mysql_initial import AUDITED_TABLE
from srv.persistence.recovery import (
    _require_valid_snapshot_references,
    backup,
    installed_tables,
    restore,
)
from srv.config.settings import Settings
from srv.resources.snapshot_io import encode_value, file_digest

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
_CANCELLED_BUCKET = "veriq-recovery-cancelled"
_SOURCE_NEXT_IDS = {
    AUDITED_TABLE: 21000,
    "veriq_users": 22000,
    "veriq_run_log_polls": 27000,
    "veriq_defect_attachments": 28000,
    "veriq_agent_attachments": 28001,
    "veriq_requirement_attachments": 28002,
    "veriq_requirement_parsing": 28003,
    "veriq_runtime_user_owners": 23000,
}
_TARGET_USER_NEXT_ID = 24000
_AGENT_SESSION = "25525211-0d4c-4aa7-8550-fc03a55f0c80"
_SQL_NULL_TURN = "c93d06f1-399f-43df-9d05-6a14f4e12b0a"
_JSON_NULL_TURN = "59bace3e-1af2-44dc-96d3-9f269b14def0"
_EVIDENCE_RUN = "3c7866ce-9396-46b7-8030-218c4c24909f"
_LOG_EVENT = "bc342096-a1e7-41ac-bec0-94a82859a8d8"
_LOG_HASH = sha256(b"isolated redacted event").hexdigest()
_MANUAL_EXECUTION = "b8214b30-0d64-4a2a-9e60-429883e71a2e"
_MANUAL_DEFECT = "95dc4fe8-1412-4ad3-b1be-10b0cf316540"
_DEFECT_ATTACHMENT = "afb363aa-fe63-49e5-b855-9530b179ba19"
_PENDING_ATTACHMENT = "ee988ce7-69cc-4251-9a25-eb58da713416"
_PENDING_KEY = f"attachments/{_WORKSPACE}/agent/{_PENDING_ATTACHMENT}"
_REQUIREMENT_ATTACHMENT = "e6b18fee-a363-4da0-91a7-87391f8f4e61"
_REQUIREMENT_KEY = f"attachments/{_WORKSPACE}/requirement/{_REQUIREMENT_ATTACHMENT}"
_REQUIREMENT_BYTES = b"# Requirement original"
_DEFECT_BYTES = b"attachment\x00\xff"
_MANUAL_NEXT_IDS = {
    "veriq_manual_executions": 19001,
    "veriq_manual_step_results": 19101,
    "veriq_test_defects": 19201,
}


@pytest.fixture(autouse=True)
def use_isolated_database(site_environment, django_db_blocker):
    """Allow the current module to connect to the dedicated database verified by the test environment.

    Restore pytest-django's original connection gate after the function returns.
    """
    with django_db_blocker.unblock():
        yield


@pytest.fixture
def recovery_storage(monkeypatch):
    """Provide three empty buckets on an independent local process port, isolating the restore source from two targets.

    All test clients point at this explicit loopback endpoint.
    """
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
            for bucket in (_SOURCE_BUCKET, _TARGET_BUCKET, _REJECTED_BUCKET, _CANCELLED_BUCKET):
                client.create_bucket(Bucket=bucket)
            yield endpoint, client
    finally:
        server.stop()


def _seed_snapshot(connection):
    """Populate a backupable source database with high auto-increment watermarks, exact microsecond audit values.

    Derived ownership, and a physical JSON-null distinction.
    """
    with transaction.atomic(using=connection.alias), connection.cursor() as cursor:
        cursor.execute(
            "INSERT INTO veriq_users (id, business_id, email) VALUES (211, %s, %s)",
            [_USER, "recovery@example.invalid"],
        )
        policy = RolePolicy.load({}).storage()
        policy["version"] = 2
        policy["roles"]["EDITOR"].remove("edit")
        cursor.execute(
            "INSERT INTO veriq_workspaces (id, business_id, `key`, role_policy) "
            "VALUES (307, %s, 'backup', CAST(%s AS JSON))",
            [_WORKSPACE, json.dumps(policy)],
        )
        cursor.execute(
            "INSERT INTO veriq_runtimes "
            "(id, business_id, owner_user_id, has_owner_user_id, capabilities) "
            "VALUES (419, %s, %s, 1, JSON_OBJECT())",
            [_RUNTIME, _USER],
        )
        cursor.execute(
            "UPDATE veriq_runtime_user_owners "
            "SET id=721, deleted=1, created_at=%s, updated_at=%s, "
            "created_by='SYSTEM:WITNESS_CREATED', updated_by='SYSTEM:WITNESS_REPAIRED' "
            "WHERE source_row_id=419",
            [_CREATED, _UPDATED],
        )
        cursor.execute(
            f"UPDATE {AUDITED_TABLE} "
            "SET id=823, created_at=%s, updated_at=%s, "
            "created_by='SYSTEM:ORIGINAL_RELEASE', updated_by='SYSTEM:VERSION_REPAIRED'",
            [_CREATED, _UPDATED],
        )
        cursor.executemany(
            "INSERT INTO veriq_artifacts "
            "(workspace_id, sha256, size_bytes, storage_backend, storage_incarnation, "
            "has_storage_incarnation) VALUES (%s, %s, %s, 'S3', %s, 1)",
            [
                (_WORKSPACE, digest, len(raw), _GENERATION)
                for digest, raw in ((_LIVE_HASH, _LIVE_BYTES), (_EXPIRED_HASH, _EXPIRED_BYTES))
            ],
        )
        cursor.execute(
            "UPDATE veriq_artifacts SET expired_at=%s, has_expired_at=1 WHERE sha256=%s",
            [_UPDATED, _EXPIRED_HASH],
        )
        cursor.execute(
            "INSERT INTO veriq_workspace_evidence_sources "
            "(id, workspace_id, revision, source_repository_url, source_repository_ref, log_source_key) "
            "VALUES (521,%s,3,'https://source.example.invalid/repository','main','collector')",
            [_WORKSPACE],
        )
        cursor.execute(
            "INSERT INTO veriq_runs (business_id, workspace_id, initiator_user_id, snapshot_hash) "
            "VALUES (%s,%s,%s,%s)",
            [_EVIDENCE_RUN, _WORKSPACE, _USER, _LIVE_HASH],
        )
        cursor.execute(
            "INSERT INTO veriq_run_log_polls (id,workspace_id,run_id,has_lease,lease_token,lease_until,next_due_at) "
            "VALUES (618,%s,%s,1,'previous-lease',%s,%s)",
            [_WORKSPACE, _EVIDENCE_RUN, _UPDATED, _CREATED],
        )
        cursor.execute(
            "INSERT INTO veriq_run_system_logs "
            "(id,business_id,workspace_id,run_id,source_key,event_hash,event_at,level,service,message) "
            "VALUES (617,%s,%s,%s,'collector',%s,%s,'INFO','api','依赖服务已就绪')",
            [_LOG_EVENT, _WORKSPACE, _EVIDENCE_RUN, _LOG_HASH, _CREATED],
        )
        cursor.execute(
            "INSERT INTO veriq_manual_executions "
            "(id,business_id,workspace_id,assignee_id,title,steps_json,state,revision,request_hash,completed_at) "
            "VALUES (19000,%s,%s,%s,'Legacy assignment',JSON_ARRAY(),'FAILED',2,'manual-intent',%s)",
            [_MANUAL_EXECUTION, _WORKSPACE, _USER, _UPDATED],
        )
        cursor.execute(
            "INSERT INTO veriq_manual_step_results (id,workspace_id,execution_id,step_number,outcome,observation) "
            "VALUES (19100,%s,%s,1,'FAILED','Observed before upgrade')",
            [_WORKSPACE, _MANUAL_EXECUTION],
        )
        cursor.execute(
            "INSERT INTO veriq_test_defects "
            "(id,business_id,workspace_id,manual_execution_id,title,description,issue_key,state,revision,request_hash) "
            "VALUES (19200,%s,%s,%s,'Legacy defect','Existing defect','','OPEN',1,'defect-intent')",
            [_MANUAL_DEFECT, _WORKSPACE, _MANUAL_EXECUTION],
        )
        cursor.execute(
            "INSERT INTO veriq_defect_attachments (id,business_id,defect_id,name,size_bytes,payload) "
            "VALUES (19300,%s,19200,'evidence.bin',%s,%s)",
            [_DEFECT_ATTACHMENT, len(_DEFECT_BYTES), _DEFECT_BYTES],
        )
        cursor.execute(
            "INSERT INTO veriq_artifact_deletions (business_id, workspace_id, sha256, storage_backend) "
            "VALUES (%s, %s, %s, 'S3')",
            [_TOMBSTONE, _WORKSPACE, _TOMBSTONE_HASH],
        )
        cursor.execute(
            "INSERT INTO veriq_agent_sessions (business_id, workspace_id, user_id) VALUES (%s,%s,%s)",
            [_AGENT_SESSION, _WORKSPACE, _USER],
        )
        cursor.execute(
            "INSERT INTO veriq_agent_turns (business_id, session_id, request_id, status, text, proposal) "
            "VALUES (%s,%s,%s,'COMPLETED','SQL null',NULL), (%s,%s,%s,'COMPLETED','JSON null',CAST('null' AS JSON))",
            [
                _SQL_NULL_TURN,
                _AGENT_SESSION,
                _SQL_NULL_TURN,
                _JSON_NULL_TURN,
                _AGENT_SESSION,
                _JSON_NULL_TURN,
            ],
        )
        cursor.execute(
            "INSERT INTO veriq_agent_attachments "
            "(business_id,turn_id,position,name,size_bytes,payload,sha256,storage_backend,bucket,object_key) "
            "SELECT %s,id,0,'pending.txt',7,'pending',SHA2('pending',256),'PENDING',%s,%s "
            "FROM veriq_agent_turns WHERE business_id=%s",
            [_PENDING_ATTACHMENT, _SOURCE_BUCKET, _PENDING_KEY, _SQL_NULL_TURN],
        )
        cursor.execute(
            "INSERT INTO veriq_requirement_documents "
            "(business_id,workspace_id,`key`,revision,source_name,source_format,content_hash,source_fragments) "
            "VALUES (%s,%s,'recovery',1,'source.md','MARKDOWN',%s,JSON_ARRAY())",
            [_REQUIREMENT_ATTACHMENT, _WORKSPACE, sha256(_REQUIREMENT_BYTES).hexdigest()],
        )
        cursor.execute(
            "INSERT INTO veriq_requirement_attachments "
            "(business_id,document_id,name,size_bytes,payload,sha256,storage_backend,bucket,object_key) "
            "VALUES (%s,LAST_INSERT_ID(),'source.md',%s,X'',%s,'S3',%s,%s)",
            [
                _REQUIREMENT_ATTACHMENT,
                len(_REQUIREMENT_BYTES),
                sha256(_REQUIREMENT_BYTES).hexdigest(),
                _SOURCE_BUCKET,
                _REQUIREMENT_KEY,
            ],
        )
        cursor.execute(
            "INSERT INTO veriq_requirement_parsing "
            "(workspace_id,document_id,state,automatic_text,manual_text,edit_revision) "
            "VALUES (%s,%s,'SUCCEEDED','parsed','edited',2)",
            [_WORKSPACE, _REQUIREMENT_ATTACHMENT],
        )


def _read_row(connection, statement):
    with connection.cursor() as cursor:
        cursor.execute(statement)
        row = cursor.fetchone()
        assert row is not None
        return dict(zip((column[0] for column in cursor.description), row, strict=True))


def _read_next_ids(connection):
    with connection.cursor() as cursor:
        cursor.execute("SET SESSION information_schema_stats_expiry=0")
        cursor.execute(
            "SELECT TABLE_NAME,AUTO_INCREMENT FROM INFORMATION_SCHEMA.TABLES "
            "WHERE TABLE_SCHEMA=DATABASE()"
        )
        return dict(cursor.fetchall())


def _settings(site_environment, **overrides):
    return Settings(
        database_url=site_environment["mysql_dsn"],
        public_url="http://127.0.0.1:18889",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        **overrides,
    )


def _archive_with_inconsistent_owner(source, target):
    """Produce an independent test archive with complete bytes.

    A relation payload inconsistent with the Runtime source; physical digests still pass before restore.
    """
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


@pytest.mark.parametrize("relation", ["runtime_binding", "table_query"])
async def test_restored_data_checks_physical_references_and_schema_drift(
    site_environment, relation
):
    """Verify restore rejects a runtime-device orphan and a newly added table-query orphan.

    Also rejects an extra physical table and a formally removed foreign key.
    """
    settings = _settings(site_environment)
    database = Database(settings)
    alias = orm_alias(settings)
    try:
        await reset_isolated_tables(database)
        await migrate(settings)

        def check() -> None:
            connection = connections[alias]
            with connection.cursor() as cursor:
                with transaction.atomic(using=alias):
                    cursor.execute("SET SESSION foreign_key_checks=0")
                    try:
                        cursor.execute(
                            "INSERT INTO veriq_workspaces (business_id, `key`) VALUES (%s, 'scope')",
                            [_WORKSPACE],
                        )
                        if relation == "runtime_binding":
                            cursor.execute(
                                "INSERT INTO veriq_runtime_bindings (runtime_id, workspace_id) VALUES (%s,%s)",
                                [_RUNTIME, _WORKSPACE],
                            )
                        else:
                            cursor.execute(
                                "INSERT INTO veriq_table_queries (business_id, user_id, workspace_id, kind) "
                                "VALUES (%s,%s,%s,'DATASET')",
                                [_SQL_NULL_TURN, _USER, _WORKSPACE],
                            )
                    finally:
                        cursor.execute("SET SESSION foreign_key_checks=1")
                    with pytest.raises(ValueError, match="BACKUP_FOREIGN_KEY_INVALID"):
                        _require_valid_snapshot_references(connection, witness_tables())
                    transaction.set_rollback(True, using=alias)
                verified = installed_tables(connection)
                assert {"veriq_table_queries", "veriq_table_query_rows"} <= set(verified)
                cursor.execute("CREATE TABLE unexpected_backup_table (id BIGINT PRIMARY KEY)")
                try:
                    with pytest.raises(ValueError, match="SCHEMA_TABLE_SET_INCOMPATIBLE"):
                        installed_tables(connection)
                finally:
                    cursor.execute("DROP TABLE unexpected_backup_table")
                cursor.execute(
                    "ALTER TABLE veriq_table_queries DROP FOREIGN KEY fk_table_queries_user_id"
                )
                with pytest.raises(ValueError, match="SCHEMA_DEFINITION_INCOMPATIBLE"):
                    installed_tables(connection)

        await run_orm_connection(alias, check)
    finally:
        await database.close()


async def test_recovery_preserves_version_runtime_relationship_and_s3_history(
    site_environment, static_package, recovery_storage, tmp_path, monkeypatch
):
    endpoint, s3 = recovery_storage
    settings = _settings(
        site_environment,
        artifact_backend="S3",
        artifact_s3_endpoint=endpoint,
        artifact_s3_bucket=_SOURCE_BUCKET,
        artifact_directory=str(tmp_path / "source-files"),
    )
    database = Database(settings)
    alias = orm_alias(settings)
    archive = tmp_path / "backup"
    configuration = tmp_path / "veriq.json"
    try:
        await reset_isolated_tables(database)
        await migrate(settings)

        def seed():
            connection = connections[alias]
            _seed_snapshot(connection)
            with connection.cursor() as cursor:
                for table, next_id in _SOURCE_NEXT_IDS.items():
                    cursor.execute(f"ALTER TABLE {table} AUTO_INCREMENT=%s", [next_id])
                cursor.execute("ALTER TABLE veriq_run_system_logs AUTO_INCREMENT=25000")
            return (
                _read_row(connection, f"SELECT * FROM {AUDITED_TABLE}"),
                _read_row(connection, "SELECT * FROM veriq_runtime_user_owners"),
            )

        archived_version, archived_owner = await run_orm_connection(alias, seed)
        assert archived_version == {
            "id": 823,
            "version_num": packaged_heads()[0],
            "deleted": 0,
            "created_at": _CREATED,
            "updated_at": _UPDATED,
            "created_by": "SYSTEM:ORIGINAL_RELEASE",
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
        for key, contents in (
            (_LIVE_KEY, _LIVE_BYTES),
            (_REQUIREMENT_KEY, _REQUIREMENT_BYTES),
            (_EXPIRED_KEY, _EXPIRED_BYTES),
            (_TOMBSTONE_KEY, b""),
        ):
            s3.put_object(Bucket=_SOURCE_BUCKET, Key=key, Body=contents)
        receipt = await backup(
            database, settings, archive, services_stopped=True, configuration_path=configuration
        )
        manifest = json.loads((archive / "manifest.json").read_text(encoding="utf-8"))
        assert manifest["format"] == "veriq-backup-2"
        assert "django_migrations" not in manifest["tables"]
        assert {
            name: manifest["tables"][name]["nextId"] for name in _SOURCE_NEXT_IDS
        } == _SOURCE_NEXT_IDS
        assert manifest["tables"]["veriq_run_system_logs"]["nextId"] == 25000
        assert {
            name: manifest["tables"][name]["nextId"] for name in _MANUAL_NEXT_IDS
        } == _MANUAL_NEXT_IDS
        assert {entry["key"] for entry in manifest["s3Objects"]} == {_LIVE_KEY, _REQUIREMENT_KEY}
        assert manifest["s3Tombstones"] == [_TOMBSTONE_KEY]

        # Recreate a clean target in the same explicitly isolated database, verifying the framework's own
        # migration rows are handled only by migrate.
        await reset_isolated_tables(database)
        await migrate(settings)

        def read_ledger():
            connection = connections[alias]
            return (
                _read_row(connection, f"SELECT * FROM {AUDITED_TABLE}"),
                _read_row(connection, "SELECT * FROM django_migrations WHERE app='veriq_schema'"),
            )

        fresh_version, fresh_recorder = await run_orm_connection(alias, read_ledger)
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
        assert await run_orm_connection(alias, read_ledger) == (fresh_version, fresh_recorder)

        def check_rollback_and_raise_floor():
            connection = connections[alias]
            with connection.cursor() as cursor:
                cursor.execute("SELECT @@SESSION.foreign_key_checks")
                assert cursor.fetchone() == (1,)
                for table in (
                    "veriq_users",
                    "veriq_runtimes",
                    "veriq_runtime_user_owners",
                    "veriq_artifacts",
                ):
                    cursor.execute(f"SELECT COUNT(*) FROM {table}")
                    assert cursor.fetchone() == (0,)
                assert _read_next_ids(connection)["veriq_users"] >= _SOURCE_NEXT_IDS["veriq_users"]
                cursor.execute("ALTER TABLE veriq_users AUTO_INCREMENT=%s", [_TARGET_USER_NEXT_ID])

        cancelled_files = tmp_path / "cancelled-files"
        cancelled_settings = settings.model_copy(
            update={
                "artifact_s3_bucket": _CANCELLED_BUCKET,
                "artifact_directory": str(cancelled_files),
            }
        )
        loaded, release = Event(), Event()
        load_rows = recovery._load_restore_rows

        def pause_before_commit(*args, **kwargs):
            """First complete real MySQL row writes and pause before commit.

            Cancel the original calling task to trigger rollback of the same physical transaction.
            """
            load_rows(*args, **kwargs)
            loaded.set()
            assert release.wait(30)

        with monkeypatch.context() as patch:
            patch.setattr(recovery, "_load_restore_rows", pause_before_commit)
            pending = asyncio.create_task(
                restore(
                    database,
                    cancelled_settings,
                    archive,
                    expected_digest=receipt,
                    **restore_options,
                )
            )
            try:
                assert await asyncio.to_thread(loaded.wait, 20)
                pending.cancel()
                await asyncio.sleep(0)
            finally:
                release.set()
            with pytest.raises(asyncio.CancelledError):
                await pending
        assert (cancelled_files / ".veriq-restore-incomplete").is_file()
        assert await run_orm_connection(alias, read_ledger) == (fresh_version, fresh_recorder)

        await run_orm_connection(alias, check_rollback_and_raise_floor)
        target_files = tmp_path / "target-files"
        target_settings = settings.model_copy(
            update={"artifact_s3_bucket": _TARGET_BUCKET, "artifact_directory": str(target_files)}
        )
        await restore(
            database, target_settings, archive, expected_digest=receipt, **restore_options
        )
        assert not (target_files / ".veriq-restore-incomplete").exists()
        assert await run_orm_connection(alias, read_ledger) == (archived_version, fresh_recorder)

        def check_restored():
            connection = connections[alias]
            assert _MANUAL_NEXT_IDS.keys() <= installed_tables(connection).keys()
            for table, identifier, business_id in (
                ("veriq_users", 211, _USER),
                ("veriq_workspaces", 307, _WORKSPACE),
                ("veriq_runtimes", 419, _RUNTIME),
            ):
                assert _read_row(connection, f"SELECT id,business_id FROM {table}") == {
                    "id": identifier,
                    "business_id": business_id,
                }
            recovered_owner = _read_row(connection, "SELECT * FROM veriq_runtime_user_owners")
            assert recovered_owner.pop("id") != archived_owner.pop("id")
            assert recovered_owner == archived_owner
            installed_next_ids = _read_next_ids(connection)
            assert installed_next_ids["veriq_users"] == _TARGET_USER_NEXT_ID
            assert installed_next_ids[AUDITED_TABLE] == _SOURCE_NEXT_IDS[AUDITED_TABLE]
            assert installed_next_ids["veriq_run_system_logs"] == 25000
            assert (
                installed_next_ids["veriq_run_log_polls"] == _SOURCE_NEXT_IDS["veriq_run_log_polls"]
            )
            assert (
                installed_next_ids["veriq_defect_attachments"]
                == _SOURCE_NEXT_IDS["veriq_defect_attachments"]
            )
            assert installed_next_ids["veriq_agent_attachments"] == 28001
            assert installed_next_ids["veriq_requirement_attachments"] == 28002
            assert installed_next_ids["veriq_requirement_parsing"] == 28003
            assert {name: installed_next_ids[name] for name in _MANUAL_NEXT_IDS} == _MANUAL_NEXT_IDS
            assert (
                installed_next_ids["veriq_runtime_user_owners"]
                > _SOURCE_NEXT_IDS["veriq_runtime_user_owners"]
            )
            with connection.cursor() as cursor:
                cursor.execute(
                    "SELECT id,workspace_id,run_id,has_lease,lease_token,lease_until,next_due_at "
                    "FROM veriq_run_log_polls"
                )
                assert cursor.fetchall() == (
                    (618, _WORKSPACE, _EVIDENCE_RUN, 1, "previous-lease", _UPDATED, _CREATED),
                )
                cursor.execute("SELECT @@SESSION.foreign_key_checks")
                assert cursor.fetchone() == (1,)
                cursor.execute(
                    "SELECT storage_backend,bucket,object_key,payload FROM veriq_agent_attachments"
                )
                assert cursor.fetchone() == ("PENDING", _TARGET_BUCKET, _PENDING_KEY, b"pending")
                cursor.execute(
                    "SELECT storage_backend,bucket,object_key,payload FROM veriq_requirement_attachments"
                )
                assert cursor.fetchone() == ("S3", _TARGET_BUCKET, _REQUIREMENT_KEY, b"")
                cursor.execute(
                    "SELECT workspace_id,document_id,state,automatic_text,"
                    "manual_text,edit_revision FROM veriq_requirement_parsing"
                )
                assert cursor.fetchone() == (
                    _WORKSPACE,
                    _REQUIREMENT_ATTACHMENT,
                    "SUCCEEDED",
                    "parsed",
                    "edited",
                    2,
                )
                cursor.execute("SELECT role_policy FROM veriq_workspaces")
                recovered_policy = json.loads(cursor.fetchone()[0])
                assert RolePolicy.load(recovered_policy).version == 2
                assert "edit" not in recovered_policy["roles"]["EDITOR"]
                cursor.execute("SELECT sha256,has_expired_at FROM veriq_artifacts")
                assert dict(cursor.fetchall()) == {_LIVE_HASH: 0, _EXPIRED_HASH: 1}
                cursor.execute("SELECT business_id, proposal FROM veriq_agent_turns")
                assert dict(cursor.fetchall()) == {_SQL_NULL_TURN: None, _JSON_NULL_TURN: "null"}
                cursor.execute(
                    "SELECT id,workspace_id,revision,source_repository_url,source_repository_ref,log_source_key "
                    "FROM veriq_workspace_evidence_sources"
                )
                assert cursor.fetchone() == (
                    521,
                    _WORKSPACE,
                    3,
                    "https://source.example.invalid/repository",
                    "main",
                    "collector",
                )
                cursor.execute(
                    "SELECT id,business_id,workspace_id,run_id,source_key,event_hash,event_at,message "
                    "FROM veriq_run_system_logs"
                )
                assert cursor.fetchone() == (
                    617,
                    _LOG_EVENT,
                    _WORKSPACE,
                    _EVIDENCE_RUN,
                    "collector",
                    _LOG_HASH,
                    _CREATED,
                    "依赖服务已就绪",
                )
                cursor.execute(
                    "SELECT id,business_id,state,completed_at FROM veriq_manual_executions"
                )
                assert cursor.fetchone() == (19000, _MANUAL_EXECUTION, "FAILED", _UPDATED)
                cursor.execute(
                    "SELECT id,execution_id,step_number,outcome FROM veriq_manual_step_results"
                )
                assert cursor.fetchone() == (19100, _MANUAL_EXECUTION, 1, "FAILED")
                cursor.execute(
                    "SELECT id,business_id,manual_execution_id,state FROM veriq_test_defects"
                )
                assert cursor.fetchone() == (19200, _MANUAL_DEFECT, _MANUAL_EXECUTION, "OPEN")
                cursor.execute(
                    "SELECT id,business_id,defect_id,name,size_bytes,payload FROM veriq_defect_attachments"
                )
                assert cursor.fetchone() == (
                    19300,
                    _DEFECT_ATTACHMENT,
                    19200,
                    "evidence.bin",
                    len(_DEFECT_BYTES),
                    _DEFECT_BYTES,
                )

        await run_orm_connection(alias, check_restored)
        assert {item["Key"] for item in s3.list_objects_v2(Bucket=_TARGET_BUCKET)["Contents"]} == {
            _LIVE_KEY,
            _REQUIREMENT_KEY,
            _TOMBSTONE_KEY,
        }
        for key, expected in (
            (_LIVE_KEY, _LIVE_BYTES),
            (_TOMBSTONE_KEY, b""),
            (_REQUIREMENT_KEY, _REQUIREMENT_BYTES),
        ):
            body = s3.get_object(Bucket=_TARGET_BUCKET, Key=key)["Body"]
            try:
                assert body.read() == expected
            finally:
                body.close()
    finally:
        await database.close()

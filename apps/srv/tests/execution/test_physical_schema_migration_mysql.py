"""在实际 MySQL 历史结构上验证主键切换、审计和外键保护。"""

from datetime import datetime
from pathlib import Path

from alembic import command
from alembic.config import Config
import pytest
import sqlalchemy as sa

from migration_history import legacy_insert
from veriq_server import migrate

_LEGACY = "0036_session_versions"
_PHYSICAL = "0037_physical_schema"
_OPTIONAL = "0038_optional_relations"
_POLICY = "0039_workspace_role_policy"
_EMPLOYEE = "00000000-0000-0000-0000-000000000001"
_SOURCE_WORKSPACE = "00000000-0000-0000-0000-000000000002"
_OTHER_WORKSPACE = "00000000-0000-0000-0000-000000000003"
_RESOURCE = "00000000-0000-0000-0000-000000000004"
_HISTORICAL_TIME = datetime(2025, 4, 1, 1, 17, 49, 234567)
_ACCOUNT_CREATOR = "00000000-0000-0000-0000-000000000005"
_SERVICE_ACCOUNT = "00000000-0000-0000-0000-000000000006"
_EXECUTION_TOKEN = "00000000-0000-0000-0000-000000000007"
_PLAN = "00000000-0000-0000-0000-000000000008"
_RUNTIME = "00000000-0000-0000-0000-000000000009"
_ARTIFACT_HASH = "b" * 64


async def _execute(connection, sql, **params):
    return await connection.execute(sa.text(sql), params)


async def _change_revision(connection, revision, *, downgrade=False):
    config = Config()
    config.set_main_option("script_location", str(Path(migrate.__file__).parent / "migrations"))

    def change(sync):
        config.attributes["connection"] = sync
        operation = command.downgrade if downgrade else command.upgrade
        operation(config, revision)

    await connection.run_sync(change)
    await connection.commit()


async def _seed_legacy_draft(connection):
    await _execute(
        connection,
        "INSERT INTO veriq_users "
        "(id, email, display_name, password_hash, disabled, system_admin, created_at) "
        "VALUES (:id, 'historic@example.invalid', 'Historical User', 'hash', 0, 0, :time)",
        id=_EMPLOYEE,
        time=_HISTORICAL_TIME,
    )
    for workspace, key in ((_SOURCE_WORKSPACE, "source"), (_OTHER_WORKSPACE, "other")):
        await _execute(
            connection,
            "INSERT INTO veriq_workspaces (id, `key`, name, archived, created_at) "
            "VALUES (:id, :key, :key, 0, :time)",
            id=workspace,
            key=key,
            time=_HISTORICAL_TIME,
        )
    await _execute(
        connection,
        "INSERT INTO veriq_resources (id, workspace_id, kind, `key`, name, status) "
        "VALUES (:id, :workspace, 'ELEMENT_CATALOG', 'catalog', 'Catalog', 'DRAFT')",
        id=_RESOURCE,
        workspace=_SOURCE_WORKSPACE,
    )
    await _execute(
        connection,
        "INSERT INTO veriq_resource_drafts "
        "(resource_id, workspace_id, revision, document_json, updated_by, updated_at) "
        "VALUES (:resource, :workspace, 4294967296, :document, :editor, :time)",
        resource=_RESOURCE,
        workspace=_SOURCE_WORKSPACE,
        document='{"legacy":true}',
        editor=_EMPLOYEE,
        time=_HISTORICAL_TIME,
    )
    await connection.commit()


@pytest.mark.parametrize("interrupted", [False, True])
async def test_workspace_role_policy_upgrade_preserves_data_and_checks_shape(
    migration_database, interrupted
):
    from veriq_server.db import Base
    from veriq_server.schema_inspection import inspect_mysql_schema

    connection = migration_database
    await _change_revision(connection, _OPTIONAL)
    await _execute(
        connection,
        "INSERT INTO veriq_workspaces (business_id, `key`, name, updated_at, updated_by) "
        "VALUES (:workspace, 'policy', 'Existing', :updated, 'SYSTEM:HISTORY')",
        workspace=_SOURCE_WORKSPACE,
        updated=_HISTORICAL_TIME,
    )
    await connection.commit()
    if interrupted:
        # MySQL 可在物理 ALTER 提交后、Alembic 记录前中断。
        await _execute(
            connection,
            "ALTER TABLE veriq_workspaces ADD COLUMN role_policy JSON NOT NULL DEFAULT (JSON_OBJECT())",
        )
        await _execute(
            connection,
            "INSERT INTO veriq_workspaces (business_id, `key`, role_policy) "
            "VALUES (:workspace, 'existing-policy', JSON_OBJECT('version', 2, 'roles', JSON_OBJECT()))",
            workspace=_OTHER_WORKSPACE,
        )
        await connection.commit()
    await _change_revision(connection, _POLICY)
    assert (
        await _execute(connection, "SELECT version_num FROM veriq_alembic_version")
    ).scalar_one() == _POLICY
    assert (
        await _execute(
            connection,
            "SELECT name, updated_at, updated_by, "
            "JSON_UNQUOTE(JSON_EXTRACT(role_policy, '$.version')), "
            "JSON_CONTAINS(role_policy, JSON_QUOTE('manage_role_policy'), '$.roles.OWNER') "
            "FROM veriq_workspaces WHERE business_id=:workspace",
            workspace=_SOURCE_WORKSPACE,
        )
    ).one() == ("Existing", _HISTORICAL_TIME, "SYSTEM:HISTORY", "1", 1)
    if interrupted:
        assert (
            await _execute(
                connection,
                "SELECT JSON_UNQUOTE(JSON_EXTRACT(role_policy, '$.version')) "
                "FROM veriq_workspaces WHERE business_id=:workspace",
                workspace=_OTHER_WORKSPACE,
            )
        ).scalar_one() == "2"
    await _change_revision(connection, "head")
    scopes = set(Base.metadata.tables) | {"veriq_alembic_version"}
    assert not await connection.run_sync(lambda sync: inspect_mysql_schema(sync, scopes))

    await _execute(
        connection, "ALTER TABLE veriq_workspaces MODIFY role_policy JSON NULL DEFAULT NULL"
    )
    assert any(
        issue.table == "veriq_workspaces" and issue.column == "physical_definition"
        for issue in await connection.run_sync(lambda sync: inspect_mysql_schema(sync, scopes))
    )


async def test_legacy_upgrade_preserves_history_and_scoped_foreign_keys(migration_database):
    connection = migration_database
    await _execute(
        connection,
        "CREATE TABLE veriq_alembic_version (version_num VARCHAR(32) NOT NULL PRIMARY KEY)",
    )
    await _change_revision(connection, _LEGACY)
    await _seed_legacy_draft(connection)

    await _change_revision(connection, _PHYSICAL)

    draft = (
        await _execute(
            connection,
            "SELECT id, resource_id, workspace_id, revision, JSON_EXTRACT(document_json, '$.legacy'), "
            "last_editor_user_id, created_by, updated_by, updated_at FROM veriq_resource_drafts",
        )
    ).one()
    assert draft.id > 0
    assert tuple(draft)[1:] == (
        _RESOURCE,
        _SOURCE_WORKSPACE,
        2**32,
        "true",
        _EMPLOYEE,
        "SYSTEM:UNKNOWN_LEGACY",
        f"USER:{_EMPLOYEE}",
        _HISTORICAL_TIME,
    )
    assert (
        await _execute(
            connection,
            "SELECT business_id, created_at, created_by FROM veriq_users",
        )
    ).one() == (_EMPLOYEE, _HISTORICAL_TIME, "SYSTEM:UNKNOWN_LEGACY")
    version = (
        await _execute(
            connection,
            "SELECT id, version_num, created_by, updated_by, created_at, updated_at "
            "FROM veriq_alembic_version",
        )
    ).one()
    assert version.id > 0 and version.version_num == _PHYSICAL
    assert version.created_by == "SYSTEM:UNKNOWN_LEGACY"
    assert version.updated_by == "SYSTEM:ALEMBIC"
    assert version.created_at <= version.updated_at
    with pytest.raises(sa.exc.IntegrityError):
        await _execute(
            connection,
            "UPDATE veriq_resource_drafts SET workspace_id=:workspace",
            workspace=_OTHER_WORKSPACE,
        )
    with pytest.raises(sa.exc.OperationalError, match="ck_installation_singleton_key"):
        await _execute(connection, "INSERT INTO veriq_installation (singleton_key) VALUES (2)")
    await connection.rollback()

    with pytest.raises(RuntimeError, match="physical schema.*downgrade refused"):
        await _change_revision(connection, _LEGACY, downgrade=True)
    assert (
        await _execute(connection, "SELECT version_num FROM veriq_alembic_version")
    ).scalar_one() == _PHYSICAL


async def test_clean_chain_uses_physical_alembic_version_table(migration_database):
    connection = migration_database
    await _change_revision(connection, _LEGACY)

    rows = (
        await _execute(
            connection,
            "SELECT column_name AS name, column_type, column_key, extra "
            "FROM information_schema.columns "
            "WHERE table_schema=DATABASE() AND table_name='veriq_alembic_version'",
        )
    ).all()
    columns = {row.name: tuple(row)[1:] for row in rows}
    assert columns["id"] == ("bigint", "PRI", "auto_increment")
    assert columns["version_num"] == ("varchar(32)", "UNI", "")
    assert {"created_at", "created_by", "updated_at", "updated_by"} <= columns.keys()
    audit_query = "SELECT created_by, updated_by FROM veriq_alembic_version"
    assert (await _execute(connection, audit_query)).one() == ("SYSTEM:ALEMBIC", "SYSTEM:ALEMBIC")
    # 旧有显式维护身份不能留作下一次 Alembic 更新的操作者。
    await _execute(connection, "UPDATE veriq_alembic_version SET updated_by='SYSTEM:TEST'")
    await connection.commit()
    await _change_revision(connection, _PHYSICAL)
    assert (
        await _execute(
            connection,
            "SELECT id, version_num FROM veriq_alembic_version",
        )
    ).one().version_num == _PHYSICAL
    assert (await _execute(connection, audit_query)).one() == ("SYSTEM:ALEMBIC", "SYSTEM:ALEMBIC")

    primary = (
        await _execute(
            connection,
            "SELECT column_name, column_type, extra FROM information_schema.columns "
            "WHERE table_schema=DATABASE() AND column_key='PRI'",
        )
    ).all()
    assert len(primary) == 58
    assert {tuple(row) for row in primary} == {("id", "bigint", "auto_increment")}
    assert not (
        await _execute(
            connection,
            "SELECT index_name FROM information_schema.statistics "
            "WHERE table_schema=DATABASE() AND index_name <> 'PRIMARY' "
            "AND ((non_unique=0 AND LEFT(index_name, 4) <> 'unq_') "
            "OR (non_unique=1 AND LEFT(index_name, 4) <> 'idx_'))",
        )
    ).all()

    timestamp_query = "SELECT created_at, updated_at FROM veriq_installation"
    before = (await _execute(connection, timestamp_query)).one()
    await _execute(connection, "UPDATE veriq_installation SET initialized=1")
    after = (await _execute(connection, timestamp_query)).one()
    assert before.created_at == after.created_at
    assert before.updated_at < after.updated_at
    await connection.rollback()


class _SimulatedInterruption(RuntimeError):
    """在 MySQL 明确执行 DDL 后中止当前 Alembic 运行。"""


async def _interrupt_after_ddl(connection, prefix, clause):
    def after_ddl(conn, cursor, statement, parameters, context, executemany):
        if statement.startswith(prefix) and clause in statement:
            raise _SimulatedInterruption(prefix)

    sa.event.listen(connection.sync_connection, "after_cursor_execute", after_ddl)
    try:
        with pytest.raises(_SimulatedInterruption):
            await _change_revision(connection, _PHYSICAL)
    finally:
        sa.event.remove(connection.sync_connection, "after_cursor_execute", after_ddl)
    await connection.rollback()
    assert (
        await _execute(connection, "SELECT version_num FROM veriq_alembic_version")
    ).scalar_one() == _LEGACY
    await connection.commit()


async def test_0037_resumes_after_implicit_ddl_commits(migration_database):
    connection = migration_database
    await _execute(
        connection,
        "CREATE TABLE veriq_alembic_version (version_num VARCHAR(32) NOT NULL PRIMARY KEY)",
    )
    await _change_revision(connection, _LEGACY)
    await _seed_legacy_draft(connection)

    await _interrupt_after_ddl(connection, "ALTER TABLE `veriq_resource_drafts`", "ADD COLUMN id")
    draft_query = "SELECT id, updated_by, updated_at FROM veriq_resource_drafts"
    converted = (await _execute(connection, draft_query)).one()
    assert converted.id > 0
    assert converted.updated_by == "SYSTEM:UNKNOWN_LEGACY"
    assert converted.updated_at == _HISTORICAL_TIME
    await connection.commit()

    await _interrupt_after_ddl(connection, "ALTER TABLE `veriq_resource_drafts`", "ADD CONSTRAINT")
    await _interrupt_after_ddl(connection, "ALTER TABLE veriq_alembic_version DROP PRIMARY KEY", "")
    version_id = (await _execute(connection, "SELECT id FROM veriq_alembic_version")).scalar_one()
    await connection.commit()

    await _change_revision(connection, _PHYSICAL)
    assert (await _execute(connection, draft_query)).one() == (
        converted.id,
        f"USER:{_EMPLOYEE}",
        _HISTORICAL_TIME,
    )
    assert (
        await _execute(connection, "SELECT id, version_num FROM veriq_alembic_version")
    ).one() == (version_id, _PHYSICAL)


async def test_0037_attributes_service_jobs_and_runs_to_the_service_account(migration_database):
    connection = migration_database
    await _change_revision(connection, _LEGACY)
    await _seed_legacy_draft(connection)
    await legacy_insert(
        connection,
        "veriq_users",
        id=_ACCOUNT_CREATOR,
        email="service-owner@example.invalid",
        display_name="Service Owner",
        password_hash="hash",
        disabled=False,
        system_admin=False,
    )
    await legacy_insert(
        connection,
        "veriq_service_accounts",
        id=_SERVICE_ACCOUNT,
        workspace_id=_SOURCE_WORKSPACE,
        name="Historical Service",
        disabled=False,
        created_by=_ACCOUNT_CREATOR,
        created_at=_HISTORICAL_TIME,
    )
    await legacy_insert(
        connection,
        "veriq_service_tokens",
        id=_EXECUTION_TOKEN,
        service_account_id=_SERVICE_ACCOUNT,
        token_hash="a" * 64,
        purpose="EXECUTION",
        expires_at=_HISTORICAL_TIME,
        created_at=_HISTORICAL_TIME,
        plan_scopes=[_PLAN],
        operation_scopes=["trigger"],
    )
    await legacy_insert(
        connection,
        "veriq_execution_plans",
        id=_PLAN,
        workspace_id=_SOURCE_WORKSPACE,
        name="Historical Plan",
        revision=1,
        next_sequence=1,
        archived=False,
        selection={},
        created_by=_ACCOUNT_CREATOR,
        created_at=_HISTORICAL_TIME,
    )
    for workspace in (_SOURCE_WORKSPACE, _OTHER_WORKSPACE):
        await legacy_insert(
            connection,
            "veriq_artifacts",
            workspace_id=workspace,
            sha256=_ARTIFACT_HASH,
            content=b"{}",
            size_bytes=2,
            media_type="application/json",
        )
    for job_id, token, actor in (
        ("employee-job", None, _EMPLOYEE),
        ("service-job", _EXECUTION_TOKEN, _ACCOUNT_CREATOR),
    ):
        await legacy_insert(
            connection,
            "veriq_jobs",
            id=job_id,
            workspace_id=_SOURCE_WORKSPACE,
            kind="VALIDATE",
            subject_id=_RESOURCE,
            state="QUEUED",
            snapshot_hash=_ARTIFACT_HASH,
            manifest_hash=_ARTIFACT_HASH,
            requester_service_token_id=token,
            required_capabilities={"revalidationPlanId": _PLAN} if token else {},
            created_by=actor,
            created_at=_HISTORICAL_TIME,
        )
    for run_id, workspace, token, creator, plan in (
        ("employee-run", _SOURCE_WORKSPACE, None, _EMPLOYEE, None),
        ("service-run", _SOURCE_WORKSPACE, _EXECUTION_TOKEN, _ACCOUNT_CREATOR, _PLAN),
        ("other-scope-run", _OTHER_WORKSPACE, _EXECUTION_TOKEN, _EMPLOYEE, None),
    ):
        await legacy_insert(
            connection,
            "veriq_runs",
            id=run_id,
            workspace_id=workspace,
            created_by=creator,
            idempotency_key=run_id,
            request_hash=_ARTIFACT_HASH,
            trigger_kind="HTTP_TRIGGER",
            source="LOCAL",
            state="QUEUED",
            snapshot_hash=_ARTIFACT_HASH,
            created_at=_HISTORICAL_TIME,
            requester_service_token_id=token,
            plan_id=plan,
            plan_revision=1 if plan else None,
            plan_sequence=1 if plan else None,
        )
    await connection.commit()

    await _interrupt_after_ddl(connection, "ALTER TABLE `veriq_jobs`", "ADD COLUMN id")
    assert (
        await _execute(connection, "SELECT id FROM veriq_service_tokens")
    ).scalar_one() == _EXECUTION_TOKEN
    assert (
        await _execute(
            connection, "SELECT created_by FROM veriq_jobs WHERE business_id='service-job'"
        )
    ).scalar_one() == "SYSTEM:UNKNOWN_LEGACY"
    await connection.commit()
    await _change_revision(connection, _PHYSICAL)

    # Legacy token ownership is authoritative even for historical expired credentials.
    columns = (
        "business_id, initiator_user_id, requester_service_token_id, created_by, updated_by, "
        "created_at"
    )
    rows = (
        await _execute(connection, f"SELECT {columns} FROM veriq_jobs ORDER BY business_id")
    ).all()
    assert rows == [
        (
            "employee-job",
            _EMPLOYEE,
            None,
            f"USER:{_EMPLOYEE}",
            "SYSTEM:UNKNOWN_LEGACY",
            _HISTORICAL_TIME,
        ),
        (
            "service-job",
            _ACCOUNT_CREATOR,
            _EXECUTION_TOKEN,
            f"SERVICE:{_SERVICE_ACCOUNT}",
            "SYSTEM:UNKNOWN_LEGACY",
            _HISTORICAL_TIME,
        ),
    ]
    rows = (
        await _execute(connection, f"SELECT {columns} FROM veriq_runs ORDER BY business_id")
    ).all()
    assert rows == [
        (
            "employee-run",
            _EMPLOYEE,
            None,
            f"USER:{_EMPLOYEE}",
            "SYSTEM:UNKNOWN_LEGACY",
            _HISTORICAL_TIME,
        ),
        (
            "other-scope-run",
            _EMPLOYEE,
            _EXECUTION_TOKEN,
            "SYSTEM:UNKNOWN_LEGACY",
            "SYSTEM:UNKNOWN_LEGACY",
            _HISTORICAL_TIME,
        ),
        (
            "service-run",
            _ACCOUNT_CREATOR,
            _EXECUTION_TOKEN,
            f"SERVICE:{_SERVICE_ACCOUNT}",
            "SYSTEM:UNKNOWN_LEGACY",
            _HISTORICAL_TIME,
        ),
    ]


async def test_0037_keeps_active_bindings_and_defaults_new_bindings_to_inactive(migration_database):
    connection = migration_database
    await _change_revision(connection, _LEGACY)
    await _seed_legacy_draft(connection)
    await legacy_insert(
        connection,
        "veriq_runtimes",
        id=_RUNTIME,
        owner_user_id=_EMPLOYEE,
        name="Historical Runtime",
        location="LOCAL",
        trust_status="APPROVED",
        capabilities={},
        created_at=_HISTORICAL_TIME,
    )
    await legacy_insert(
        connection,
        "veriq_runtime_bindings",
        runtime_id=_RUNTIME,
        workspace_id=_SOURCE_WORKSPACE,
        shared_with_workspace=True,
        allow_credential_delivery=False,
        active=True,
    )
    await connection.commit()
    await _change_revision(connection, _PHYSICAL)
    await _execute(
        connection,
        "INSERT INTO veriq_runtime_bindings (runtime_id, workspace_id) "
        "VALUES (:runtime, :workspace)",
        runtime=_RUNTIME,
        workspace=_OTHER_WORKSPACE,
    )
    rows = (
        await _execute(
            connection,
            "SELECT workspace_id, active FROM veriq_runtime_bindings " "ORDER BY workspace_id",
        )
    ).all()
    assert rows == [(_SOURCE_WORKSPACE, 1), (_OTHER_WORKSPACE, 0)]


async def test_0037_refuses_to_advance_with_an_invalid_legacy_reference(migration_database):
    connection = migration_database
    await _change_revision(connection, _LEGACY)
    await _seed_legacy_draft(connection)
    await _execute(connection, "SET SESSION foreign_key_checks=0")
    try:
        await _execute(
            connection,
            "UPDATE veriq_resource_drafts SET workspace_id=:invalid",
            invalid=_OTHER_WORKSPACE,
        )
        await connection.commit()
    finally:
        await _execute(connection, "SET SESSION foreign_key_checks=1")
        await connection.commit()

    with pytest.raises(sa.exc.IntegrityError, match="foreign key constraint fails"):
        await _change_revision(connection, _PHYSICAL)
    await connection.rollback()
    assert (
        await _execute(connection, "SELECT version_num FROM veriq_alembic_version")
    ).scalar_one() == _LEGACY
    assert (
        await _execute(connection, "SELECT workspace_id FROM veriq_resource_drafts")
    ).scalar_one() == _OTHER_WORKSPACE

    await _execute(
        connection,
        "UPDATE veriq_resource_drafts SET workspace_id=:original, updated_at=updated_at",
        original=_SOURCE_WORKSPACE,
    )
    await connection.commit()
    await _change_revision(connection, _PHYSICAL)
    assert (
        await _execute(connection, "SELECT version_num FROM veriq_alembic_version")
    ).scalar_one() == _PHYSICAL

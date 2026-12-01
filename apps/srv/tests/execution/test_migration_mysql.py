"""迁移测试先在真实旧版表结构写入受控源码和排队任务，再验证升级保留事实；当前非空制品的降级拒绝另作负例。

旧数据使用固定身份、时间和独立序列化输入，避免用新版接口生成含保留历史的制品后再尝试抹掉年龄列。
所有模式切换都沿用现有独占测试数据库，异常路径也必须经真实 Alembic 恢复当前版本。
"""

import argparse
import contextlib
import datetime
import hashlib
import json
import uuid

import pytest
import sqlalchemy as sa

from migration_history import (
    change_revision,
    current_head,
    legacy_insert,
    seed_legacy_admin,
    seed_legacy_workspace,
)
import test_auth
from veriq_server import cli, db as models


async def _seed_queued_validation(connection):
    """在真实 0005 表写入已安装管理员、资源、制品和排队任务。"""
    user_id = await seed_legacy_admin(connection)
    workspace_id = await seed_legacy_workspace(connection, user_id)
    resource, draft, artifacts, job = _legacy_rows(workspace_id, user_id)

    def seed(sync):
        for name, rows in (
            ("veriq_resources", [resource]),
            ("veriq_resource_drafts", [draft]),
            ("veriq_artifacts", artifacts),
            ("veriq_jobs", [job]),
        ):
            table = sa.Table(name, sa.MetaData(), autoload_with=sync, resolve_fks=False)
            if name == "veriq_jobs":
                assert "fence" not in table.c and "max_retries" not in table.c
            if name == "veriq_artifacts":
                assert "created_at" not in table.c
            sync.execute(table.insert(), rows)
            actual = sync.execute(sa.select(table)).mappings().all()
            assert len(actual) == len(rows)
            for expected in rows:
                assert expected in [{key: row[key] for key in expected} for row in actual]

    await connection.run_sync(seed)
    await connection.commit()
    return resource, draft, artifacts, job


async def test_upgrade_preserves_0005_queued_validate_and_source(historical_site):
    """用 0005 表中的数据验证当前 ORM、HTTP 读取、幂等领取与创建时间回填。"""
    fixture = None
    clock = sa.text("SELECT UTC_TIMESTAMP(6)")

    async def prepare(database):
        nonlocal fixture
        async with _migration_connection(database, "0005_runtimes") as (connection, change):
            rows = await _seed_queued_validation(connection)
            before_upgrade = await connection.scalar(clock)
            await change("head")
            after_upgrade = await connection.scalar(clock)
            fixture = rows, before_upgrade, after_upgrade

    async with historical_site(prepare) as (client, database):
        assert fixture is not None
        (resource, draft, artifacts, job), before_upgrade, after_upgrade = fixture
        workspace_id = resource["workspace_id"]
        assert (await test_auth.login(client)).status_code == 200
        async with database.sessions() as session:
            upgraded = await session.get(models.Job, job["id"])
            assert {key: getattr(upgraded, key) for key in job} == job
            assert upgraded.state == "QUEUED" and upgraded.fence == 0 and upgraded.max_retries == 0
            assert upgraded.run_id is None and upgraded.case_execution_id is None
            assert upgraded.active_attempt_id is None and upgraded.outcome is None
            for expected in artifacts:
                actual = await session.get(models.Artifact, (workspace_id, expected["sha256"]))
                assert {key: getattr(actual, key) for key in expected} == expected
                assert hashlib.sha256(actual.content).hexdigest() == expected["sha256"]
                assert actual.created_at is not None and actual.storage_backend == "INLINE"
            actual_draft = await session.get(models.ResourceDraft, resource["id"])
            assert {key: getattr(actual_draft, key) for key in draft} == draft

        path = f"/api/v1/workspaces/{workspace_id}/resources/{resource['id']}"
        assert (await client.get(path)).json()["data"] == {
            "id": resource["id"],
            "workspaceId": workspace_id,
            "kind": resource["kind"],
            "key": resource["key"],
            "name": resource["name"],
            "status": "DRAFT",
        }
        assert (await client.get(path + "/draft")).json()["data"]["content"] == draft[
            "document_json"
        ]
        preview = (await client.get(path + "/validation-preview")).json()["data"]
        assert preview["sourceHash"] == json.loads(artifacts[0]["content"])["sourceHash"]
        queued = await client.post(
            path + "/validate",
            json={"revision": draft["revision"], "sourceHash": preview["sourceHash"]},
        )
        assert queued.status_code == 202, queued.text
        assert queued.json()["data"] == {
            "id": job["id"],
            "workspaceId": workspace_id,
            "kind": "VALIDATE",
            "state": "QUEUED",
        }
        updated_account = (await client.get("/api/v1/account")).json()["data"]
        created_at = datetime.datetime.fromisoformat(updated_account.pop("createdAt"))
        assert (
            before_upgrade
            <= created_at.astimezone(datetime.UTC).replace(tzinfo=None)
            <= after_upgrade
        )
        assert updated_account == {
            "id": job["created_by"],
            "email": "admin@example.com",
            "displayName": "Administrator",
            "disabled": False,
            "systemAdmin": True,
        }


async def test_nonempty_artifact_refuses_downgrade_and_retains_history(historical_site):
    """保留历史制品的原始数据，并经当前 API 验证保留下来的校验入口仍可用。"""
    fixture = None

    async def prepare(database):
        nonlocal fixture
        async with _migration_connection(database, "0005_runtimes") as (connection, change):
            resource, draft, _, job = await _seed_queued_validation(connection)
            fixture = resource, draft, job
            # 0016 的来源列和 0017 的对话表必须在失败的完整降级路径上保持原状。
            await change("0036_session_versions")
            artifacts_query = sa.text("SELECT * FROM veriq_artifacts ORDER BY sha256")
            jobs_query = sa.text("SELECT * FROM veriq_jobs ORDER BY id")
            version_query = sa.text("SELECT version_num FROM veriq_alembic_version")
            before = (await connection.execute(artifacts_query)).all()
            jobs = (await connection.execute(jobs_query)).all()
            revision = await connection.scalar(version_query)
            assert len(before) == 2 and all(row.created_at is not None for row in before)
            with pytest.raises(
                RuntimeError,
                match="^Artifact retention history must be retained; downgrade refused$",
            ):
                await change("0005_runtimes", downgrade=True)
            await connection.rollback()
            assert (await connection.execute(artifacts_query)).all() == before
            assert (await connection.execute(jobs_query)).all() == jobs
            assert await _has_copy_audit_column(connection)
            assert await _has_agent_tables(connection)
            assert await connection.scalar(version_query) == revision

            # 只移除没有历史的复制来源列时，仍可降级且无需丢弃制品。
            await change("0015_artifact_retention", downgrade=True)
            assert not await _has_copy_audit_column(connection)
            assert (await connection.execute(artifacts_query)).all() == before
            await change("head")
            assert await _has_copy_audit_column(connection)

    async with historical_site(prepare) as (client, _):
        assert fixture is not None
        resource, draft, job = fixture
        assert (await test_auth.login(client)).status_code == 200
        path = f"/api/v1/workspaces/{resource['workspace_id']}/resources/{resource['id']}"
        assert (await client.get(path)).status_code == 200
        assert (await client.get("/api/v1/account")).status_code == 200
        preview = (await client.get(path + "/validation-preview")).json()["data"]
        queued = await client.post(
            path + "/validate",
            json={"revision": draft["revision"], "sourceHash": preview["sourceHash"]},
        )
        assert queued.status_code == 202, queued.text
        assert queued.json()["data"]["id"] == job["id"]
        workspace_route = f"/api/v1/workspaces/{resource['workspace_id']}"
        created = await client.post(
            f"{workspace_route}/resources",
            json={
                "kind": "ELEMENT_CATALOG",
                "key": "retention",
                "name": "Retention",
                "content": draft["document_json"],
            },
        )
        assert created.status_code == 201, created.text
        new_path = f"{workspace_route}/resources/{created.json()['data']['id']}"
        preview = (await client.get(new_path + "/validation-preview")).json()["data"]
        queued = await client.post(
            new_path + "/validate",
            json={"revision": preview["revision"], "sourceHash": preview["sourceHash"]},
        )
        assert queued.status_code == 202, queued.text


async def test_copy_provenance_refuses_direct_downgrade(legacy_database):
    """有来源标识时，跨过来源和对话版本的降级不能删除列、表或修改复制关系。"""
    database = legacy_database
    source, target, event_id = (str(uuid.uuid4()) for _ in range(3))
    async with _migration_connection(database, "0017_conversational_agent") as (connection, change):
        await _seed_copy_audit(connection, source, target, event_id)
        schema = sa.text(
            "SELECT table_name, ordinal_position, column_name, column_type "
            "FROM information_schema.columns WHERE table_schema = DATABASE() "
            "ORDER BY table_name, ordinal_position"
        )
        columns_before = (await connection.execute(schema)).all()
        version_query = sa.text("SELECT version_num FROM veriq_alembic_version")
        before = await connection.scalar(version_query)
        with pytest.raises(
            RuntimeError, match="^Dataset copy provenance must be retained; downgrade refused$"
        ):
            await change("0015_artifact_retention", downgrade=True)
        await connection.rollback()
        assert await _has_copy_audit_column(connection)
        assert await _has_agent_tables(connection)
        assert (await connection.execute(schema)).all() == columns_before
        assert await connection.scalar(version_query) == before
    async with database.sessions() as session:
        event = await session.get(models.AuditLog, event_id)
        assert (event.target_id, event.source_version_id) == (target, source)


async def _seed_copy_audit(connection, source, target, event_id):
    await legacy_insert(
        connection,
        "veriq_audit_logs",
        id=event_id,
        action="dataset.copied",
        target_id=target,
        source_version_id=source,
        created_at=datetime.datetime.now(datetime.UTC).replace(tzinfo=None),
    )
    await connection.commit()


async def test_upgrade_from_dataset_head_keeps_copy_provenance(legacy_database, tmp_path):
    """集成升级直接接受已部署数据集修订，来源审计继续可读，空对话表与唯一的新版本记录同时出现。"""
    database = legacy_database
    source, target, event_id = (str(uuid.uuid4()) for _ in range(3))
    async with _migration_connection(database, "0016_dataset_copy_audit") as (connection, change):
        assert await _has_copy_audit_column(connection)
        assert not await _has_agent_tables(connection)
        await _seed_copy_audit(connection, source, target, event_id)
        await change("0017_conversational_agent")
        version_query = sa.text("SELECT version_num FROM veriq_alembic_version")
        assert await connection.scalar(version_query) == "0017_conversational_agent"
        assert await _has_agent_tables(connection)
        await connection.commit()
        config_path = tmp_path / "operator.json"
        cli.secure_write(
            config_path,
            json.dumps(
                {
                    "database_url": database.engine.url.render_as_string(hide_password=False),
                    "environment": "development",
                    "public_url": "http://127.0.0.1:18889",
                    "master_key": "a" * 64,
                    "signing_key": "b" * 64,
                }
            ),
        )
        await cli.run(argparse.Namespace(config=config_path, command="migrate"))
        assert await connection.scalar(version_query) == current_head()
    async with database.sessions() as session:
        event = await session.get(models.AuditLog, event_id)
        assert (event.target_id, event.source_version_id) == (target, source)


async def test_bound_file_volume_refuses_relative_downgrade(legacy_database):
    """已绑定文件卷的安装不能回退到无法校验卷身份的架构，并保留旧值与不变的修订。"""
    volume_id = str(uuid.uuid4())
    async with _migration_connection(legacy_database, "0025_file_volume") as (connection, change):
        await connection.execute(
            sa.text("UPDATE veriq_installation SET file_volume_id=:volume WHERE id=1"),
            {"volume": volume_id},
        )
        await connection.commit()
        with pytest.raises(
            RuntimeError, match="^Bound FILE volume identity must be retained; downgrade refused$"
        ):
            await change("-1", downgrade=True)
        await connection.rollback()
        assert (
            await connection.scalar(sa.text("SELECT file_volume_id FROM veriq_installation"))
            == volume_id
        )
        assert (
            await connection.scalar(sa.text("SELECT version_num FROM veriq_alembic_version"))
            == "0025_file_volume"
        )


async def test_form_receipt_prevents_downgrade_and_preserves_large_revision(legacy_database):
    """验证已有私有回执阻止数据库回退，并读回实体标识及超出三十二位的修订号。"""
    database = legacy_database
    session_id, turn_id, receipt_id = (str(uuid.uuid4()) for _ in range(3))
    created = datetime.datetime(2026, 11, 27)
    revision = 2**40
    async with _migration_connection(database, "0028_resource_creation_identity") as (
        connection,
        change,
    ):
        user_id = await seed_legacy_admin(connection)
        workspace_id = await seed_legacy_workspace(connection, user_id)
        await legacy_insert(
            connection,
            "veriq_agent_sessions",
            id=session_id,
            user_id=user_id,
            workspace_id=workspace_id,
            title="Existing session",
            created_at=created,
            archived=False,
        )
        await legacy_insert(
            connection,
            "veriq_agent_turns",
            id=turn_id,
            session_id=session_id,
            request_id=turn_id,
            text="Open the fixture editor",
            status="COMPLETED",
            created_at=created,
            workspace_capability="FIXTURE",
        )
        await legacy_insert(
            connection,
            "veriq_agent_form_receipts",
            id=receipt_id,
            turn_id=turn_id,
            action="resource.draft_updated",
            target_id=str(uuid.uuid4()),
            revision=revision,
            created_at=created,
        )
        await connection.commit()
        version_query = sa.text("SELECT version_num FROM veriq_alembic_version")
        before_revision = await connection.scalar(version_query)
        before_schema = await connection.run_sync(_schema_shape)
        with pytest.raises(
            RuntimeError, match="Persisted Test Agent form receipts must be retained"
        ):
            await change("0026_agent_tasks", downgrade=True)
        assert await connection.scalar(version_query) == before_revision
        assert await connection.run_sync(_schema_shape) == before_schema
    async with database.sessions() as session:
        saved = await session.get(models.AgentFormReceipt, receipt_id)
        assert saved is not None and saved.turn_id == turn_id and saved.revision == revision


def _schema_shape(connection):
    """从真实连接反射全部表的列、索引和约束，证明拒绝回退前没有已被 MySQL 隐式提交的结构变更残留。"""
    inspector = sa.inspect(connection)
    return {
        table: {
            "columns": [
                (
                    column["name"],
                    str(column["type"]),
                    column["nullable"],
                    column["default"],
                )
                for column in inspector.get_columns(table)
            ],
            "indexes": inspector.get_indexes(table),
            "primary_key": inspector.get_pk_constraint(table),
            "foreign_keys": inspector.get_foreign_keys(table),
            "unique_constraints": inspector.get_unique_constraints(table),
        }
        for table in inspector.get_table_names()
    }


async def _has_agent_tables(connection):
    """反射所有 Agent 表，确保降级拒绝后版本号和真实结构仍一致，不能依赖回滚撤销 MySQL 隐式提交。"""
    tables = await connection.run_sync(lambda sync: sa.inspect(sync).get_table_names())
    return {"veriq_agent_settings", "veriq_agent_sessions", "veriq_agent_turns"} <= set(tables)


async def _has_copy_audit_column(connection):
    """通过数据库实际反射检查来源列是否存在，以免仅凭回滚后的版本记录误判不可回滚的结构变更。"""
    return await connection.run_sync(
        lambda sync: any(
            col["name"] == "source_version_id"
            for col in sa.inspect(sync).get_columns("veriq_audit_logs")
        )
    )


async def test_legacy_schema_restores_head_after_test_body_failure(historical_site):
    """已进入新版以前的修订时即使发生测试体异常，仍通过真实迁移恢复当前版本。"""

    async def prepare(database):
        version_query = sa.text("SELECT version_num FROM veriq_alembic_version")
        with pytest.raises(AssertionError, match="^controlled legacy fixture failure$"):
            async with _migration_connection(database, "0005_runtimes") as (connection, _):
                assert await connection.scalar(version_query) == "0005_runtimes"
                raise AssertionError("controlled legacy fixture failure")
        # 先于站点启动通过独立连接观察，确保站点的正常迁移步骤不会掩盖清理失败。
        async with database.engine.connect() as observer:
            assert await observer.scalar(version_query) == current_head()

    async with historical_site(prepare) as (client, _):
        assert (await client.get("/api/v1/setup")).status_code == 200


def _legacy_rows(workspace_id, user_id):
    """按旧版资源及任务表定义构造确定性输入，摘要直接来自受控 JSON 字节，不从迁移后的业务观察反推期望值。

    文档仅含整数、ASCII 字符和普通对象，排序紧凑 JSON 与规范字节一致。
    候选 UUID 绑定工作区、资源和修订；源码摘要只覆盖快照核心字段，清单再绑定任务身份。
    创建者、工作区和其他业务事实均按真实旧版表结构写入。
    """
    resource_id = "00000000-0000-4000-8000-000000000005"
    job_id = "00000000-0000-4000-8000-000000000006"
    created_at = datetime.datetime(2024, 6, 1, 12)
    content = {
        "kind": "ELEMENT_CATALOG",
        "document": {
            "schemaVersion": "1.0",
            "elements": [{"key": "save", "locator": {"by": "veriqId", "value": "save"}}],
        },
    }
    document_hash = hashlib.sha256(_json_bytes(content)).hexdigest()
    candidate_id = str(
        uuid.uuid5(uuid.NAMESPACE_URL, f"veriq:{workspace_id}:{resource_id}:1:{document_hash}")
    )
    snapshot = {
        "schemaVersion": "1.0",
        "workspaceId": workspace_id,
        "engineVersion": "0.1.0",
        "entryCaseVersionIds": [],
        "assets": [
            {
                "resourceId": resource_id,
                "versionId": candidate_id,
                "sha256": document_hash,
                **content,
            }
        ],
    }
    source_hash = hashlib.sha256(_json_bytes(snapshot)).hexdigest()
    snapshot.update(
        sourceHash=source_hash,
        validationTarget={
            "resourceId": resource_id,
            "versionId": candidate_id,
            "revision": 1,
        },
    )
    source = _json_bytes(snapshot)
    snapshot_hash = hashlib.sha256(source).hexdigest()
    manifest = _json_bytes(
        {
            "schemaVersion": "1.0",
            "workspaceId": workspace_id,
            "jobId": job_id,
            "snapshotSha256": snapshot_hash,
            "engineVersion": "0.1.0",
            "kind": "VALIDATE",
            "resourceId": resource_id,
            "revision": 1,
            "sourceHash": source_hash,
        }
    )
    manifest_hash = hashlib.sha256(manifest).hexdigest()
    resource = {
        "id": resource_id,
        "workspace_id": workspace_id,
        "kind": "ELEMENT_CATALOG",
        "key": "migration",
        "name": "Migration",
        "status": "DRAFT",
        "latest_version_id": None,
    }
    draft = {
        "resource_id": resource_id,
        "workspace_id": workspace_id,
        "revision": 1,
        "document_json": content,
        "updated_by": user_id,
        "updated_at": created_at,
    }
    artifacts = [
        {
            "workspace_id": workspace_id,
            "sha256": digest,
            "content": raw,
            "size_bytes": len(raw),
            "media_type": "application/json",
        }
        for digest, raw in ((snapshot_hash, source), (manifest_hash, manifest))
    ]
    job = {
        "id": job_id,
        "workspace_id": workspace_id,
        "kind": "VALIDATE",
        "subject_id": resource_id,
        "state": "QUEUED",
        "snapshot_hash": snapshot_hash,
        "manifest_hash": manifest_hash,
        "validation_key": hashlib.sha256(
            _json_bytes(
                {
                    "resourceId": resource_id,
                    "revision": 1,
                    "sourceHash": source_hash,
                }
            )
        ).hexdigest(),
        "required_capabilities": {"engineVersion": "0.1.0", "compileAssets": True},
        "active_attempt_id": None,
        "created_by": user_id,
        "created_at": created_at,
    }
    return resource, draft, artifacts, job


def _json_bytes(value):
    """受控夹具仅使用无需浮点或特殊 Unicode 规范化的 JSON 值，以独立标准库编码冻结输入及预期摘要。

    不调用资源领域的快照或摘要函数，避免生产构造器与测试同时发生同一种错误。
    """
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


@contextlib.asynccontextmanager
async def _migration_connection(database, initial_revision):
    """空库直接迁入历史修订，退出后用真实 Alembic 恢复发行头。"""
    head = current_head()
    async with database.engine.connect() as connection:

        async def change(revision, *, downgrade=False):
            await change_revision(connection, revision, downgrade=downgrade)

        await change(initial_revision)
        try:
            yield connection, change
        finally:
            await connection.rollback()
            await change("head")
            assert (
                await connection.scalar(sa.text("SELECT version_num FROM veriq_alembic_version"))
                == head
            )


async def test_provider_search_column_backfills_only_public_urls(legacy_database):
    """旧库回填必须保留合法但不再获准的公开地址，并将带凭据的旧地址投影为界面相同的遮蔽文字。"""
    urls = ["https://former.example/model", "https://user:fixture@example/model"]
    async with _migration_connection(legacy_database, "0031_table_queries") as (connection, change):
        user_id = await seed_legacy_admin(connection)
        workspace_id = await seed_legacy_workspace(connection, user_id)

        def seed(sync):
            """使用真实旧版数据表插入两个供应商配置，避开新模型自动计算公开地址的行为，确保测试验证的是迁移回填而非写
            入钩子。
            """
            providers = sa.Table("veriq_ai_providers", sa.MetaData(), autoload_with=sync)
            assert "public_base_url" not in providers.c
            for url in urls:
                sync.execute(
                    providers.insert().values(
                        id=str(uuid.uuid4()),
                        workspace_id=workspace_id,
                        revision=1,
                        enabled=False,
                        deleted=False,
                        config={"baseURL": url},
                        key_id="fixture",
                        key_version=str(uuid.uuid4()),
                        nonce=b"fixture",
                        ciphertext=b"fixture",
                    )
                )

        await connection.run_sync(seed)
        await connection.commit()
        await change("head")
        values = (
            (await connection.execute(sa.text("SELECT public_base_url FROM veriq_ai_providers")))
            .scalars()
            .all()
        )
        assert set(values) == {urls[0], "[REDACTED]"}


@pytest.mark.parametrize("parent", ["0031_employee_oauth", "0032_provider_public_url"])
async def test_oauth_paging_merge_upgrades_each_published_parent(legacy_database, parent):
    """从共同祖先真实升级到任一已发布分支，再按正常 head 升级补齐另一分支，验证两套存储同时可用。"""
    async with _migration_connection(legacy_database, "0030_server_compile_slots") as (
        connection,
        change,
    ):
        await change(parent)
        version = sa.text("SELECT version_num FROM veriq_alembic_version")
        assert (await connection.execute(version)).scalars().all() == [parent]
        await change("0033_merge_oauth_paging")
        assert (await connection.execute(version)).scalars().all() == ["0033_merge_oauth_paging"]
        await connection.execute(sa.text("SELECT oauth_revoked_before FROM veriq_users LIMIT 1"))
        await connection.execute(sa.text("SELECT session_id FROM veriq_oauth_grants LIMIT 1"))
        await connection.execute(sa.text("SELECT revision FROM veriq_table_queries LIMIT 1"))
        await connection.execute(sa.text("SELECT public_base_url FROM veriq_ai_providers LIMIT 1"))


async def test_mcp_operations_upgrade_from_previous_head(historical_site):
    """从真实合并版本升级审批表，核对冻结输入、请求唯一键、回执及工作区可读性。"""
    workspace_id = None
    request_columns = ["workspace_id", "employee_id", "grant_key", "tool_name", "client_request_id"]

    def unique_keys(sync):
        return sa.inspect(sync).get_unique_constraints("veriq_mcp_operations")

    async def prepare(database):
        nonlocal workspace_id
        async with _migration_connection(database, "0033_merge_oauth_paging") as (
            connection,
            change,
        ):
            user_id = await seed_legacy_admin(connection)
            workspace_id = await seed_legacy_workspace(connection, user_id)
            await connection.commit()
            assert not await connection.run_sync(
                lambda sync: sa.inspect(sync).has_table("veriq_mcp_operations")
            )
            await change("0034_mcp_operations")
            assert any(
                key["name"] == "uq_mcp_operation_request" and key["column_names"] == request_columns
                for key in await connection.run_sync(unique_keys)
            )
            await change("head")
            assert any(
                key["name"].startswith("unq_mcp_operations_")
                and key["column_names"] == request_columns
                for key in await connection.run_sync(unique_keys)
            )
            assert not (
                await connection.execute(
                    sa.text(
                        "SELECT payload_hash, payload, receipt FROM veriq_mcp_operations LIMIT 1"
                    )
                )
            ).all()

    async with historical_site(prepare) as (web, _):
        assert workspace_id is not None
        assert (await test_auth.login(web)).status_code == 200
        assert (await web.get(f"/api/v1/workspaces/{workspace_id}")).status_code == 200

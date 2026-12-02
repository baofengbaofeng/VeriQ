"""在真实 MySQL 事务中检查可选关系、直接写保护、历史空值及零值。"""

from datetime import datetime
import json
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import event, exc, insert, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from veriq_server import migrate
from veriq_server.migrations import optional_schema_0038
from veriq_server.db import User
from veriq_server.repositories.plan_work import earlier_plan_work


async def _upgrade(conn, revision):
    config = Config()
    config.set_main_option("script_location", str(Path(migrate.__file__).parent / "migrations"))

    def run(sync):
        config.attributes["connection"] = sync
        command.upgrade(config, revision)

    await conn.run_sync(run)
    await conn.commit()


async def _seed(conn):
    rows = [
        "INSERT INTO veriq_users(business_id,email) VALUES ('optional-user','optional-u@example.invalid')",
        "INSERT INTO veriq_workspaces(business_id,`key`) VALUES ('optional-workspace','optional-w')",
        "INSERT INTO veriq_runtimes(business_id,owner_user_id,capabilities) "
        "VALUES ('optional-runtime','optional-user',JSON_OBJECT())",
        "INSERT INTO veriq_notification_events(business_id,workspace_id,kind,subject_id,payload) "
        "VALUES ('event1','optional-workspace','AGENT_REPLY','s1',JSON_OBJECT()),"
        "('event2','optional-workspace','AGENT_REPLY','s2',JSON_OBJECT())",
        "INSERT INTO veriq_notifications(business_id,event_id,user_id) "
        "VALUES ('n1','event1','optional-user'),('n2','event2','optional-user')",
    ]
    for sql in rows:
        await conn.execute(text(sql))
    await conn.commit()


async def _exercise(conn):
    observed = datetime(2025, 6, 12, 9, 20, 35, 123456)
    async with AsyncSession(bind=conn, expire_on_commit=False) as session:
        user = User(
            id="async-user",
            email="async@example.invalid",
            display_name="Async",
            password_hash="hash",
        )
        session.add(user)
        await session.flush()
        assert user.oauth_revoked_before is None
        await session.execute(
            update(User).where(User.id == user.id).values(oauth_revoked_before=observed)
        )
        assert user.oauth_revoked_before == observed
        await session.execute(
            update(User).where(User.id == user.id).values(oauth_revoked_before=None)
        )
        assert user.oauth_revoked_before is None
        await session.execute(
            insert(User),
            [
                {
                    "id": "bulk-user",
                    "email": "batch@example.invalid",
                    "oauth_revoked_before": observed,
                }
            ],
        )
        assert (
            await session.scalar(select(User.oauth_revoked_before).where(User.id == "bulk-user"))
            == observed
        )

    async def scalar(sql):
        return (await conn.execute(text(sql))).scalar_one()

    async def rejects(sql):
        with pytest.raises(exc.DBAPIError):
            await conn.execute(text(sql))

    assert await scalar("SELECT COUNT(*) FROM veriq_runtime_user_owners") == 1
    assert await scalar("SELECT COUNT(*) FROM veriq_notification_deliveries") == 0
    assert (
        await scalar("SELECT COUNT(*) FROM veriq_notifications WHERE has_sequence=0 AND sequence=0")
        == 2
    )
    # 缺少主体、双主体、不存在的真实用户和直接删除证明都必须由同一语句拒绝。
    await rejects("UPDATE veriq_runtimes SET owner_user_id='',has_owner_user_id=0")
    await rejects(
        "UPDATE veriq_runtimes SET owner_service_account_id='s',has_owner_service_account_id=1"
    )
    await rejects("UPDATE veriq_runtimes SET owner_user_id='missing'")
    await rejects("DELETE FROM veriq_runtime_user_owners")
    await rejects("UPDATE veriq_runtime_user_owners SET owner_user_id='missing'")
    await rejects("UPDATE veriq_runtime_user_owners SET owner_user_id=CONCAT(owner_user_id, ' ')")
    assert await scalar("SELECT owner_user_id FROM veriq_runtimes") == "optional-user"
    await rejects("UPDATE veriq_notifications SET has_read_at=1 WHERE business_id='n1'")
    await conn.execute(
        text("UPDATE veriq_notifications SET has_sequence=1, sequence=0 WHERE business_id='n1'")
    )
    await rejects(
        "UPDATE veriq_notifications SET has_sequence=1, sequence=0 WHERE business_id='n2'"
    )
    await conn.execute(
        text(
            "UPDATE veriq_notifications SET read_at=CURRENT_TIMESTAMP(6), has_read_at=1 WHERE business_id='n1'"
        )
    )
    assert await scalar("SELECT COUNT(*) FROM veriq_notification_reads") == 1
    await rejects("DELETE FROM veriq_notification_deliveries")
    await conn.execute(text("UPDATE veriq_notifications SET sequence=12 WHERE business_id='n1'"))
    assert await scalar("SELECT sequence FROM veriq_notification_reads") == 12
    await conn.execute(text("DELETE FROM veriq_notifications WHERE business_id='n1'"))
    assert await scalar("SELECT COUNT(*) FROM veriq_notification_reads") == 0
    assert await scalar("SELECT COUNT(*) FROM veriq_notification_deliveries") == 0

    await conn.execute(
        text(
            "INSERT INTO veriq_artifacts (workspace_id,sha256,content,has_content) "
            "VALUES ('optional-workspace','snap',X'',1),('optional-workspace','absent',X'',0)"
        )
    )
    assert (
        await scalar(
            "SELECT COUNT(*) FROM veriq_artifacts WHERE has_content=1 AND OCTET_LENGTH(content)=0"
        )
        == 1
    )
    await conn.execute(
        text(
            "INSERT INTO veriq_runs (business_id,workspace_id,initiator_user_id,snapshot_hash,idempotency_key) "
            "VALUES ('r1','optional-workspace','optional-user','snap','key1'),"
            "('r2','optional-workspace','optional-user','snap','key2')"
        )
    )
    await conn.execute(
        text("INSERT INTO veriq_workspaces (business_id,`key`) VALUES ('other-workspace','other')")
    )
    await conn.execute(
        text(
            "INSERT INTO veriq_execution_plans (business_id,workspace_id,initiator_user_id,selection) "
            "VALUES ('p1','optional-workspace','optional-user',JSON_OBJECT()),"
            "('p2','other-workspace','optional-user',JSON_OBJECT())"
        )
    )
    plan = (
        "UPDATE veriq_runs SET has_plan_id=1,has_plan_sequence=1,has_plan_revision=1,"
        "plan_sequence=0,plan_revision=1,plan_id="
    )
    await rejects(plan + "'p2' WHERE business_id='r1'")
    await conn.execute(text(plan + "'p1' WHERE business_id='r1'"))
    await rejects(plan + "'p1' WHERE business_id='r2'")
    assert await scalar("SELECT COUNT(*) FROM veriq_run_plans") == 1
    executed = []

    def record(_conn, _cursor, sql, *_rest):
        executed.append(sql)

    event.listen(conn.sync_connection, "before_cursor_execute", record)
    try:
        async with AsyncSession(bind=conn) as session:
            assert await earlier_plan_work(session, "p1", 1)
            assert not await earlier_plan_work(session, "p1", 0)
    finally:
        event.remove(conn.sync_connection, "before_cursor_execute", record)
    assert len(executed) == 4
    assert all("case when" not in sql.lower() for sql in executed)

    await conn.execute(
        text(
            "INSERT INTO veriq_jobs (business_id,workspace_id,kind,snapshot_hash,manifest_hash,"
            "required_capabilities,initiator_user_id) VALUES "
            "('j1','optional-workspace','VALIDATE','snap','snap',JSON_OBJECT(),'optional-user'),"
            "('j2','optional-workspace','VALIDATE','snap','snap',JSON_OBJECT(),'optional-user')"
        )
    )
    active_key = "UPDATE veriq_jobs SET validation_key='v',has_validation_key=1 WHERE business_id="
    await conn.execute(text(active_key + "'j1'"))
    await rejects(active_key + "'j2'")
    await conn.execute(
        text("UPDATE veriq_jobs SET validation_key='',has_validation_key=0 WHERE business_id='j1'")
    )
    await conn.execute(text(active_key + "'j2'"))
    assert await scalar("SELECT COUNT(*) FROM veriq_job_validation_keys") == 1
    await rejects("UPDATE veriq_jobs SET has_server_compile_expires_at=1 WHERE business_id='j1'")
    await conn.execute(
        text(
            "UPDATE veriq_jobs SET state='RUNNING',has_server_compile_expires_at=1,"
            "server_compile_expires_at=CURRENT_TIMESTAMP(6),has_server_compilation_id=1,"
            "server_compilation_id='compiler' WHERE business_id='j1'"
        )
    )
    await rejects("UPDATE veriq_jobs SET state='FINISHED' WHERE business_id='j1'")
    await conn.execute(
        text(
            "INSERT INTO veriq_case_executions (business_id,workspace_id,run_id,case_version_id,"
            "candidate_version_id,has_candidate_version_id,source_snapshot_hash,provenance) "
            "VALUES ('c1','optional-workspace','r1','candidate','candidate',1,'snap',JSON_OBJECT())"
        )
    )
    await rejects("UPDATE veriq_case_executions SET has_published_case_version_id=1")
    await rejects("UPDATE veriq_case_executions SET case_version_id='other'")
    await rejects(
        "UPDATE veriq_case_executions SET has_candidate_version_id=0,candidate_version_id='',"
        "has_published_case_version_id=1,published_case_version_id='unknown',case_version_id='unknown'"
    )


async def test_current_logical_references_preserve_optional_relationship_behavior(
    migration_database,
):
    conn = migration_database
    await _upgrade(conn, "0037_physical_schema")
    await _seed(conn)
    await _upgrade(conn, "head")
    await _exercise(conn)


async def test_migration_preserves_null_and_database_enforces_active_relations(
    migration_database, monkeypatch
):
    conn = migration_database
    await _upgrade(conn, "0037_physical_schema")
    await _seed(conn)
    await conn.execute(text("SET FOREIGN_KEY_CHECKS=0"))
    try:
        with pytest.raises(RuntimeError, match="FOREIGN_KEY_CHECKS=1"):
            await _upgrade(conn, "0038_optional_relations")
    finally:
        await conn.execute(text("SET FOREIGN_KEY_CHECKS=1"))
    manifest = json.loads(
        Path(optional_schema_0038.__file__).with_name("schema_0038.json").read_text()
    )
    owner = next(r for r in manifest["relations"] if r["name"] == "veriq_runtime_user_owners")
    await conn.execute(text(owner["ddl"]))
    target_fk = await conn.scalar(
        text(
            "SELECT constraint_name FROM information_schema.key_column_usage "
            "WHERE table_schema=DATABASE() AND table_name='veriq_runtime_user_owners' "
            "AND referenced_table_name='veriq_users'"
        )
    )
    await conn.execute(
        text(f"ALTER TABLE veriq_runtime_user_owners DROP FOREIGN KEY `{target_fk}`")
    )
    with pytest.raises(
        RuntimeError, match="unexpected physical schema for veriq_runtime_user_owners"
    ):
        await _upgrade(conn, "0038_optional_relations")
    assert not await conn.scalar(
        text(
            "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() "
            "AND table_name='veriq_runs' AND column_name='has_plan_id'"
        )
    )
    await conn.execute(text("DROP TABLE veriq_runtime_user_owners"))
    original_indexes = optional_schema_0038._indexes

    def stop_during_queue_indexes(sync, table, indexes):
        if table != "veriq_jobs":
            original_indexes(sync, table, indexes)
            return
        first = next(iter(indexes.items()))
        original_indexes(sync, table, dict([first]))
        raise RuntimeError("interrupted after first queue index")

    with monkeypatch.context() as interruption:
        interruption.setattr(optional_schema_0038, "_indexes", stop_during_queue_indexes)
        with pytest.raises(RuntimeError, match="interrupted after first queue index"):
            await _upgrade(conn, "0038_optional_relations")
    original = optional_schema_0038._guards

    def stop_after_runtime_source(sync, installed, relation):
        original(sync, installed, relation)
        if relation["name"] == "veriq_runtime_user_owners":
            raise RuntimeError("interrupted after owner backfill")

    with monkeypatch.context() as interruption:
        interruption.setattr(optional_schema_0038, "_guards", stop_after_runtime_source)
        with pytest.raises(RuntimeError, match="interrupted after owner backfill"):
            await _upgrade(conn, "0038_optional_relations")
    assert (
        await conn.scalar(text("SELECT version_num FROM veriq_alembic_version"))
        == "0037_physical_schema"
    )
    assert await conn.scalar(text("SELECT COUNT(*) FROM veriq_runtime_user_owners")) == 1
    await _upgrade(conn, "0038_optional_relations")
    await _exercise(conn)


async def test_partial_historical_plan_fails_before_removing_old_protections(migration_database):
    conn = migration_database
    await _upgrade(conn, "0037_physical_schema")
    await _seed(conn)
    await conn.execute(
        text(
            "INSERT INTO veriq_artifacts(workspace_id,sha256,content) VALUES ('optional-workspace','snap',X'')"
        )
    )
    await conn.execute(
        text(
            "INSERT INTO veriq_runs(business_id,workspace_id,initiator_user_id,plan_revision,snapshot_hash) "
            "VALUES ('partial-plan','optional-workspace','optional-user',0,'snap')"
        )
    )
    await conn.commit()
    with pytest.raises(RuntimeError, match="veriq_runs.*partial-plan"):
        await _upgrade(conn, "0038_optional_relations")
    count = await conn.scalar(
        text(
            "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() "
            "AND column_name='has_plan_id' AND table_name='veriq_runs'"
        )
    )
    assert count == 0

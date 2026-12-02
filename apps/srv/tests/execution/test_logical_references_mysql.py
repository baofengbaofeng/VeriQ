"""真实 0040 升级、锁语义与可选关系清理回归。"""

import asyncio
from uuid import uuid4

import pytest
from sqlalchemy import event, text
from sqlalchemy.exc import IntegrityError

from test_physical_schema_migration_mysql import _change_revision

_PREVIOUS = "0039_workspace_role_policy"
_CURRENT = "0040_logical_references"
_FOREIGN_KEYS = text(
    "SELECT COUNT(*) FROM information_schema.referential_constraints "
    "WHERE constraint_schema=DATABASE()"
)


async def _workspace(connection, key):
    identity = str(uuid4())
    await connection.execute(
        text("INSERT INTO veriq_workspaces (business_id, `key`) VALUES (:id, :key)"),
        {"id": identity, "key": key},
    )
    return identity


async def _user(connection, name):
    identity = str(uuid4())
    await connection.execute(
        text("INSERT INTO veriq_users (business_id, email) VALUES (:id, :email)"),
        {"id": identity, "email": f"{name}@example.invalid"},
    )
    return identity


async def _member(connection, workspace, user):
    await connection.execute(
        text(
            "INSERT INTO veriq_workspace_members (workspace_id, user_id, role, status) "
            "VALUES (:workspace, :user, 'OWNER', 'ACTIVE')"
        ),
        {"workspace": workspace, "user": user},
    )


async def test_0040_removes_foreign_keys_and_preserves_witness_and_restrictions(migration_database):
    connection = migration_database
    await _change_revision(connection, _PREVIOUS)
    assert await connection.scalar(_FOREIGN_KEYS) == 136
    person = await _user(connection, "owner")
    runtime = str(uuid4())
    await connection.execute(
        text(
            "INSERT INTO veriq_runtimes (business_id, owner_user_id, has_owner_user_id, capabilities) "
            "VALUES (:runtime, :person, 1, JSON_OBJECT())"
        ),
        {"runtime": runtime, "person": person},
    )
    await connection.commit()
    # 模拟 DDL 已提交一张表而 Alembic 尚未记录版本。
    await connection.execute(
        text("ALTER TABLE veriq_runtime_bindings DROP FOREIGN KEY veriq_runtime_bindings_ibfk_1")
    )
    await _change_revision(connection, _CURRENT)
    assert await connection.scalar(_FOREIGN_KEYS) == 0
    assert (
        await connection.scalar(text("SELECT owner_user_id FROM veriq_runtime_user_owners"))
        == person
    )

    workspace = await _workspace(connection, "valid")
    await connection.execute(text("SET @veriq_restore_references=1"))
    try:
        with pytest.raises(IntegrityError, match="foreign key constraint fails"):
            await _member(connection, workspace, str(uuid4()))
    finally:
        await connection.execute(text("SET @veriq_restore_references=0"))
    other_workspace = await _workspace(connection, "other")
    resource = str(uuid4())
    await connection.execute(
        text(
            "INSERT INTO veriq_resources (business_id, workspace_id, kind) "
            "VALUES (:resource, :workspace, 'ELEMENT_CATALOG')"
        ),
        {"resource": resource, "workspace": workspace},
    )
    with pytest.raises(IntegrityError, match="foreign key constraint fails"):
        await connection.execute(
            text(
                "INSERT INTO veriq_resource_drafts (resource_id, workspace_id, last_editor_user_id, document_json) "
                "VALUES (:resource, :workspace, :person, JSON_OBJECT())"
            ),
            {"resource": resource, "workspace": other_workspace, "person": person},
        )
    with pytest.raises(IntegrityError, match="foreign key constraint fails"):
        await connection.execute(
            text("UPDATE veriq_users SET business_id=:replacement WHERE business_id=:person"),
            {"person": person, "replacement": str(uuid4())},
        )
    with pytest.raises(IntegrityError, match="foreign key constraint fails"):
        await connection.execute(
            text("DELETE FROM veriq_users WHERE business_id=:person"), {"person": person}
        )
    await connection.execute(
        text("DELETE FROM veriq_runtimes WHERE business_id=:runtime"), {"runtime": runtime}
    )
    assert await connection.scalar(text("SELECT COUNT(*) FROM veriq_runtime_user_owners")) == 0
    await connection.execute(
        text("DELETE FROM veriq_users WHERE business_id=:person"), {"person": person}
    )
    await connection.commit()


async def test_0040_rejects_missing_witness_before_dropping_any_physical_key(migration_database):
    from veriq_server.migrations.optional_schema_0038 import expected_optional_triggers

    connection = migration_database
    await _change_revision(connection, _PREVIOUS)
    person = await _user(connection, "owner")
    trigger = expected_optional_triggers()["trg_runtimes_relations_ai"]
    await connection.exec_driver_sql(f"DROP TRIGGER {trigger.name}")
    await connection.execute(
        text(
            "INSERT INTO veriq_runtimes (business_id, owner_user_id, has_owner_user_id, capabilities) "
            "VALUES (:runtime, :person, 1, JSON_OBJECT())"
        ),
        {"runtime": str(uuid4()), "person": person},
    )
    await connection.exec_driver_sql(
        f"CREATE TRIGGER {trigger.name} {trigger.timing_event} ON {trigger.table} "
        f"FOR EACH ROW {trigger.statement}"
    )
    with pytest.raises(RuntimeError, match="0040 witness does not match source"):
        await _change_revision(connection, _CURRENT)
    assert await connection.scalar(_FOREIGN_KEYS) == 136
    assert (
        await connection.scalar(text("SELECT version_num FROM veriq_alembic_version")) == _PREVIOUS
    )


@pytest.mark.parametrize("child_first", [True, False])
@pytest.mark.parametrize("revision", [_CURRENT, "0041_relational_standard"])
async def test_concurrent_child_insert_and_parent_delete_are_serialized(
    legacy_database, child_first, revision
):
    database = legacy_database
    async with database.engine.connect() as first, database.engine.connect() as second:
        await _change_revision(first, revision)
        workspace = await _workspace(first, "serial")
        person = await _user(first, "member")
        await first.commit()

        async def delete(connection):
            await connection.execute(
                text("DELETE FROM veriq_workspaces WHERE business_id=:workspace"),
                {"workspace": workspace},
            )

        if child_first:
            await _member(first, workspace, person)
            contender = delete(second)
        else:
            await delete(first)
            contender = _member(second, workspace, person)

        sent = asyncio.Event()

        def observe(_connection, _cursor, statement, _parameters, _context, _executemany):
            if statement.startswith(
                ("DELETE FROM veriq_workspaces", "INSERT INTO veriq_workspace_members")
            ):
                sent.set()

        event.listen(second.sync_connection, "before_cursor_execute", observe)
        pending = asyncio.create_task(contender)
        try:
            await asyncio.wait_for(sent.wait(), timeout=5)
            completed, _ = await asyncio.wait({pending}, timeout=0.05)
            assert not completed
            await first.commit()
            with pytest.raises(IntegrityError, match="foreign key constraint fails"):
                await asyncio.wait_for(pending, timeout=5)
        finally:
            event.remove(second.sync_connection, "before_cursor_execute", observe)
            if not pending.done():
                await first.rollback()
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)
        await second.rollback()
        assert await first.scalar(text("SELECT COUNT(*) FROM veriq_workspace_members")) == int(
            child_first
        )
        assert await first.scalar(text("SELECT COUNT(*) FROM veriq_workspaces")) == int(child_first)

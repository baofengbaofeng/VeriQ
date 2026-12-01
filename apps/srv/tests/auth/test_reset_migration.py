"""实际升降级保留旧重置链接，活跃冷却阻止整条回滚，而已消费或过窗历史不永久阻止恢复。"""

from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import inspect, select, text

from migration_history import change_revision, legacy_insert, seed_legacy_admin
from veriq_server.db import UserToken
from veriq_server.service import digest


@pytest.mark.parametrize("history", ["consumed", "cooled"])
async def test_reset_migration_refuses_active_cooldown_but_allows_old_history(
    legacy_database, history
):
    """MySQL 隐式 DDL 前拒绝活跃冷却；历史记录安全时允许降级并升级，原令牌摘要及有效期不改变。"""
    db = legacy_database
    before = "0030_server_compile_slots"
    target = "0028_resource_creation_identity"
    table = "veriq_user_tokens"
    async with db.engine.connect() as connection:
        await change_revision(connection, before)
        user_id = await seed_legacy_admin(connection)
        issued_at = await connection.scalar(text("SELECT UTC_TIMESTAMP(6)"))
        original = digest("legacy-reset-token"), issued_at + timedelta(minutes=30)
        await legacy_insert(
            connection,
            table,
            id=str(uuid4()),
            user_id=user_id,
            token_hash=original[0],
            expires_at=original[1],
            issued_at=issued_at,
            consumed=False,
        )
        await connection.commit()
        with pytest.raises(RuntimeError, match="cooldown"):
            await change_revision(connection, target, downgrade=True)
        assert (
            await connection.scalar(text("SELECT version_num FROM veriq_alembic_version")) == before
        )
        assert await connection.run_sync(
            lambda s: "issued_at" in {c["name"] for c in inspect(s).get_columns(table)}
        )
        await connection.rollback()
        await connection.execute(
            text(
                "UPDATE veriq_user_tokens SET consumed=1"
                if history == "consumed"
                else "UPDATE veriq_user_tokens SET issued_at=UTC_TIMESTAMP(6) - INTERVAL 61 SECOND"
            )
        )
        await connection.commit()
        try:
            await change_revision(connection, target, downgrade=True)
            assert await connection.run_sync(
                lambda s: "issued_at" not in {c["name"] for c in inspect(s).get_columns(table)}
            )
        finally:
            await connection.rollback()
            await change_revision(connection, "head")
    async with db.sessions() as session:
        restored = (await session.execute(select(UserToken))).scalar_one()
        assert (restored.token_hash, restored.expires_at) == original
        assert restored.consumed == (history == "consumed")
        assert restored.issued_at is None

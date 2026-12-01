"""从实际旧物理表装载历史测试数据，再交给当前应用读取迁移结果。"""

from datetime import timedelta
from pathlib import Path
from uuid import uuid4

from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
import sqlalchemy as sa

from veriq_server import migrate
from veriq_server.service import digest, hash_password, now


def _config():
    config = Config()
    config.set_main_option("script_location", str(Path(migrate.__file__).parent / "migrations"))
    return config


def current_head():
    """直接从发行迁移清单读取应恢复到的修订。"""
    return ScriptDirectory.from_config(_config()).get_current_head()


async def change_revision(connection, revision, *, downgrade=False):
    """在已经通过测试库隔离检查的物理连接上执行 Alembic。"""
    config = _config()

    def change(sync):
        config.attributes["connection"] = sync
        operation = command.downgrade if downgrade else command.upgrade
        operation(config, revision)

    await connection.run_sync(change)
    await connection.commit()


async def legacy_insert(connection, table_name, /, **values):
    """反射旧列后插入数据，直接验证历史外键和字段类型。"""

    def insert(sync):
        table = sa.Table(table_name, sa.MetaData(), autoload_with=sync, resolve_fks=False)
        sync.execute(table.insert().values(**values))

    await connection.run_sync(insert)


async def seed_legacy_admin(connection):
    """按 0001 列写入已安装的管理员，保留现行登录接口使用的测试账号。"""
    user_id = str(uuid4())
    await legacy_insert(
        connection,
        "veriq_users",
        id=user_id,
        email="admin@example.com",
        display_name="Administrator",
        password_hash=await hash_password("Long password 123!"),
        disabled=False,
        system_admin=True,
    )
    await connection.execute(
        sa.text("UPDATE veriq_installation SET initialized=1, setup_secret_hash=NULL WHERE id=1")
    )
    return user_id


async def seed_legacy_workspace(connection, user_id):
    """按 0002 列写入归属明确的工作区与有效所有者成员。"""
    workspace_id = str(uuid4())
    await legacy_insert(
        connection,
        "veriq_workspaces",
        id=workspace_id,
        key="alpha",
        name="Alpha",
        archived=False,
        created_at=now(),
    )
    await legacy_insert(
        connection,
        "veriq_workspace_members",
        workspace_id=workspace_id,
        user_id=user_id,
        role="OWNER",
        status="ACTIVE",
    )
    return workspace_id


async def seed_legacy_session(connection, user_id, *, created_at):
    """用原始摘要和固定有效期签发旧会话，返回浏览器凭证及预期展示字段。"""
    session_id, token = str(uuid4()), str(uuid4())
    expires_at = created_at + timedelta(hours=1)
    await legacy_insert(
        connection,
        "veriq_user_sessions",
        id=session_id,
        user_id=user_id,
        token_hash=digest(token),
        created_at=created_at,
        expires_at=expires_at,
    )
    return session_id, token, expires_at

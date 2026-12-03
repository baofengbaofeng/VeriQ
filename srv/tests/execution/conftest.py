# 执行测试复用认证站点夹具，任务领取和租约用例共享受表清理检查保护的专用 MySQL 库及 HTTP 初始化。
import sys
import shutil
import pytest
from pathlib import Path

from database_safety import reset_isolated_tables
from srv.config.settings import Settings
from srv.persistence.db import Database
from srv.persistence.migrate import migrate

sys.path.insert(0, str(Path(__file__).parents[1] / "auth"))
import runpy

_auth_fixtures = runpy.run_path(str(Path(__file__).parents[1] / "auth" / "conftest.py"))
site = _auth_fixtures["site"]
sys.path.insert(0, str(Path(__file__).parents[1] / "resources"))


@pytest.fixture
async def migration_settings(site_environment):
    """为每个物理结构用例准备已确认的专用空库，结束时仅清理与当前发行结构登记相符的表。"""
    settings = Settings(
        database_url=site_environment["mysql_dsn"],
        public_url="http://127.0.0.1:18889",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
    )
    database = Database(settings)
    await reset_isolated_tables(database)
    try:
        yield settings
    finally:
        await reset_isolated_tables(database)
        await database.close()


@pytest.fixture
async def migrated_settings(migration_settings):
    """使用与生产部署相同的 Django 迁移初始化测试库，将完整配置交给测试的独立数据库会话。"""
    await migrate(migration_settings)
    return migration_settings


@pytest.fixture(autouse=True)
def clean_task_archives(tmp_path):
    yield
    shutil.rmtree(tmp_path)

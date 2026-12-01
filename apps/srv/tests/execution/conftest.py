# 执行测试复用认证站点夹具，任务领取和租约用例共享受表清理检查保护的专用 MySQL 库及 HTTP 初始化。
import sys
import shutil
import pytest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1] / "auth"))
import runpy

_auth_fixtures = runpy.run_path(str(Path(__file__).parents[1] / "auth" / "conftest.py"))
site = _auth_fixtures["site"]
historical_site = _auth_fixtures["historical_site"]
legacy_database = _auth_fixtures["legacy_database"]
sys.path.insert(0, str(Path(__file__).parents[1] / "resources"))


@pytest.fixture
async def migration_database(legacy_database):
    """在受同一数据库安全检查保护的空库中独立执行历史迁移。"""
    async with legacy_database.engine.connect() as connection:
        yield connection


@pytest.fixture(autouse=True)
def clean_task_archives(tmp_path):
    yield
    shutil.rmtree(tmp_path)

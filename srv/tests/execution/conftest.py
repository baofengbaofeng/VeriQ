# Execution tests reuse the authentication site fixture; claim and lease cases share the dedicated MySQL
# database protected by table-cleanup checks, along with HTTP initialization.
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
    """Prepare a confirmed empty dedicated database for each physical-structure case.

    At the end, clean only the tables matching the current release-structure registration.
    """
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
    """Initialize the test database with the same Django migration used by production deployment.

    Handing the complete configuration to the test's independent database session.
    """
    await migrate(migration_settings)
    return migration_settings


@pytest.fixture(autouse=True)
def clean_task_archives(tmp_path):
    yield
    shutil.rmtree(tmp_path)

"""Prepare a historical publish receipt for the browser copy case.

Reuse the publish test's existing job-completion fixture only in the dedicated test database.
"""

import asyncio
import json
import os
import sys
from pathlib import Path
from uuid import UUID

from srv.persistence.db import Database
from srv.config.settings import Settings


async def main(job_id: str) -> None:
    """The browser has already submitted source validation through the formal endpoint.

    The test only completes the historical receipt, and publishing and later copying both go through
    real server authorization.
    """
    tests = Path(__file__).resolve().parents[1]
    sys.path[:0] = [str(tests), str(tests / "auth")]
    from database_safety import assert_isolated_database
    from test_publish import completed

    config = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    dsn = config["mysql_dsn"]
    assert_isolated_database(dsn)
    db = Database(
        Settings(
            database_url=dsn,
            public_url=f"http://127.0.0.1:{os.environ.get('VERIQ_TEST_WEB_PORT', '5173')}",
            master_key="a" * 64,
            signing_key="b" * 64,
            environment="development",
        )
    )
    try:
        await completed(db, str(UUID(job_id)))
    finally:
        await db.close()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))

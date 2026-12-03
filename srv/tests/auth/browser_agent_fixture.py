"""Prepare published test resources for the running browser service.

Reusing only the MySQL test's compilation-receipt fixture and real publish endpoints.

This script mounts no HTTP routes. The target database and control source are fixed to the existing disposable test
environment. Only published resources and queued devices serve as preconditions; plan creation, Agent actions, and run
status are left for the browser to observe through production endpoints.
"""

import asyncio
import json
import os
import sys
from pathlib import Path
from uuid import UUID

import httpx

from srv.persistence.db import Database
from srv.config.settings import Settings


async def seed(workspace_id: str):
    """Log in to the test workspace separately and generate the assets needed for preparation.

    Output is strictly limited to identifiers the test case can reference publicly, excluding tokens.
    """
    # Reuse the preparation functions imported by test directory in pytest; the entry point itself starts no
    # second set of database migrations or another server.
    tests = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(tests))
    for name in ("execution", "resources"):
        sys.path.insert(0, str(tests / name))
    from database_safety import assert_isolated_database
    from execution_fixture import plan_assets

    origin = f"http://127.0.0.1:{os.environ.get('VERIQ_TEST_WEB_PORT', '5173')}"
    env = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    assert_isolated_database(env["mysql_dsn"])
    db = Database(
        Settings(
            database_url=env["mysql_dsn"],
            public_url=origin,
            master_key="a" * 64,
            signing_key="b" * 64,
            environment="development",
        )
    )
    try:
        async with httpx.AsyncClient(base_url=origin, headers={"Origin": origin}) as client:
            bootstrap = await client.get("/api/v1/setup")
            assert bootstrap.status_code == 200, bootstrap.text
            client.headers["X-CSRF-Token"] = bootstrap.json()["data"]["csrfToken"]
            authenticated = await client.post(
                "/api/v1/auth/login",
                json={
                    "email": "browser-admin@example.com",
                    "password": "Browser password 123!",
                },
            )
            assert authenticated.status_code == 200, authenticated.text
            client.headers["X-CSRF-Token"] = authenticated.json()["data"]["csrfToken"]
            runtime, environment, suite = await plan_assets(client, db, workspace_id)
            print(
                json.dumps(
                    {
                        "runtimeId": runtime["runnerId"],
                        "environmentVersionId": environment,
                        "suiteVersionId": suite,
                    }
                )
            )
    finally:
        await db.close()


if __name__ == "__main__":
    asyncio.run(seed(str(UUID(sys.argv[1]))))

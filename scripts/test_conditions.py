"""Read private release test configuration without echoing it and verify isolated MySQL and Playwright availability.

Missing conditions fail directly instead of turning insufficient prerequisites into a skipped pass. The database
executes only read-only version and current-database queries. The browser launches independently and closes afterward,
without running concurrently with the formal SDK gate. Verification does not read real model Provider credentials.
"""

import json
import os
import subprocess
from pathlib import Path

from django.db import connections
from pydantic import SecretStr

from srv.config.settings import Settings
from srv.persistence.django_orm import orm_alias
from srv.tests.database_safety import assert_isolated_database


def database() -> None:
    """Require private configuration to point to the dedicated veriq_test database and establish a real connection.

    The server version must be MySQL 8.4. Failures expose only fixed English diagnostics, preventing driver exceptions
    from putting connection strings or passwords into build logs. This step does not migrate or truncate tables, so it
    cannot change existing test evidence. Tests that later modify the database hold the shared flock separately.
    """
    source = Path(os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json"))
    config = json.loads(source.read_bytes())
    dsn = config["mysql_dsn"]
    assert_isolated_database(dsn)
    alias = orm_alias(
        Settings(
            database_url=SecretStr(dsn),
            public_url="https://veriq.example.invalid",
            master_key=SecretStr("0" * 64),
            signing_key=SecretStr("1" * 64),
        )
    )
    connection = connections[alias]
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT VERSION(), DATABASE()")
            version, schema = cursor.fetchone()
            if not str(version).startswith("8.4.") or schema != "veriq_test":
                raise ValueError("MySQL 8.4 and the dedicated veriq_test database are required")
    finally:
        connection.close()


def browser() -> None:
    """Verify the launched Chromium version against the real Playwright metadata pinned by the SDK tests.

    The browser process closes immediately after the check.
    """
    script = """
import { chromium } from "@playwright/test";
import { pinnedChromiumVersion } from "./tests/browser-metadata.ts";

const expectedVersion = pinnedChromiumVersion();
const executablePath = process.env.VERIQ_TEST_CHROMIUM || undefined;
const browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });
try {
    if (browser.version() !== expectedVersion) throw new Error("Pinned test browser version mismatch");
} finally {
    await browser.close();
}
"""
    subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd="packages/runner-sdk",
        check=True,
    )


if __name__ == "__main__":
    try:
        database()
    except Exception:
        raise SystemExit("Release test database is unavailable or unsafe") from None
    browser()
    print("Release test conditions verified")

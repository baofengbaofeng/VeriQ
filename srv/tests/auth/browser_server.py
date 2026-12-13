"""Start an independent loopback service for browser acceptance, complete migrations in the dedicated database.

Load generated signing keys and data-connection fixtures.
"""

import asyncio
import json
import os
import signal
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from http_dataset_fixture import install

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
# Resolve the isolation checks from the test harness before loading the server.
from database_safety import assert_isolated_database, reset_isolated_tables  # noqa: E402

from srv.config.asgi import control_server, make_asgi_app
from srv.bundles.issuer import Issuer
from srv.persistence.db import Database
from srv.persistence.migrate import migrate
from srv.config.installation import provision_setup_secret
from srv.config.settings import Settings
from srv.persistence.mysql_url import parse_mysql_url


async def main():
    with TemporaryDirectory(prefix="veriq-browser-") as directory:
        await serve(Path(directory))


async def serve(directory: Path):
    """Before cleanup, verify the dedicated database name and table list, install the configuration the browser needs.

    Finally close service connections and background tasks.
    """
    env = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    model_port = int(os.environ.get("VERIQ_TEST_MODEL_PORT", "18890"))
    assert_isolated_database(env["mysql_dsn"])
    database_address = parse_mysql_url(env["mysql_dsn"])
    if not database_address.query.get("unix_socket") and database_address.port == 3306:
        raise RuntimeError(
            "Browser E2E requires a dedicated MySQL socket or a non-default TCP port"
        )
    issuer_path = directory / "issuer" / "issuer.json"
    Issuer.initialize(issuer_path)
    settings = Settings(
        database_url=env["mysql_dsn"],
        public_url=f"http://127.0.0.1:{os.environ.get('VERIQ_TEST_WEB_PORT', '5173')}",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        artifact_directory=str(directory / "artifacts"),
        audit_spool_directory=str(directory / "audit-spool"),
        ai_allowed_base_urls=[
            f"http://127.0.0.1:{model_port}/v1",
            "https://api.openai.com/v1",
            "https://api.anthropic.com/v1",
        ],
        bundle_issuer_path=str(issuer_path),
        approved_engine_inventory_path=os.environ.get("VERIQ_TEST_ENGINE_INVENTORY"),
    )
    db = Database(settings)
    try:
        await reset_isolated_tables(db)
        await migrate(settings)
        await provision_setup_secret(db.settings, "browser-operator-secret")
        application = make_asgi_app(settings, db)
        try:
            install(settings)
            server = control_server(
                application, "127.0.0.1", int(os.environ.get("VERIQ_TEST_API_PORT", "8888"))
            )
            loop = asyncio.get_running_loop()
            for termination in (signal.SIGINT, signal.SIGTERM):
                loop.add_signal_handler(termination, setattr, server, "should_exit", True)
            await server.serve()
            if not server.started:
                raise RuntimeError("Browser test control service did not start")
        finally:
            await application.close()
    finally:
        await db.close()


asyncio.run(main())

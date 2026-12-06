"""The desktop acceptance service holds the repo-wide dedicated test-database lock.

It uses an isolated issuer to explicitly promote real producer candidates and lets tests stop the control
plane while keeping the business site online; it inserts no forged receipts, resource versions, or offline
reports to replace actual Agent execution.
"""

import asyncio
import json
import os
import re
import signal
import sys
from pathlib import Path

from desktop_http import LoopbackServer, Request, Response
from desktop_oauth import DesktopOAuth

from srv.bundles.issuer import Issuer
from srv.config.asgi import control_server, make_asgi_app
from srv.config.installation import provision_setup_secret
from srv.config.settings import Settings
from srv.execution.promote_engine import promote_engine
from srv.execution.services.engines import ApprovedEngines
from srv.execution.services.server_compilation import serve_compiler
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias
from srv.persistence.migrate import migrate
from srv.tests.database_safety import assert_isolated_database, reset_isolated_tables


class BusinessFixture:
    """The business fixture provides local pages reachable by a real browser.

    It also provides an identity endpoint protected by a fixed synthetic credential; tests may explicitly pause
    page responses to observe an active Run. This control changes no platform state and writes no case results or
    stop receipts directly.
    """

    def __init__(self):
        self.release = asyncio.Event()
        self.release.set()
        self.waiting = 0

    def hold(self, request: Request) -> Response:
        """Apply the requested hold or release only to this fixture's page waiters."""
        if request.path == "/__hold":
            self.release.clear()
        elif request.path == "/__release":
            self.release.set()
        else:
            return Response({"held": not self.release.is_set()}, status=404)
        return Response({"held": not self.release.is_set()})

    @staticmethod
    def identity(request: Request) -> Response:
        """Expose the employee identity only after checking the fixture bearer token."""
        if request.header("Authorization") != "Bearer synthetic-desktop-secret":
            return Response({"error": "unauthorized"}, status=401)
        return Response({"id": "reader"})

    async def respond(self, request: Request) -> Response:
        """Pause and release control only the business page's wait event.

        Observers can still request the recording page, identity endpoint, and the number of browsers actually
        reaching the barrier.
        """
        if request.method == "POST":
            return self.hold(request)
        if request.method != "GET":
            return Response(status=405)
        if request.path == "/__state":
            return Response({"waiting": self.waiting})
        if request.path == "/recording":
            return Response(
                '<body style="margin:0"><button veriq-id="apply" style="width:180px;height:70px" '
                'onclick="globalThis.recordingActivations=(globalThis.recordingActivations||0)+1">Apply</button>'
                '<input value="private-form-marker" style="display:block"></body>'
            )
        if request.path == "/me":
            return self.identity(request)
        self.waiting += 1
        try:
            await self.release.wait()
        finally:
            self.waiting -= 1
        return Response('<html><h1 veriq-id="ready">Desktop business ready</h1></html>')


def _engine_candidate():
    """Validate the selected production engine and return its identity."""
    # Candidate overrides must supply directory, version, and canonical digest together from the launcher; any omission
    # fails before database creation. Official promotion still validates the full file inventory; the digest
    # comparison below additionally binds this round's production stage, so new bytes cannot impersonate the old
    # candidate identity.
    candidate = [
        os.environ.get(name)
        for name in (
            "VERIQ_TEST_ENGINE_DIRECTORY",
            "VERIQ_TEST_ENGINE_VERSION",
            "VERIQ_TEST_ENGINE_HASH",
        )
    ]
    if any(value is not None for value in candidate):
        if not all(candidate):
            raise ValueError("INCOMPLETE_TEST_ENGINE")
        directory, version, expected_hash = candidate
        if (
            not Path(directory).is_absolute()
            or not re.fullmatch(r"\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?", version)
            or not re.fullmatch(r"[a-f0-9]{64}", expected_hash)
        ):
            raise ValueError("INVALID_TEST_ENGINE")
    else:
        directory, version, expected_hash = (
            "work/t18-engine-verified",
            "1.0.0",
            "4ac7053892d4dbeb957fbda59d9b70dd13a1b5b4ea3ea7acce310b9bfc431bcd",
        )
    return directory, version, expected_hash


async def _promote(settings, directory, version, expected_hash):
    """Promote the pinned producer only after verifying its on-disk inventory."""
    with (Path(directory) / "inventory.json").open("rb") as stream:
        selected_raw = stream.read(2 * 1024 * 1024 + 1)
    _, selected_hash = ApprovedEngines(settings, selected_raw).require(version)
    assert selected_hash == expected_hash, "TEST_ENGINE_HASH_MISMATCH"
    identity = await promote_engine(settings, Path(directory))
    assert identity == expected_hash, "TEST_ENGINE_HASH_MISMATCH"
    print("Production candidate promoted", identity, flush=True)


async def _platform_settings():
    """Load the isolated database and complete producer identity before starting any listeners."""
    env = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    assert_isolated_database(env["mysql_dsn"])
    evidence = Path(sys.argv[1])
    evidence.mkdir(mode=0o700, parents=True, exist_ok=True)

    issuer_path = evidence / "issuer.json"
    issuer = Issuer(issuer_path) if issuer_path.exists() else Issuer.initialize(issuer_path)
    (evidence / "issuer-public.json").write_text(json.dumps(issuer.public()))
    inventory = evidence / "approved-inventory.json"
    resume = "--resume" in sys.argv
    if not resume:
        inventory.write_text(json.dumps({"schemaVersion": "1.0", "engines": []}))
    directory, version, expected_hash = _engine_candidate()
    compiler_tools = [
        os.environ.get(name)
        for name in (
            "VERIQ_TEST_COMPILER_NODE",
            "VERIQ_TEST_COMPILER_NPM",
            "VERIQ_TEST_COMPILER_TSX",
        )
    ]
    if any(compiler_tools) and not all(compiler_tools):
        raise ValueError("INCOMPLETE_TEST_COMPILER")
    api_port = int(os.environ.get("VERIQ_TEST_API_PORT", "8888"))
    if not 1 <= api_port <= 65535:
        raise ValueError("INVALID_TEST_API_PORT")
    oauth = DesktopOAuth(probe_key=os.environ.get("VERIQ_TEST_OAUTH_PROBE_KEY"))
    settings = Settings(
        employee_oauth=oauth.settings,
        database_url=env["mysql_dsn"],
        public_url=f"http://127.0.0.1:{api_port}",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        ai_allowed_base_urls=[
            "http://127.0.0.1:18890/v1",
            "https://api.openai.com/v1",
            "https://api.anthropic.com/v1",
        ],
        bundle_issuer_path=str(issuer_path),
        approved_engine_inventory_path=str(inventory),
        validation_engine_version=version,
        server_compiler_release_dir=directory if all(compiler_tools) else None,
        server_compiler_node_path=compiler_tools[0],
        server_compiler_npm_cli_path=compiler_tools[1],
        server_compiler_tsx_path=compiler_tools[2],
    )
    await _promote(settings, directory, version, expected_hash)
    return settings, oauth, api_port, resume


def _control_lifecycle(app, api_port):
    """Serialize startup and shutdown of the same platform app across offline and online transitions."""
    control_lock = asyncio.Lock()
    control = None

    async def start_control():
        nonlocal control
        async with control_lock:
            if control is not None:
                return
            listener = control_server(app, "127.0.0.1", api_port)
            task = asyncio.create_task(listener.serve())
            try:
                async with asyncio.timeout(10):
                    while not listener.started:
                        if task.done():
                            await task
                            raise RuntimeError("Desktop acceptance control service did not start")
                        await asyncio.sleep(0.01)
            except BaseException:
                listener.should_exit = True
                await asyncio.gather(task, return_exceptions=True)
                raise
            control = listener, task

    async def stop_control():
        nonlocal control
        async with control_lock:
            if control is not None:
                listener, task = control
                control = None
                listener.should_exit = True
                await task

    return start_control, stop_control


async def main():
    """Set up the dedicated test platform and independent business site.

    The first run rebuilds only the allowlisted veriq_test tables; resume mode keeps the original installation,
    issuer, and receipts, the outer driver holds the repo-wide database lock, and real candidates are still
    checked through the official promotion function.
    """
    settings, oauth, api_port, resume = await _platform_settings()
    db = Database(settings)
    if not resume:
        await reset_isolated_tables(db)
        await migrate(settings)
        await provision_setup_secret(settings, "browser-operator-secret")
    app = make_asgi_app(settings, db)
    start_control, stop_control = _control_lifecycle(app, api_port)
    fixture = BusinessFixture()
    business = LoopbackServer(fixture.respond, 18891)
    ended = asyncio.Event()
    compiler = None
    loop = asyncio.get_running_loop()

    async def offline():
        """The offline stage stops only the control-platform listener and closes its established connections.

        The independent business site stays reachable, so offline execution requires a real signed cache and
        business access; an environment error must not become a business result just because all network access is
        closed.
        """
        await stop_control()
        print("Control platform stopped", flush=True)

    async def online():
        """The recovery stage listens again on the same control Origin.

        It reuses the original app and database connection, preserving device identity, import receipts, and
        installation encryption material; it does not reinitialize the database, so echo idempotency verification
        still targets the same original execution.
        """
        await start_control()
        print("Control platform restored", flush=True)

    loop.add_signal_handler(signal.SIGUSR1, lambda: asyncio.create_task(offline()))
    loop.add_signal_handler(signal.SIGUSR2, lambda: asyncio.create_task(online()))
    loop.add_signal_handler(signal.SIGTERM, ended.set)
    try:
        await oauth.start(orm_alias(settings), settings.public_url)
        await start_control()
        await business.start()
        if settings.server_compiler_release_dir is not None:
            compiler = asyncio.create_task(serve_compiler(db, settings, ended, once=False))
        print("Desktop acceptance services ready", flush=True)
        await ended.wait()
    finally:
        fixture.release.set()
        await stop_control()
        await business.close()
        if compiler:
            await compiler
        await oauth.close()
        await app.close()
        await db.close()


if __name__ == "__main__":
    asyncio.run(main())

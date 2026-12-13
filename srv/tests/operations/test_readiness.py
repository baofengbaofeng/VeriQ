"""Verify the five readiness dependencies through the real production application and dedicated MySQL: file faults.

Migration drift must degrade, while process liveness keeps succeeding.

The database follows the authentication suite's dedicated-database allowlist and migration flow; the caller must hold
the shared flock and cannot run concurrently with other database tests. Each application uses a small independent
installed-package inventory, a temporary FILE root, and a random HTTP port, and accesses no real object storage or model
service. Normal faults are injected after application startup and before the first readiness request, and each round
probes independently from an empty cache. The cache case first obtains a healthy result, then removes the FILE root and
controls the monitor clock to verify both aliases refresh at the same boundary. Responses allow only stable contract
fields; tests also check that the database address, password, keys, and local paths in configuration never appear in the
HTTP body. Scheduling cases control the probe entry point in the real application and measure the wait budget; backup
restore, key rotation, and formal release still require separate acceptance.

database and mysqlVersion represent connection availability and version match respectively, and schema additionally
requires both the migration head and the installation singleton. Three independent fields are kept here, so a
migration-row error cannot be misreported as a database connection fault. static checks the installation identity and
bytes bound at startup; a file still existing does not mean the inventory remains valid. storage checks actual
read/write capability in the FILE directory, and the presence of a configuration string cannot substitute for a
successful probe. A parameterized fault breaks only one dependency per round, and the complete boolean map can reveal
misattribution or another probe being short-circuited early. The new module does not call the fixture's login helper, so
anonymous probes do not accidentally depend on an existing authenticated session. Legacy authentication regression
separately verifies Secure Cookie and the real database structure after installation. "Healthy" applies only to a
production application with a valid inventory; paths where development mode skips the static inventory are not in these
cases.
"""

import asyncio
from collections import abc
import contextlib
import dataclasses
import hashlib
import json
import logging
import os
import pathlib
import threading
import time
from unittest import mock
from urllib.parse import quote
from uuid import uuid4

import httpx
import pydantic
import pytest
from django.db import DatabaseError, connections
from django.db.backends.base.base import BaseDatabaseWrapper

from srv.persistence import db
from srv.persistence import schema_integrity
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.operations import readiness
from srv.config import settings
from srv.core import validation
from srv.config import published_site as static

from srv.tests.operations import readiness_support
from employee_fixture import login, setup, workspace
from srv.reports.artifact_orm import bind_native_volume
from srv.reports.models import ArtifactDeletionRow

# Bind the two shared fixtures explicitly so pytest discovers the same guard and launcher here and resolves
# their dependencies normally.
create_readiness_server = readiness_support.create_readiness_server
site = readiness_support.site_fixture


@pytest.fixture(name="readiness_site")
async def _readiness_site(
    readiness_server: readiness_support.ReadinessServer,
    site,
) -> abc.AsyncIterator[readiness_support.ReadinessSite]:
    """Exercise historical FILE-volume readiness while new evidence is stored in MySQL."""
    client, database = site
    await setup(client)
    await login(client)
    ws = await workspace(client)
    alias = orm_alias(database.settings)
    async with readiness_server({}) as context:

        def historical_deletion():
            bind_native_volume(alias, context["artifacts"], "SYSTEM:TEST")
            ArtifactDeletionRow.objects.using(alias).create(
                workspace_id=ws,
                business_id=str(uuid4()),
                sha256="0" * 64,
                storage_backend="FILE",
                storage_incarnation="",
                created_by="SYSTEM:TEST",
                updated_by="SYSTEM:TEST",
            )

        await run_orm_transaction(alias, historical_deletion, lock_installation=True)
        yield context


@pytest.mark.parametrize("location", ("top", "nested"))
def test_private_response_is_rejected_before_schema_diagnostics(location):
    """Put a synthetic password in a top-level and a nested extra field.

    The real validation helper must first give a fixed failure message and cannot output a schema diagnostic containing
    the password.

    Construct the real HTTP response object directly here, without starting the service or requesting or clearing the
    database. Both positions violate the public DTO; exactly the input that, under the old order, would enter jsonschema
    error diagnostics first. The top-level field simulates an extra private-configuration dump, and the nested field
    simulates diagnostic information mistakenly attached to data. Other response fields stay normal, preventing an
    unrelated status code, cache header, or missing required field from interrupting the test early. Settings uses
    entirely synthetic configuration from this function; reading a private test-environment file or reusing a real
    database address is forbidden. The synthetic password appears in both configuration and response, triggering actual
    private-value comparison rather than simulating the helper's return. The two field layouts run separately,
    preventing the first expected exception from keeping the second layout from being verified. pytest must catch the
    fixed failure type; a normal schema error or JSON comparison failure cannot count as successful interception. The
    error text must also be completely fixed, preventing appending the original response, private field name, or
    underlying validation exception. Explicitly compare that the marker is not in the error message, so future edits to
    diagnostic text must still preserve this non-leak constraint. This case verifies only the helper's exception message
    and does not claim any service log, trace, or third-party error output has been redacted.
    """
    marker = "synthetic-readiness-leak-marker"
    config = settings.Settings(
        database_url=f"mysql://synthetic:{marker}@127.0.0.1/veriq_test",
        public_url="https://veriq.example.com",
        master_key="a" * 64,
        signing_key="b" * 64,
        artifact_directory="/synthetic/readiness/artifacts",
    )
    checks = {
        "database": True,
        "mysqlVersion": True,
        "schema": True,
        "static": True,
        "storage": True,
    }
    payload = {"data": {"status": "ok", "checks": checks}, "requestId": "synthetic-request"}
    target = payload if location == "top" else payload["data"]
    target["privateConfig"] = marker
    response = httpx.Response(200, json=payload, headers={"cache-control": "no-store"})
    with pytest.raises(pytest.fail.Exception) as caught:
        readiness_support.assert_public_response(response, config)
    assert str(caught.value) == "Health response exposed private configuration"
    assert marker not in str(caught.value)


def _synthetic_health_config(
    artifact_directory: str, password: str = "synthetic-unused-password"
) -> settings.Settings:
    """Use only synthetic connection parameters and paths constructed inside the function.

    This ensures test failure diagnostics carry no real database credentials or operator configuration.
    """
    return settings.Settings(
        database_url=pydantic.SecretStr(
            f"mysql://synthetic:{quote(password, safe='')}@127.0.0.1/veriq_test"
        ),
        public_url="https://veriq.example.com",
        master_key=pydantic.SecretStr("a" * 64),
        signing_key=pydantic.SecretStr("b" * 64),
        artifact_directory=artifact_directory,
    )


@pytest.mark.parametrize(
    ("location", "marker"),
    (
        pytest.param("member", 'synthetic"quoted-password', id="quoted-top-value"),
        pytest.param("key", "/synthetic/path\\nested-key", id="backslash-nested-key"),
        pytest.param("item", "/synthetic/私有路径", id="unicode-list-value"),
        pytest.param("request-id", "/synthetic/请求标记", id="unicode-request-id"),
    ),
)
def test_json_escaped_private_response_is_rejected_before_diagnostics(
    location: str, marker: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Construct a public response containing escaped text.

    Confirm that private values in field names, array members, and the request ID are all intercepted
    before schema diagnostics.
    """
    config = _synthetic_health_config(marker)
    request_id = "synthetic-request"
    data: dict[str, object] = {
        "status": "ok",
        "checks": dict.fromkeys(("database", "mysqlVersion", "schema", "static", "storage"), True),
    }
    payload: dict[str, object] = {"data": data, "requestId": request_id}
    match location:
        case "member":
            config = _synthetic_health_config("/synthetic/readiness", password=marker)
            payload["privateConfig"] = marker
        case "key":
            data["extra"] = [{marker: True}]
        case "item":
            data["extra"] = [{"values": [marker]}]
        case "request-id":
            payload["requestId"] = marker
    raw = json.dumps(payload, ensure_ascii=True).encode("utf-8")
    response = httpx.Response(
        200,
        content=raw,
        headers={
            "content-type": "application/json",
            "cache-control": "no-store",
            "x-request-id": request_id,
        },
    )
    assert marker not in response.text
    validate = mock.Mock(side_effect=AssertionError("Schema validation preceded the privacy guard"))
    monkeypatch.setattr(validation, "validate_api", validate)

    with pytest.raises(pytest.fail.Exception) as caught:
        readiness_support.assert_public_response(response, config)
    assert str(caught.value) == "Health response exposed private configuration"
    assert marker not in str(caught.value)
    assert caught.value.__context__ is None
    assert response.content == raw
    validate.assert_not_called()


@pytest.mark.parametrize(
    ("name", "reject"),
    (
        pytest.param("FAKE-V02-READINESS-ACCESS", True, id="uppercase"),
        pytest.param("Fake-V02-Readiness-Access", True, id="titlecase"),
        pytest.param("X-Readiness-Extra", False, id="ordinary-header"),
    ),
)
def test_health_header_names_reject_private_markers_before_decoding(
    name: str, reject: bool
) -> None:
    """Use the real header container to produce original uppercase and title-case header names.

    Verify that case normalization applies only to privacy decisions and does not affect ordinary
    extra headers.
    """
    marker = "FAKE-V02-READINESS-ACCESS"
    config = _synthetic_health_config("/synthetic/readiness/artifacts")
    headers = {
        name: marker.lower(),
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-request-id": "synthetic-request",
    }
    raw = json.dumps(
        {
            "data": {
                "status": "ok",
                "checks": dict.fromkeys(
                    ("database", "mysqlVersion", "schema", "static", "storage"), True
                ),
            },
            "requestId": "synthetic-request",
        },
    ).encode("utf-8")
    response = httpx.Response(200, content=raw, headers=headers)
    original_headers = response.headers.raw
    assert (name.encode("ascii"), marker.lower().encode("ascii")) in original_headers
    assert name.lower() in tuple(response.headers)
    if reject:
        with mock.patch.object(response, "json", wraps=response.json) as parse:
            with pytest.raises(pytest.fail.Exception) as caught:
                readiness_support.assert_public_response(response, config, markers=(marker,))
            parse.assert_not_called()
        assert str(caught.value) == "Health response exposed private configuration"
        assert marker.lower() not in str(caught.value).lower()
        assert caught.value.__context__ is None
    else:
        readiness_support.assert_public_response(response, config, markers=(marker,))
    assert response.content == raw
    assert response.headers.raw == original_headers


@pytest.mark.parametrize(
    "raw",
    (
        pytest.param(b'{"synthetic-parse-failure":', id="malformed"),
        pytest.param(b'["synthetic-non-object"]', id="non-object"),
    ),
)
def test_invalid_health_payload_has_fixed_diagnostic(
    raw: bytes, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify the same fixed diagnostic and empty exception context on incomplete and non-object bodies.

    This prevents decode errors from echoing the original response instance.
    """
    config = _synthetic_health_config("/synthetic/readiness")
    response = httpx.Response(
        200,
        content=raw,
        headers={
            "content-type": "application/json",
            "cache-control": "no-store",
            "x-request-id": "synthetic-request",
        },
    )
    validate = mock.Mock(side_effect=AssertionError("Invalid JSON reached schema validation"))
    monkeypatch.setattr(validation, "validate_api", validate)

    with pytest.raises(pytest.fail.Exception) as caught:
        readiness_support.assert_public_response(response, config)
    assert str(caught.value) == "Health response did not contain a JSON object"
    assert caught.value.__context__ is None
    assert response.content == raw
    validate.assert_not_called()


async def test_healthy_readiness_checks_real_dependencies_and_removes_probe(readiness_site):
    """When the real MySQL version, migration head, Installation, installed inventory.

    Temporary FILE root are all available, the readiness endpoint returns the exact success envelope.

    Also read the legacy endpoint to prove both entry points share dependency results; this step may hit the same-second
    cache but cannot omit any check field. The temporary root is still empty after the probe, proving the random
    read/write probe completed sync and deletion without leaving a diagnostic file as a business artifact.

    The empty-directory assertion is placed after the first successful response so the FILE probe's real side effects
    and teardown are observable. The directory is exclusive to the fixture, so any leftover file belongs to this round's
    probe and cannot be mistaken for another test's artifact. The legacy endpoint keeps the ready boolean and should not
    mix the new endpoint's detailed checks into the old client contract. This does not wait for cache expiry; later
    fault scenarios use a fresh application to avoid depending on accidental timing between two requests. Not installing
    an initial administrator does not prevent readiness, but the Installation singleton created by migration must really
    exist. A successful FILE probe means the current filesystem accepts read, write, and sync calls; it cannot prove
    durability after a power loss. An empty root directory alone cannot prove sync ordering; here it is combined with
    the successful real probe response to check the complete normal path. Kernel I/O stalls and fsync failures require a
    separate fault-injection environment and are not inferred from this case's local-disk success.
    """
    context = readiness_site
    response = await context["client"].get("/health/ready")
    readiness_support.assert_public_response(response, context["config"])
    assert [p.name for p in context["artifacts"].iterdir()] == [".veriq-volume"]
    legacy = await context["client"].get("/api/v1/health/ready")
    assert legacy.status_code == 200
    assert legacy.json()["data"] == {"ready": True}


@pytest.mark.parametrize("failed", ("storage", "schema", "static"))
async def test_dependency_failure_degrades_ready_and_preserves_live(readiness_site, failed):
    """Delete the real storage root, change the real migration head, and corrupt static bytes respectively.

    Verifying degradation item by item while liveness and legacy failure semantics stay stable.

    The fault occurs before the first readiness request, so no sleep or monitor-cache tampering is needed; the static
    identity validated at application startup keeps its original value. The database fault changes only the dedicated
    database's version row, not the production database; each round reusing the fixture resets the isolated schema,
    avoiding impact on adjacent scenarios. The static fault modifies the actual file rather than a mocked read result,
    and a missing FILE root likewise goes through the real filesystem failure path.

    The storage branch removes only the empty task directory, not artifacts or other tests' paths; on failure the probe
    also must not repair the directory automatically. The schema branch commits a nonexistent version marker while the
    database can still SELECT normally, so database and mysqlVersion must be true. The migration-row change is committed
    in an independent transaction so the monitor's own connection reads the real drift and cannot rely only on
    uncommitted session state. The static branch keeps the file and valid HTML, so failure must come from the original
    inventory digest mismatch, not the startup factory already rejecting a missing package. The first live request
    precedes ready, helping expose a regression that wrongly moves dependency probes into common pre-request logic.
    After degraded ready, read the legacy route; both routes must give their own agreed HTTP status for the same
    dependency fault. The legacy error code, message, and details are all checked exactly; an underlying exception
    string cannot be treated as legacy error body. The scenarios do not restore the dependency and probe again, so they
    do not claim to verify fault-recovery speed after cache expiry.
    """
    context = readiness_site
    if failed == "storage":
        context["artifacts"].rename(context["artifacts"].with_name("unmounted"))
    elif failed == "schema":
        await _execute_sql(
            context["database"],
            "UPDATE veriq_schema_version SET version_num='invalid-readiness-head'",
        )
    else:
        (context["static"] / "index.html").write_text("<html>Changed after startup</html>")
    # Read process liveness before dependency state, confirming a real fault does not turn public live into
    # a readiness failure or a static HTML fallback page.
    live = await context["client"].get("/health/live")
    assert live.status_code == 200
    assert live.json()["data"] == {"status": "ok", "checks": {"process": True}}
    response = await context["client"].get("/health/ready")
    readiness_support.assert_public_response(response, context["config"], failed)
    legacy = await context["client"].get("/api/v1/health/ready")
    assert legacy.status_code == 500
    assert set(legacy.json()) == {"code", "message", "details", "requestId"}
    assert legacy.json()["code"] == "READINESS_UNAVAILABLE"
    assert legacy.json()["message"] == "Readiness check failed"
    assert legacy.json()["details"] == {}


@contextlib.asynccontextmanager
async def _without_installation(database: db.Database) -> abc.AsyncIterator[None]:
    """Commit deletion of the installation singleton so an independent probe connection reads it as missing.

    Restore the fixture's original row content in a new transaction even when an assertion fails.
    """
    alias = orm_alias(database.settings)

    def remove() -> tuple[object, ...]:
        """Keep the installation singleton's complete physical row, including audit, encryption configuration.

        Presence flags, then commit the real deletion.
        """
        with connections[alias].cursor() as cursor:
            cursor.execute("SELECT * FROM veriq_installation WHERE singleton_key=1 FOR UPDATE")
            original = cursor.fetchone()
            assert original is not None
            cursor.execute("DELETE FROM veriq_installation WHERE singleton_key=1")
            assert cursor.rowcount == 1
            return original

    original = await run_orm_transaction(alias, remove)

    def restore() -> None:
        """Reinsert the original row only in the same dedicated fixture database.

        Pass every field to the current connection as a bound value.
        """
        with connections[alias].cursor() as cursor:
            placeholders = ", ".join(["%s"] * len(original))
            cursor.execute(f"INSERT INTO veriq_installation VALUES ({placeholders})", original)

    try:
        yield
    finally:
        await run_orm_transaction(alias, restore)


async def _execute_sql(database: db.Database, statement: str) -> None:
    """Commit the current case's fixed fault statement in the fixture-guarded dedicated database.

    Another probe connection can then observe the actual change.
    """
    alias = orm_alias(database.settings)

    def execute() -> None:
        with connections[alias].cursor() as cursor:
            cursor.execute(statement)

    await run_orm_transaction(alias, execute)


def _wrap_version_connection(config: settings.Settings, patch: pytest.MonkeyPatch, wrapper) -> None:
    """Install the Django execution wrapper only on the monitor's actual version connection.

    Structure, request, and other application SQL keep their original execution path.
    """
    version_alias = orm_alias(config, probe_timeout=readiness._DATABASE_SECONDS)
    original = readiness.run_orm_connection

    async def connect(alias, operation):
        if alias != version_alias:
            return await original(alias, operation)

        def execute():
            with connections[alias].execute_wrapper(wrapper):
                return operation()

        return await original(alias, execute)

    patch.setattr(readiness, "run_orm_connection", connect)


@contextlib.contextmanager
def _wrong_mysql_version(
    config: settings.Settings, marker: str, monkeypatch: pytest.MonkeyPatch
) -> abc.Iterator[None]:
    """Replace only the version query's expression while it still executes through a real MySQL connection.

    Migration state and the installation singleton are read by independent probes.
    """
    rewrites = 0

    def rewrite_version(execute, statement, params, many, context):
        """The replacement query returns a fixed synthetic version using bound parameters.

        Other SQL continues with its original statement and parameters.
        """
        nonlocal rewrites
        if statement == "SELECT VERSION()":
            rewrites += 1
            return execute("SELECT %s", (f"5.7.0-{marker}",), many, context)
        return execute(statement, params, many, context)

    with monkeypatch.context() as patch:
        _wrap_version_connection(config, patch, rewrite_version)
        yield
    assert rewrites == 1


def _replace_static_inventory(context: readiness_support.ReadinessSite, marker: str) -> None:
    """Keep the publish path and build version, replacing only the out-of-graph public file.

    Synchronize the inventory digest so the actual loader accepts the new inventory and the identity truly changes.
    """
    root = context["static"]
    asset = root / "favicon.svg"
    inventory_path = root / "static-manifest.json"
    info_path = root / "build-info.json"
    replacement = f'<svg xmlns="http://www.w3.org/2000/svg"><desc>{marker}</desc></svg>'.encode()
    asset.write_bytes(replacement)
    inventory = json.loads(inventory_path.read_bytes())
    entry = next(item for item in inventory["files"] if item["path"] == asset.name)
    entry["sizeBytes"] = len(replacement)
    entry["sha256"] = hashlib.sha256(replacement).hexdigest()
    inventory_bytes = json.dumps(inventory).encode()
    inventory_path.write_bytes(inventory_bytes)
    info = json.loads(info_path.read_bytes())
    info["staticManifestHash"] = hashlib.sha256(inventory_bytes).hexdigest()
    info_path.write_text(json.dumps(info), encoding="utf-8")

    admitted = context["components"]["published_site"]
    current = static.load_published_site(context["config"])
    assert admitted is not None and current is not None
    assert current.public_files == admitted.public_files
    assert current.build_info["staticManifestHash"] != admitted.build_info["staticManifestHash"]


@contextlib.contextmanager
def _linked_file_root(artifacts: pathlib.Path) -> abc.Iterator[pathlib.Path]:
    """Redirect only the fixture-owned empty root directory.

    After probing, keep the link and check the target has no writes, verifying the refuse-to-follow boundary.
    """
    target = artifacts.with_name("readiness-linked-target")
    target.mkdir()
    artifacts.rename(artifacts.with_name("unmounted"))
    artifacts.symlink_to(target, target_is_directory=True)
    yield target
    assert artifacts.is_symlink()
    assert artifacts.readlink() == target
    assert not any(target.iterdir())


@contextlib.contextmanager
def _refuse_probe_creation(
    artifacts: pathlib.Path, monkeypatch: pytest.MonkeyPatch, marker: str
) -> abc.Iterator[None]:
    """Refuse probe creation only when the directory descriptor truly belongs to the current FILE root.

    Directory openings along the way and other file operations still call the real system boundary.
    """
    original_open = os.open
    expected = artifacts.stat()
    refusals = 0

    def refuse_open(
        path: str | bytes | os.PathLike[str] | os.PathLike[bytes],
        flags: int,
        mode: int = 0o777,
        *,
        dir_fd: int | None = None,
    ) -> int:
        """Check the creation flag, probe-name prefix, and the opened directory's device and inode together.

        This prevents the synthetic permission fault from propagating to other paths.
        """
        nonlocal refusals
        if flags & os.O_CREAT and isinstance(path, str) and path.startswith(".veriq-readiness-"):
            if dir_fd is not None and os.path.samestat(os.fstat(dir_fd), expected):
                refusals += 1
                raise PermissionError(marker)
        return original_open(path, flags, mode, dir_fd=dir_fd)

    with monkeypatch.context() as patch:
        patch.setattr("srv.operations.readiness.os.open", refuse_open)
        yield
    assert refusals == 1
    assert [p.name for p in artifacts.iterdir()] == [".veriq-volume"]


@pytest.mark.parametrize(
    ("fault", "failed", "marker"),
    (
        pytest.param("installation", "schema", "", id="missing-installation"),
        pytest.param(
            "version", "mysqlVersion", "synthetic-readiness-version-marker", id="wrong-version"
        ),
        pytest.param("manifest", "static", "synthetic-readiness-invalid-manifest", id="manifest"),
        pytest.param(
            "replacement", "static", "synthetic-readiness-static-replacement", id="replacement"
        ),
        pytest.param("symlink", "storage", "readiness-linked-target", id="linked-file-root"),
        pytest.param(
            "open", "storage", "synthetic-readiness-file-open-refusal", id="readonly-file-open"
        ),
    ),
)
async def test_readiness_new_dependency_fault(
    readiness_site: readiness_support.ReadinessSite,
    monkeypatch: pytest.MonkeyPatch,
    fault: str,
    failed: str,
    marker: str,
) -> None:
    """After successful startup, break one dependency item at a time.

    Public readiness must attribute it precisely, legacy readiness keeps the error envelope, and both
    liveness entry points remain successful.
    """
    context = readiness_site
    markers: tuple[str, ...] = (marker,) if marker else ()
    async with contextlib.AsyncExitStack() as cleanup:
        match fault:
            case "installation":
                await cleanup.enter_async_context(_without_installation(context["database"]))
            case "version":
                cleanup.enter_context(_wrong_mysql_version(context["config"], marker, monkeypatch))
            case "manifest":
                (context["static"] / "static-manifest.json").write_text(marker, encoding="utf-8")
            case "replacement":
                _replace_static_inventory(context, marker)
            case "symlink":
                target = cleanup.enter_context(_linked_file_root(context["artifacts"]))
                markers += (str(target),)
            case "open":
                cleanup.enter_context(
                    _refuse_probe_creation(context["artifacts"], monkeypatch, marker)
                )
            case _:
                pytest.fail("Unknown readiness dependency fault")
        await readiness_support.assert_live_aliases(context, markers)
        response = await context["client"].get("/health/ready")
        readiness_support.assert_public_response(response, context["config"], failed, markers)
        await readiness_support.assert_legacy_ready(context, ready=False, markers=markers)


async def test_readiness_cache_expires_at_one_second(
    readiness_site: readiness_support.ReadinessSite, monkeypatch: pytest.MonkeyPatch
) -> None:
    """After building a successful cache through the public entry point.

    Read the same result through the legacy entry point, and observe the FILE fault and next recovery at exactly one
    second.
    """
    context = readiness_site
    started = 32.0
    now = started
    monkeypatch.setattr(readiness, "monotonic", lambda: now)
    response = await context["client"].get("/health/ready")
    readiness_support.assert_public_response(response, context["config"])

    artifacts = context["artifacts"]
    artifacts.rename(artifacts.with_name("unmounted"))
    try:
        # The legacy entry point's first request occurs after the root directory is removed, so success can only
        # come from the shared cache, not a health probe started separately by the legacy entry point.
        now = started + 0.999
        await readiness_support.assert_legacy_ready(context, ready=True)
        response = await context["client"].get("/health/ready")
        readiness_support.assert_public_response(response, context["config"])

        now = started + 1.0
        response = await context["client"].get("/health/ready")
        readiness_support.assert_public_response(response, context["config"], "storage")
        await readiness_support.assert_legacy_ready(context, ready=False)
    finally:
        artifacts.with_name("unmounted").rename(artifacts)

    now = started + 2.0
    await readiness_support.assert_legacy_ready(context, ready=True)
    response = await context["client"].get("/health/ready")
    readiness_support.assert_public_response(response, context["config"])
    assert [p.name for p in artifacts.iterdir()] == [".veriq-volume"]


async def test_liveness_never_calls_dependency_monitor(readiness_site, monkeypatch):
    """Install a call boundary that must fail into the dependency monitor.

    Then read both liveness routes to prove the liveness handlers delegate no dependency-probe work.

    The application and routes still come from the real production factory, and database and file fixtures stay real;
    the replacement point only discovers cross-boundary calls that should not happen. This test does not replace the
    actual fault probes above; it prevents a future refactor that merges live and ready from quietly introducing
    database or storage access.

    Replace only this application instance's check method; other applications and class definitions stay unchanged, and
    monkeypatch restores automatically after this round. The two liveness entry points use different DTOs, so compare
    their public fields separately; compatibility cannot be judged from a shared 200 status alone. The probe stand-in
    has no return value; once called, the fixed failure immediately exposes the route request and cannot accidentally
    simulate a healthy result. Real dependencies were already checked by earlier scenarios; here it does not create
    route-unrelated noise by cutting the network or modifying the global driver.
    """
    monkeypatch.setattr(
        readiness_site["components"]["readiness_monitor"], "check", _unexpected_probe
    )
    for path, data in (
        ("/health/live", {"status": "ok", "checks": {"process": True}}),
        ("/api/v1/health/live", {"alive": True}),
    ):
        response = await readiness_site["client"].get(path)
        assert response.status_code == 200
        assert response.json()["data"] == data


async def _unexpected_probe():
    """Any liveness request reaching this boundary fails the test immediately.

    The fixed English message carries no real database address or filesystem path.
    """
    pytest.fail("Liveness called the dependency monitor")


_SCHEDULING_WATCHDOG = 10.0
_GATE_CEILING = 30.0
_DATABASE_CHECKS = ("database", "mysqlVersion", "schema")
_READINESS_CHECKS = (*_DATABASE_CHECKS, "static", "storage")
_LOGGER = logging.getLogger(__name__)


@dataclasses.dataclass
class _GatedDatabaseProbe:
    """Record the monitor tasks that actually enter the database probe.

    Query the real database only after the test actively releases them, reusable by cancellation and
    outer-deadline tests.
    """

    entered: asyncio.Event = dataclasses.field(default_factory=asyncio.Event)
    release: asyncio.Event = dataclasses.field(default_factory=asyncio.Event)
    workers: list[asyncio.Task[dict[str, bool]]] = dataclasses.field(default_factory=list)

    def install(self, monitor: readiness.ReadinessMonitor, patch: pytest.MonkeyPatch) -> None:
        """Control timing only at the current application's database boundary.

        After release, the original probe still performs the version, migration-head, and
        installation-singleton queries.
        """
        method = "_database"
        original: abc.Callable[[], abc.Awaitable[dict[str, bool]]] = getattr(monitor, method)

        async def probe() -> dict[str, bool]:
            """Hand the monitor-started task to the test for observation.

            The wait ceiling only prevents an abnormal hang, and the normal path explicitly releases the event.
            """
            worker = asyncio.current_task()
            assert worker is not None
            self.workers.append(worker)
            self.entered.set()
            async with asyncio.timeout(_GATE_CEILING):
                await self.release.wait()
            return await original()

        patch.setattr(monitor, method, probe)


@dataclasses.dataclass
class _GatedFileProbe:
    """Block the real storage probe's entry with a thread event.

    Report worker start and exit through loop events and record actual return values.
    """

    release: threading.Event = dataclasses.field(default_factory=threading.Event)
    returned: asyncio.Event = dataclasses.field(default_factory=asyncio.Event)
    calls: int = 0
    results: list[bool] = dataclasses.field(default_factory=list)

    def install(self, monitor: readiness.ReadinessMonitor, patch: pytest.MonkeyPatch) -> None:
        """Keep the monitor's thread-creation and result-waiting logic.

        After the thread receives the test's release signal, it still performs real file reads, writes,
        and cleanup.
        """
        method = "_storage"
        original: abc.Callable[[], bool] = getattr(monitor, method)
        loop = asyncio.get_running_loop()

        def enter() -> None:
            """Hand cross-thread notifications to the event loop for counting.

            Each arrival of the actual worker thread at the probe boundary is registered for response and
            close-phase checks.
            """
            self.calls += 1

        def probe() -> bool:
            """The thread fails directly if its wait reaches the safety ceiling.

            Only a release signal from the test executes the real probe and records its return value.
            """
            loop.call_soon_threadsafe(enter)
            try:
                if not self.release.wait(_GATE_CEILING):
                    raise AssertionError("FILE worker reached its test safety ceiling")
                result = original()
                self.results.append(result)
                return result
            finally:
                loop.call_soon_threadsafe(self.returned.set)

        patch.setattr(monitor, method, probe)


@dataclasses.dataclass
class _GatedQueryProbe:
    """Block the specified connectivity query and retain the actual Django connection.

    Tests can then verify the HTTP deadline and physical connection closure after thread release.
    """

    release: threading.Event = dataclasses.field(default_factory=threading.Event)
    calls: list[BaseDatabaseWrapper] = dataclasses.field(default_factory=list)

    def install(self, config: settings.Settings, patch: pytest.MonkeyPatch) -> None:
        """Open the real database connection first and delay only the full version query.

        After releasing the thread, execute SQL unchanged and let production code close the connection.
        """

        def delay_version(execute, statement, params, many, context):
            if statement == "SELECT VERSION()":
                self.calls.append(context["connection"])
                if not self.release.wait(_GATE_CEILING):
                    raise AssertionError("Version query reached its test safety ceiling")
            return execute(statement, params, many, context)

        _wrap_version_connection(config, patch, delay_version)


def _observe_static_probe(
    monitor: readiness.ReadinessMonitor, patch: pytest.MonkeyPatch
) -> mock.Mock:
    """Record the real static probe's entry to distinguish cache hits from a new round of checks.

    The check still re-reads the same inventory validated at startup.
    """
    method = "_static"
    observer = mock.Mock(wraps=getattr(monitor, method))
    patch.setattr(monitor, method, observer)
    return observer


def _assert_scheduling_degraded(
    response: httpx.Response, config: settings.Settings, failed: tuple[str, ...]
) -> None:
    """Any multi-item degradation first passes the shared privacy screen, then verifies all five booleans.

    The public envelope, avoiding accidental failure of other dependencies.
    """
    payload = readiness_support.health_payload(response, config)
    assert response.status_code == 503
    validation.validate_api("HealthDTOEnvelope", payload)
    checks = {name: name not in failed for name in _READINESS_CHECKS}
    assert payload == {
        "data": {"status": "degraded", "checks": checks},
        "requestId": response.headers["x-request-id"],
    }


async def _request_at_deadline(
    client: httpx.AsyncClient, label: str, seconds: int
) -> httpx.Response:
    """Time with an independent monotonic clock, leaving a 0.8-second scheduling margin.

    The two-second file budget precedes the three-second outer fallback; ten seconds is only the request watchdog.
    """
    started = time.monotonic()
    response = await client.get("/health/ready", timeout=_SCHEDULING_WATCHDOG)
    elapsed = time.monotonic() - started
    _LOGGER.info("Readiness %s deadline elapsed: %.3fs", label, elapsed)
    assert seconds - 0.1 <= elapsed < seconds + 0.8
    return response


async def test_readiness_concurrent_waiters_share_probe(
    readiness_site: readiness_support.ReadinessSite, monkeypatch: pytest.MonkeyPatch
) -> None:
    """While two real readiness requests wait on the same probe, both can read the liveness endpoints.

    After explicitly cancelling a third direct call, both requests still succeed.
    """
    monitor = readiness_site["components"]["readiness_monitor"]
    assert isinstance(monitor, readiness.ReadinessMonitor)
    probe = _GatedDatabaseProbe()
    probe.install(monitor, monkeypatch)
    static_probe = _observe_static_probe(monitor, monkeypatch)
    original_check = monitor.check
    aliases_entered = asyncio.Event()
    direct_entered = asyncio.Event()
    alias_calls = 0

    async def observe_alias() -> dict[str, bool]:
        """Notify that the second request has arrived, then run the original check directly.

        Before yielding the loop, both readiness paths have entered the actual shared wait.
        """
        nonlocal alias_calls
        alias_calls += 1
        if alias_calls == 2:
            aliases_entered.set()
        return await original_check()

    async def direct_check() -> dict[str, bool]:
        """Enter the actual monitor directly from the test coroutine.

        Yield control only after reaching the real wait point, avoiding a cancellation caused by inferred
        disconnection.
        """
        direct_entered.set()
        return await original_check()

    monkeypatch.setattr(monitor, "check", observe_alias)
    async with asyncio.timeout(_SCHEDULING_WATCHDOG), asyncio.TaskGroup() as group:
        public = group.create_task(readiness_site["client"].get("/health/ready"))
        legacy = group.create_task(
            readiness_support.assert_legacy_ready(readiness_site, ready=True)
        )
        try:
            await aliases_entered.wait()
            await probe.entered.wait()
            await readiness_support.assert_live_aliases(readiness_site, ())
            assert not public.done() and not legacy.done()
            waiter = group.create_task(direct_check())
            await direct_entered.wait()
            assert not waiter.done()
            waiter.cancel()
            with pytest.raises(asyncio.CancelledError):
                await waiter
            assert len(probe.workers) == 1 and not probe.workers[0].done()
        finally:
            probe.release.set()
    readiness_support.assert_public_response(public.result(), readiness_site["config"])
    assert alias_calls == 2 and len(probe.workers) == 1
    static_probe.assert_called_once_with()


async def test_readiness_blocking_timeout_keeps_one_worker(
    readiness_site: readiness_support.ReadinessSite, monkeypatch: pytest.MonkeyPatch
) -> None:
    """After the thread crosses the real two seconds it is still owned by the monitor.

    An expired check must not start another storage thread, and closure completes only after
    controlled release.
    """
    monitor = readiness_site["components"]["readiness_monitor"]
    assert isinstance(monitor, readiness.ReadinessMonitor)
    probe = _GatedFileProbe()
    probe.install(monitor, monkeypatch)
    static_probe = _observe_static_probe(monitor, monkeypatch)
    now = 32.0
    monkeypatch.setattr(readiness, "monotonic", lambda: now)
    closing: asyncio.Task[None] | None = None
    close_entered = asyncio.Event()

    async def observe_close() -> None:
        """Signal startup before running the original close method.

        When the event resumes, the close task has reached the real wait point or already ended
        prematurely.
        """
        close_entered.set()
        await monitor.close()

    try:
        async with asyncio.timeout(_SCHEDULING_WATCHDOG):
            response = await _request_at_deadline(readiness_site["client"], "FILE", 2)
            readiness_support.assert_public_response(response, readiness_site["config"], "storage")
            assert probe.calls == 1 and not probe.returned.is_set()

            now += 1.0
            response = await readiness_site["client"].get("/health/ready")
            readiness_support.assert_public_response(response, readiness_site["config"], "storage")
            assert static_probe.call_count == 2
            assert probe.calls == 1 and not probe.returned.is_set()

            closing = asyncio.create_task(observe_close())
            await close_entered.wait()
            assert not closing.done() and not probe.returned.is_set()
    finally:
        probe.release.set()
        try:
            if closing is not None:
                await closing
                assert probe.returned.is_set()
        finally:
            if probe.calls:
                await asyncio.wait_for(probe.returned.wait(), _SCHEDULING_WATCHDOG)

    assert probe.calls == 1 and probe.results == [True]
    assert [p.name for p in readiness_site["artifacts"].iterdir()] == [".veriq-volume"]
    response = await readiness_site["client"].get("/health/ready")
    _assert_scheduling_degraded(response, readiness_site["config"], _READINESS_CHECKS)


async def test_readiness_response_deadline_keeps_one_database_worker(
    readiness_site: readiness_support.ReadinessSite, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When the database coroutine finishes after the outer three seconds, keep the single worker.

    A late success does not rewrite the degraded cache, and a real query can recover after expiry.
    """
    monitor = readiness_site["components"]["readiness_monitor"]
    assert isinstance(monitor, readiness.ReadinessMonitor)
    probe = _GatedDatabaseProbe()
    probe.install(monitor, monkeypatch)
    static_probe = _observe_static_probe(monitor, monkeypatch)
    now = 32.0
    monkeypatch.setattr(readiness, "monotonic", lambda: now)

    async with asyncio.timeout(_SCHEDULING_WATCHDOG):
        try:
            response = await _request_at_deadline(readiness_site["client"], "outer database", 3)
            _assert_scheduling_degraded(
                response, readiness_site["config"], (*_DATABASE_CHECKS, "storage")
            )
            assert len(probe.workers) == 1 and not probe.workers[0].done()
            worker = probe.workers[0]
            await readiness_support.assert_legacy_ready(readiness_site, ready=False)
            static_probe.assert_called_once_with()

            now += 1.0
            response = await readiness_site["client"].get("/health/ready")
            _assert_scheduling_degraded(
                response, readiness_site["config"], (*_DATABASE_CHECKS, "storage")
            )
            assert static_probe.call_count == 2
            assert probe.workers == [worker] and not worker.done()
        finally:
            probe.release.set()

        assert await asyncio.shield(worker) == dict.fromkeys(_DATABASE_CHECKS, True)
        response = await readiness_site["client"].get("/health/ready")
        _assert_scheduling_degraded(
            response, readiness_site["config"], (*_DATABASE_CHECKS, "storage")
        )
        assert static_probe.call_count == 2 and probe.workers == [worker]

        now += 1.0
        response = await readiness_site["client"].get("/health/ready")
        readiness_support.assert_public_response(response, readiness_site["config"])
        assert static_probe.call_count == 3 and len(probe.workers) == 2
        assert probe.workers[1] is not worker and probe.workers[1].done()


async def test_readiness_database_query_deadline(
    readiness_site: readiness_support.ReadinessSite, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Report degradation immediately after the one-second deadline.

    The monitor retains the same query until the connection is reclaimed, and no retry may lend out a
    second version connection.
    """
    probe = _GatedQueryProbe()
    monitor = readiness_site["components"]["readiness_monitor"]
    now = 32.0
    monkeypatch.setattr(readiness, "monotonic", lambda: now)

    with monkeypatch.context() as patch:
        probe.install(readiness_site["config"], patch)
        try:
            response = await _request_at_deadline(readiness_site["client"], "database query", 1)
            _assert_scheduling_degraded(
                response, readiness_site["config"], (*_DATABASE_CHECKS, "storage")
            )
            (connection,) = probe.calls
            worker = monitor._tasks.version
            assert worker is not None and not worker.done()
            assert connection.connection is not None
            assert connection.settings_dict["OPTIONS"]["read_timeout"] <= 1

            now += 1.0
            response = await readiness_site["client"].get("/health/ready")
            _assert_scheduling_degraded(
                response, readiness_site["config"], (*_DATABASE_CHECKS, "storage")
            )
            assert probe.calls == [connection] and monitor._tasks.version is worker
        finally:
            probe.release.set()

        version = await asyncio.wait_for(asyncio.shield(worker), _SCHEDULING_WATCHDOG)
        assert version is not None and version.startswith("8.4.")
        assert connection.connection is None

    now += 1.0
    response = await readiness_site["client"].get("/health/ready")
    readiness_support.assert_public_response(response, readiness_site["config"])
    assert monitor._tasks.version is not worker
    assert [p.name for p in readiness_site["artifacts"].iterdir()] == [".veriq-volume"]


@pytest.mark.parametrize(
    "ddl",
    (
        "ALTER TABLE veriq_run_log_polls DROP CHECK ck_run_log_polls_lease",
        "ALTER TABLE veriq_users ALTER COLUMN created_at DROP DEFAULT",
        "ALTER TABLE veriq_workspaces RENAME INDEX unq_workspaces_key TO uq_drift",
        "ALTER TABLE veriq_users MODIFY updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)",
        "DROP TRIGGER trg_jobs_relations_ai",
        "ALTER TABLE veriq_runtime_bindings DROP FOREIGN KEY fk_runtime_bindings_runtime_id",
        "ALTER TABLE veriq_users COMMENT = 'drifted table comment'",
        "ALTER TABLE veriq_workspaces DROP INDEX unq_workspaces_key",
        "ALTER TABLE veriq_runtimes DROP CHECK ck_runtime_one_owner, "
        "ADD CONSTRAINT ck_runtime_one_owner CHECK (has_owner_user_id IN (0, 1))",
        "ALTER TABLE veriq_users DROP COLUMN display_name",
        "ALTER TABLE veriq_runtime_bindings ADD CONSTRAINT veriq_drift_test_fk "
        "FOREIGN KEY (runtime_id) REFERENCES veriq_runtimes(business_id)",
    ),
    ids=(
        "missing-poll-lease-check",
        "missing-database-default",
        "nonstandard-index",
        "missing-on-update",
        "missing-witness-trigger",
        "missing-physical-foreign-key",
        "drifted-table-comment",
        "missing-business-unique",
        "same-name-weaker-check",
        "missing-business-column",
        "unexpected-physical-foreign-key",
    ),
)
async def test_current_revision_with_structural_drift_is_not_ready(readiness_site, ddl):
    """Even with a correct version number, drift in actual defaults, indexes, and update time must block reflow."""
    context = readiness_site
    await _execute_sql(context["database"], ddl)
    response = await context["client"].get("/health/ready")
    assert response.status_code == 503
    checks = response.json()["data"]["checks"]
    assert checks["database"] is True
    assert checks["mysqlVersion"] is True
    assert checks["schema"] is False
    scan = context["components"]["readiness_monitor"]._tasks.schema
    assert scan is not None
    assert await asyncio.wait_for(asyncio.shield(scan), _SCHEDULING_WATCHDOG) is False


async def test_schema_inspection_failure_never_reports_unverified_ready(
    readiness_site, monkeypatch
):
    """When the version head and connection are normal.

    A failure of the new structure check itself must still close readiness and cannot reuse a previous True.
    """

    def unavailable(_connection, **_options):
        raise DatabaseError("injected schema inspection failure")

    monkeypatch.setattr(schema_integrity, "inspect_schema_integrity", unavailable)
    response = await readiness_site["client"].get("/health/ready")
    assert response.status_code == 503
    assert response.json()["data"]["checks"]["schema"] is False
    scan = readiness_site["components"]["readiness_monitor"]._tasks.schema
    assert scan is not None
    assert await asyncio.wait_for(asyncio.shield(scan), _SCHEDULING_WATCHDOG) is False
    assert (await readiness_site["client"].get("/health/live")).status_code == 200


async def test_late_structure_probe_can_verify_a_later_request(readiness_site, monkeypatch):
    """When a structure query crosses one HTTP deadline, keep only one probe.

    Readiness may be accepted only after actual verification completes.
    """
    client = readiness_site["client"]
    monitor = readiness_site["components"]["readiness_monitor"]
    release = threading.Event()
    inspected: list[BaseDatabaseWrapper] = []
    original = schema_integrity.inspect_schema_integrity

    def delay_inspection(connection, **options):
        """Keep the original structure connection open.

        After receiving the release event, still check the real frozen table structure through the production scan.
        """
        inspected.append(connection)
        if not release.wait(_GATE_CEILING):
            raise AssertionError("Schema scan reached its test safety ceiling")
        return original(connection, **options)

    monkeypatch.setattr(schema_integrity, "inspect_schema_integrity", delay_inspection)
    now = 32.0
    monkeypatch.setattr(readiness, "monotonic", lambda: now)

    try:
        pending = await client.get("/health/ready")
        readiness_support.assert_public_response(pending, readiness_site["config"], "schema")
        (connection,) = inspected
        worker = monitor._tasks.schema
        assert worker is not None and not worker.done()
        assert connection.connection is not None
        again = await client.get("/health/ready")
        readiness_support.assert_public_response(again, readiness_site["config"], "schema")
        assert inspected == [connection] and monitor._tasks.schema is worker
        now += 1.0
    finally:
        release.set()

    async with asyncio.timeout(_SCHEDULING_WATCHDOG):
        assert await asyncio.shield(worker) is True
    ready = await client.get("/health/ready")
    readiness_support.assert_public_response(ready, readiness_site["config"])
    assert inspected == [connection] and connection.connection is None

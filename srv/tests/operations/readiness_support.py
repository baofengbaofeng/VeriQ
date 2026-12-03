"""Share the real HTTP application and response checks between the two readiness test suites.

Storage strategy only changes startup configuration and the dependency boundary each replaces.
"""

from collections import abc
import contextlib
import pathlib
import runpy
from typing import Any, Literal, TypedDict
from urllib.parse import urlsplit, urlunsplit

import httpx
import pydantic
import pytest

from control_fixture import bind_loopback_sockets, listen_control
from srv.persistence import db
from srv.config import settings
from srv.core import validation
from srv.persistence.mysql_url import parse_mysql_url

# Reuse the single guard fixture, avoiding a separate database-reset algorithm or bypassing the
# dedicated-database check; the new application only borrows the database handle the fixture has already migrated.
site_fixture = runpy.run_path(str(pathlib.Path(__file__).parents[1] / "auth" / "conftest.py"))[
    "site"
]


class ReadinessSite(TypedDict):
    """Keep only the handles of the current production application and its actual dependencies.

    Fault injection and recovery operations then always target the exclusive resources of the same
    fixture round.
    """

    client: httpx.AsyncClient
    components: dict[str, Any]
    config: settings.Settings
    artifacts: pathlib.Path
    static: pathlib.Path
    database: db.Database


class ReadinessStorageOptions(TypedDict, total=False):
    """Allow tests to choose the storage strategy before constructing application settings.

    Production models fill default fields, preserving existing validation and failure behavior.
    """

    artifact_backend: Literal["FILE", "S3"]
    artifact_s3_bucket: str
    artifact_s3_endpoint: str
    artifact_s3_region: str
    readiness_s3_strategy: Literal["disabled", "read-object", "head-bucket"]
    readiness_s3_object_key: str
    readiness_s3_object_sha256: str
    readiness_s3_object_size: int


# The returned launcher accepts only storage options to validate; the async context manages the listener,
# probes, and application background tasks in their original order.
type ReadinessServer = abc.Callable[
    [ReadinessStorageOptions], contextlib.AbstractAsyncContextManager[ReadinessSite]
]


@pytest.fixture(name="readiness_server")
def create_readiness_server(
    site: tuple[httpx.AsyncClient, db.Database],
    static_package: pathlib.Path,
    tmp_path: pathlib.Path,
) -> ReadinessServer:
    """Start the real production HTTP application and pre-create an isolated artifact root each round.

    Reusing the static installed inventory without changing production probes or returned results.

    The authentication fixture first migrates on the real isolated database and creates the Installation; this fixture
    does not fake database success and needs no administrator session. The FILE root is created before startup because
    the formal probe forbids silently creating a missing directory. The first probe is still triggered by each test's
    actual HTTP request. The system assigns the port, avoiding conflict with the fixed authentication port of the reused
    fixture. The client replaces only external TLS termination and starts no browser. Teardown waits for monitor work to
    finish before returning the shared database, so threads and connection pools do not cross pytest's event loop.

    runpy returns the existing site definition, and pytest still handles its normal setup and teardown; do not manually
    invoke the fixture again here. The new application shares the Database with site, so this application's monitor must
    close first, and only then may site release the connection pool. Production settings use site's same dedicated DSN,
    so migration and probe targets cannot diverge through a second set of environment variables. Fixed synthetic
    encryption keys only satisfy application settings; probes create or read no business ciphertext. The HTTP client
    sends no Cookie, so health-check success cannot come from an authentication bypass or administrator identity.
    static_package replaces only package-resource resolution; production load_published_site still validates the
    inventory and digests actually written to disk. The dictionary retains both the file root and database handle so
    fault injection can precisely modify the dependency the current application actually uses. Closing reset_dispatcher
    reclaims only background tasks owned by this application, touching no external service or other test instance.
    """

    @contextlib.asynccontextmanager
    async def launch(storage: ReadinessStorageOptions) -> abc.AsyncIterator[ReadinessSite]:
        """Construct settings and bind a loopback port on context entry.

        On exit, wait for application-owned probes to finish before returning the shared database connection.
        """
        database = site[1]
        artifacts = tmp_path / "readiness-artifacts"
        artifacts.mkdir()
        config = settings.Settings(
            database_url=database.settings.database_url,
            public_url="https://veriq.example.com",
            master_key=pydantic.SecretStr("a" * 64),
            signing_key=pydantic.SecretStr("b" * 64),
            artifact_directory=str(artifacts),
            **storage,
        )
        sockets = bind_loopback_sockets(0, "127.0.0.1")
        origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
        async with (
            listen_control(config, database, sockets) as control,
            httpx.AsyncClient(base_url=origin, trust_env=False, timeout=30) as client,
        ):
            yield {
                "client": client,
                "components": control.components,
                "config": config,
                "artifacts": artifacts,
                "static": static_package,
                "database": database,
            }

    return launch


def _json_strings(payload: object) -> abc.Iterator[str]:
    """Traverse decoded object keys and string leaves, continuing to expand arrays item by item.

    This prevents escaped content from bypassing the privacy scan in nested structures.
    """
    pending = [payload]
    while pending:
        value = pending.pop()
        if isinstance(value, str):
            yield value
        elif isinstance(value, dict):
            pending.extend(value)
            pending.extend(value.values())
        elif isinstance(value, list):
            pending.extend(value)


def _assert_private_absent(surfaces: abc.Iterable[str], private: tuple[str | None, ...]) -> None:
    """Scan the body and response headers one by one first, then scan nested keys and values after decoding.

    On finding any configuration fragment, terminate diagnostics with a fixed message.
    """
    for surface in surfaces:
        if any(value and value in surface for value in private):
            pytest.fail("Health response exposed private configuration", pytrace=False)


def health_payload(
    response: httpx.Response,
    config: settings.Settings,
    markers: tuple[str, ...] = (),
) -> dict[str, Any]:
    """Screen raw body, response headers, and decoded strings.

    All health aliases follow the same diagnostic-redaction order before schema or field assertions.
    """
    dsn = config.database_url.get_secret_value()
    parsed = parse_mysql_url(dsn)
    url = urlsplit(dsn)
    credentials, separator, server = url.netloc.rpartition("@")
    masked_authority = f"{credentials.partition(':')[0]}:***@{server}"
    private = (
        dsn,
        urlunsplit((url.scheme, masked_authority, url.path, url.query, "")) if separator else None,
        parsed.password,
        config.master_key.get_secret_value(),
        config.signing_key.get_secret_value(),
        config.artifact_directory,
        *markers,
    )
    _assert_private_absent((response.text, *response.headers.values()), private)
    # HTTP header names are case-insensitive, so lowercase both sides before scanning; bodies and header
    # values still use exact original matching.
    header_markers = tuple(value.lower() for value in private if value)
    _assert_private_absent((name.lower() for name in response.headers), header_markers)

    try:
        payload: object = response.json()
    except (ValueError, RecursionError):
        payload = None
    # Emit the fixed failure after leaving the decode exception handler, avoiding the raw JSON document
    # attaching to the exception context and being printed with diagnostics.
    if not isinstance(payload, dict):
        pytest.fail("Health response did not contain a JSON object", pytrace=False)
    _assert_private_absent(_json_strings(payload), private)

    assert response.headers["content-type"].partition(";")[0] == "application/json"
    assert response.headers["cache-control"] == "no-store"
    request_id = response.headers["x-request-id"]
    assert request_id.strip()
    assert payload["requestId"] == request_id
    return payload


def assert_public_response(
    response: httpx.Response,
    config: settings.Settings,
    failed: str | None = None,
    markers: tuple[str, ...] = (),
) -> None:
    """Verify all five dependencies and the standard envelope, and report potential leaks with fixed failure messages.

    Assertion rewriting does not print private configuration content again.

    A normal result must contain exactly five booleans; a fault scenario may set only the named dependency to false
    while the other real checks must still succeed. Validate the existing HealthDTOEnvelope and forbid any extra
    unexpected field. The cache header stays no-store so proxies do not persist runtime state. Sensitive items are
    compared only inside the test process; on a leak, emit fixed diagnostics without putting the discovered private
    address, path, or password into the failure log.

    The top level allows only data and requestId, preventing a new unexpected diagnostic key from bypassing checks'
    exact-equality assertion. The status code and data.status are compared together, preventing a change to JSON text
    that still lets a load balancer judge a faulty instance as successful. Schema validation constrains field types, and
    full dictionary equality also constrains field count and each probe's independent value. Checking the entire DSN
    string covers the full connection address; extracting the password separately covers leaks where the driver returns
    only a password fragment. The FILE root path is checked separately because filesystem exceptions usually do not
    carry the database DSN or encryption keys. Both synthetic keys also participate in comparison, preventing the
    response from serializing Settings secret fields incorrectly. Private values are not operands of assert, so pytest
    expression expansion cannot echo a secret again after detecting a leak. This does not check service logs or raw
    traces; no leak in the HTTP body cannot be inferred to mean all evidence channels are safe. Screen the raw body and
    response headers before parsing, and keys and values after decoding; schema validation and request-id assertions
    both run after the two screenings. When field layout is unknown or multiple rules are violated at once, a fixed
    message must still take priority, and a schema error must not be allowed to disclose extra fields first.
    """
    payload = health_payload(response, config, markers)
    checks = dict.fromkeys(("database", "mysqlVersion", "schema", "static", "storage"), True)
    if failed:
        checks[failed] = False
    assert response.status_code == (503 if failed else 200)
    validation.validate_api("HealthDTOEnvelope", payload)
    assert set(payload) == {"data", "requestId"}
    assert payload["data"] == {
        "status": "degraded" if failed else "ok",
        "checks": checks,
    }


async def assert_legacy_ready(
    context: ReadinessSite, ready: bool, markers: tuple[str, ...] = ()
) -> None:
    """Legacy readiness keeps separate success and error envelopes.

    Screen injected markers and private configuration first, then verify request-id correlation and
    the complete body.
    """
    response = await context["client"].get("/api/v1/health/ready")
    payload = health_payload(response, context["config"], markers)
    request_id = response.headers["x-request-id"]
    if ready:
        assert response.status_code == 200
        validation.validate_api("ReadinessDTOEnvelope", payload)
        assert payload == {"data": {"ready": True}, "requestId": request_id}
    else:
        assert response.status_code == 500
        validation.validate_api("ErrorEnvelope", payload)
        assert payload == {
            "code": "READINESS_UNAVAILABLE",
            "message": "Readiness check failed",
            "details": {},
            "requestId": request_id,
        }


async def assert_live_aliases(context: ReadinessSite, markers: tuple[str, ...]) -> None:
    """When a dependency fault is already active, both liveness entry points still return their exact envelopes.

    Preventing a shared status code from masking legacy-client regressions.
    """
    for path, schema, data in (
        ("/health/live", "HealthDTOEnvelope", {"status": "ok", "checks": {"process": True}}),
        ("/api/v1/health/live", "LivenessDTOEnvelope", {"alive": True}),
    ):
        response = await context["client"].get(path)
        payload = health_payload(response, context["config"], markers)
        assert response.status_code == 200
        validation.validate_api(schema, payload)
        assert payload == {"data": data, "requestId": response.headers["x-request-id"]}

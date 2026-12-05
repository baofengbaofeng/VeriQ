"""Real ASGI behavior of Django control-plane routes and the current OpenAPI."""

import asyncio
from collections import defaultdict
from contextlib import nullcontext
import re
import subprocess
import sys
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from django.db import OperationalError
from django.urls import re_path, resolve

from srv.config.asgi import make_asgi_app
from srv.persistence.db import Database
from srv.transport.control_limits import MAX_HTTP_BODY_BYTES
from srv.config.settings import Settings
from srv.transport.stream_transport import NativeStreamResponse
from srv.core.validation import api_document


@pytest.fixture
async def control():
    settings = Settings(
        database_url="mysql://test:test@localhost/veriq_test?connect_timeout=2",
        public_url="http://veriq.test",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
    )
    database = Database(settings)
    app = make_asgi_app(settings, database)
    try:
        yield app
    finally:
        await app.close()
        await database.close()


async def test_django_resolves_all_live_contract_methods(control):
    for path, operations in api_document()["paths"].items():
        example = re.sub(
            r"\{\w+\}",
            "00000000-0000-4000-8000-000000000001",
            path.replace("{sha256}", "a" * 64)
            .replace("{secretRef}", "sample")
            .replace("{number}", "1"),
        )
        match = resolve(example, urlconf=control.urlconf)
        assert match.func.methods == frozenset(operation.upper() for operation in operations), path
        assert match.func.native_methods == match.func.methods, path


def test_production_entrypoints_import_before_django_setup():
    """Fresh serve and serve-mcp processes import their entry modules before the ORM is initialized."""
    result = subprocess.run(
        [sys.executable, "-c", "import srv.config.asgi; import srv.mcp_api.http"],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert result.returncode == 0, result.stderr


async def test_django_live_probe_not_found_and_method_errors(control):
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=control), base_url="http://veriq.test"
    ) as client:
        live = await client.get("/health/live")
        assert live.status_code == 200
        assert live.json()["requestId"] == live.headers["x-request-id"]
        missing = await client.get("/api/v1/unregistered")
        assert (missing.status_code, missing.json()["code"]) == (404, "NOT_FOUND")
        denied = await client.post("/health/live")
        assert (denied.status_code, denied.json()["code"]) == (405, "METHOD_NOT_ALLOWED")


async def test_django_keeps_wire_path_and_audits_oversize_requests(control, monkeypatch):
    """Reject before parsing the body and record a fixed action name.

    Neither employee nor workspace claimed by the request can enter the event.
    """
    events = []

    async def record(db, event):
        events.append(event)

    monkeypatch.setattr("srv.config.asgi.record_operation_audit", record, raising=False)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=control), base_url="http://veriq.test"
    ) as client:
        assert (await client.get("/health/%6cive")).status_code == 404
        outcome = await client.post("/api/v1/setup", content=b"a" * (MAX_HTTP_BODY_BYTES + 1))
        assert (outcome.status_code, outcome.json()["code"]) == (413, "BODY_TOO_LARGE")
    (event,) = events
    assert (event.request_id, event.action) == (
        outcome.headers["X-Request-Id"],
        "http.anonymous.413.post.setup",
    )
    assert event.actor_id is None and event.workspace_id is None


async def test_django_stream_client_disconnect_releases_handler(control):
    disconnected = asyncio.Event()
    handler_released = asyncio.Event()
    outcomes = []

    async def frames():
        yield b"data: ready\n\n"
        await asyncio.Future()

    async def stream(_request):
        async def audit(status):
            outcomes.append(status)

        response = NativeStreamResponse(frames(), handler_released.set)
        response.audit = audit
        return response

    stream.body_limit = lambda _: MAX_HTTP_BODY_BYTES
    control.urlconf.urlpatterns.insert(0, re_path(r"^fixture-stream\Z", stream))
    initial = True

    async def receive():
        nonlocal initial
        if initial:
            initial = False
            return {"type": "http.request", "body": b""}
        await disconnected.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        if message.get("body") == b"data: ready\n\n":
            disconnected.set()

    scope = {
        "type": "http",
        "http_version": "1.1",
        "method": "GET",
        "path": "/fixture-stream",
        "raw_path": b"/fixture-stream",
        "query_string": b"",
        "headers": [(b"host", b"veriq.test")],
        "scheme": "http",
    }
    async with asyncio.timeout(2):
        await control(scope, receive, send)
        await handler_released.wait()
    assert outcomes == [499]


@pytest.mark.parametrize("server_failure", [True, False])
async def test_report_stream_audits_poll_failure_after_first_frame(
    control, monkeypatch, caplog, server_failure
):
    """Keep already-written frames on the native report route.

    Observe the actual audits for server failure and permission termination respectively.
    """
    from srv.transport import native_control
    from srv.reports import report_stream_drf
    from srv.accounts.models import EmployeeRow
    from srv.core.problem import Problem

    person, workspace, run = (str(uuid4()) for _ in range(3))
    employee = EmployeeRow(business_id=person)
    first_frame = "event: header\ndata: {}\n\n"
    events = []
    body_messages = []
    failures = []

    def authenticate(_authenticator, request):
        native_control.bind_native_employee(native_control.native_state(request), person)
        return employee, None

    def poll(request, _config, workspace_id, _run, _positions, previous, _cursor, _header):
        if previous is None:
            native_control.native_state(request).workspace = workspace_id
            return object(), first_frame
        if server_failure:
            raise OperationalError("private-sql-marker")
        raise Problem(403, "WORKSPACE_FORBIDDEN", "private-authorization-marker")

    async def record(_database, event):
        events.append(event)

    async def observe_transport(scope, receive, send):
        async def observe(message):
            if message["type"] == "http.response.body":
                body_messages.append(message)
            await send(message)

        try:
            await control(scope, receive, observe)
        except Exception as error:
            failures.append(error)
            raise

    monkeypatch.setattr(report_stream_drf._ReportStream, "database_required", False)
    monkeypatch.setattr(native_control.EmployeeAuthentication, "authenticate", authenticate)
    monkeypatch.setattr(report_stream_drf, "_poll", poll)
    monkeypatch.setattr(
        report_stream_drf, "transaction", SimpleNamespace(atomic=lambda **_: nullcontext())
    )
    monkeypatch.setattr(
        report_stream_drf, "connections", defaultdict(lambda: SimpleNamespace(close=lambda: None))
    )
    monkeypatch.setattr(native_control, "record_operation_audit", record)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=observe_transport, raise_app_exceptions=False),
        base_url="http://veriq.test",
        cookies={"_xsrf": "a" * 32},
        headers={"Origin": "http://veriq.test", "X-CSRF-Token": "a" * 32},
    ) as client:
        response = await client.post(
            f"/api/v1/workspaces/{workspace}/runs/{run}/events/stream",
            json={"projection": "header"},
        )
    assert response.status_code == 200
    assert response.headers["Content-Type"] == "text/event-stream"
    expected = first_frame
    if not server_failure:
        expected += 'event: authorization\ndata: {"code": "WORKSPACE_FORBIDDEN"}\n\n'
    assert response.text == expected
    assert body_messages[-1].get("more_body", False) is server_failure
    (event,) = events
    assert (event.request_id, event.actor_id, event.workspace_id) == (
        response.headers["X-Request-Id"],
        person,
        workspace,
    )
    status = 500 if server_failure else 403
    assert event.action == f"http.cookie.{status}.post.report-stream"
    assert "private-" not in caplog.text
    if server_failure:
        (error,) = failures
        assert error.__suppress_context__ and "private-" not in str(error)
        (diagnostic,) = (
            record.veriq_fields
            for record in caplog.records
            if record.getMessage() == "request.error"
        )
        assert (diagnostic["error_type"], diagnostic["request_id"]) == (
            "OperationalError",
            event.request_id,
        )
    else:
        assert not failures

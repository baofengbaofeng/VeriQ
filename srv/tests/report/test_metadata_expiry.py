"""Read online reports through real employee sessions and observe metadata expiry.

Covering error responses before the first frame and streaming authorization events after it. The scenarios use only
synthetic execution events and uploaded bytes; report retention and raw-artifact access rules are verified separately.
"""

import asyncio
import dataclasses
import json
import pathlib
import tempfile
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any, cast

import httpx
import jsonschema
import pytest

from response_guard_fixture import FixtureGuard as _FixtureGuard, _PRIVATE, _RAW_TRACE, _read_json

import test_completion_mysql
import test_lease_mysql
from employee_fixture import login, setup, workspace as create_workspace
from execution_fixture import device as create_device
from srv.execution.models import AttemptRow, CaseExecutionRow, JobRow
from srv.operations.models import AuditRow
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.persistence.optional_values import ABSENT_TIME
from srv.reports.models import ArtifactRow, AttemptUploadRow
from srv.workspaces.models import MemberRow
from srv.core import clock, token_digest
from srv.core import validation

Site = tuple[httpx.AsyncClient, Database]

_WAIT = 10
_EXPIRY_MESSAGES = {
    "REPORT_EXPIRED": "Report metadata retention has expired",
    "ARTIFACT_EXPIRED": "Evidence retention has expired",
}

# The legacy helpers use dynamic types; keep their original creation and transport behavior and only
# annotate verified parameters and return values at call sites for static checking.
_queue_jobs = cast(
    Callable[[httpx.AsyncClient, Database, str, int], Awaitable[list[str]]],
    test_lease_mysql.queued_browser_jobs,
)
_device_auth = cast(Callable[[dict[str, Any]], dict[str, str]], test_lease_mysql.auth)
_claim_body = cast(Callable[[dict[str, Any]], dict[str, Any]], test_lease_mysql.claim_body)
_upload = cast(
    Callable[[httpx.AsyncClient, dict[str, Any], dict[str, Any], bytes, str, str], Awaitable[str]],
    test_completion_mysql.upload,
)


@dataclasses.dataclass(frozen=True)
class _OnlineRun:
    """The online read fixture stores the same employee client and current run identifier.

    Device credentials and claim proof do not enter the fixture's failure representation.
    """

    site: Site
    workspace_id: str
    run_id: str
    case_id: str
    credential: dict[str, Any] = dataclasses.field(repr=False)
    claim: dict[str, Any] = dataclasses.field(repr=False)
    guard: _FixtureGuard = dataclasses.field(repr=False)

    @property
    def client(self) -> httpx.AsyncClient:
        """Reuse the same client registered with the response guard for seeding and report reads.

        Subsequent session assertions continue to check the original login identity.
        """
        return self.site[0]

    @property
    def database(self) -> Database:
        """Expiry and revocation transactions reuse the database connection from the independent test site.

        This retains the original fixture's table whitelist and migration protection.
        """
        return self.site[1]

    @property
    def alias(self) -> str:
        """Make direct reads and the current HTTP site use the same installation database.

        Test writes still commit within explicit short transactions.
        """
        return orm_alias(self.database.settings)

    @property
    def attempt_id(self) -> str:
        """Read the Attempt identifier from a claim receipt already validated by contract.

        This avoids duplicate storage and accidental mixing with identifiers from another dispatch.
        """
        return cast(str, self.claim["attemptId"])

    @property
    def run_url(self) -> str:
        """The run path carries the original Workspace scope.

        Reports, display, and live streams read that run under this common prefix.
        """
        return f"/api/v1/workspaces/{self.workspace_id}/runs/{self.run_id}"

    @property
    def attempt_url(self) -> str:
        """The independent Attempt path serves history and both evidence entry points.

        These reads verify ownership directly under the current Workspace.
        """
        return f"/api/v1/workspaces/{self.workspace_id}/attempts/{self.attempt_id}"


def _validate(schema: str, value: Any) -> None:
    """Still validate responses against the full public schema, suppressing validator instance content only on failure.

    Unknown values do not enter logs.
    """
    try:
        validation.validate_api(schema, value)
    except jsonschema.ValidationError:
        raise pytest.fail.Exception(
            "Response did not match the public schema", pytrace=False
        ) from None


def _json(
    response: httpx.Response, schema: str, status: int = 200, *, message: str | None = None
) -> dict[str, Any]:
    """The response hook scans private values first, then checks public status and envelope.

    Expiry messages reject old projections with fixed diagnostics before schema validation.
    """
    assert response.status_code == status
    assert response.headers["content-type"].startswith("application/json")
    assert response.headers["cache-control"] == "no-store"
    body = _read_json(response)
    if message is not None and body.get("message") != message:
        pytest.fail("Expiry response message differs from the public contract", pytrace=False)
    _validate(schema, body)
    if not body["requestId"] or body["requestId"] != response.headers["x-request-id"]:
        pytest.fail("Response request ID does not match its header", pytrace=False)
    return body


def _error(response: httpx.Response, status: int, code: str) -> None:
    """Report expiry and out-of-scope rejection must return only the standard error envelope.

    Even error details must not carry old display, event, or evidence metadata.
    """
    body = _json(response, "ErrorEnvelope", status, message=_EXPIRY_MESSAGES.get(code))
    if body["code"] != code:
        pytest.fail("Error response code differs from the public contract", pytrace=False)
    if body["details"] != {}:
        pytest.fail("Error response details must be empty", pytrace=False)


def _synthetic_error(message: str, code: str = "REPORT_EXPIRED") -> httpx.Response:
    """Use synthetic errors to isolate the test's own diagnostic path.

    Employee requests carry no lease or device token previously issued by the device protocol.
    """
    return httpx.Response(
        410,
        json={"code": code, "message": message, "details": {}, "requestId": "request"},
        headers={"Cache-Control": "no-store", "X-Request-Id": "request"},
        request=httpx.Request("GET", "https://veriq.invalid/report"),
    )


@pytest.mark.parametrize(
    ("path", "field", "credential"),
    (
        ("/api/v1/runtime/enrollments/poll", "deviceToken", "synthetic-fixture-device-token"),
        ("/api/v1/runtime/jobs/claim", "leaseToken", "synthetic-fixture-lease-token"),
    ),
    ids=("device", "lease"),
)
async def test_known_fixture_credentials_are_rejected_before_diagnostics(
    path: str, field: str, credential: str
) -> None:
    """When an employee response carries device or lease credentials.

    Even a compliant error envelope must fail safely before schema validation and assertion comparison.
    """
    guard = _FixtureGuard()
    request = httpx.Request("POST", f"https://veriq.invalid{path}")
    issued = httpx.Response(200, json={"data": {field: credential}}, request=request)
    await guard.buffered(issued)
    response = _synthetic_error(credential)
    with pytest.raises(pytest.fail.Exception, match="Response exposed private fixture data"):
        await guard.buffered(response)
    with pytest.raises(pytest.fail.Exception, match="Response exposed private fixture data"):
        guard.check(credential, response.request)

    repeated = httpx.Response(
        200, json={"data": {field: credential}, "unexpected": credential}, request=request
    )
    with pytest.raises(pytest.fail.Exception, match="Response exposed private fixture data"):
        await guard.buffered(repeated)


async def test_first_login_cookie_is_guarded_before_diagnostics() -> None:
    """If the synthetic session value issued at first login also appears in the body, the guard must reject safely.

    After normal issuance it must protect employee reads as well.
    """
    cookie = "synthetic-fixture-first-session"
    request = httpx.Request("POST", "https://veriq.invalid/api/v1/auth/login")
    headers = {"Set-Cookie": f"veriq_session={cookie}; Path=/; HttpOnly"}
    body = {"data": {"csrfToken": "synthetic-fixture-first-csrf"}}
    repeated = httpx.Response(
        200, json={**body, "unexpected": cookie}, headers=headers, request=request
    )
    with pytest.raises(pytest.fail.Exception) as failure:
        await _FixtureGuard().buffered(repeated)
    if str(failure.value) != "Response exposed private fixture data":
        pytest.fail("Fixture guard diagnostic did not match the fixed message", pytrace=False)

    guard = _FixtureGuard()
    issued = httpx.Response(200, json=body, headers=headers, request=request)
    original = issued.content, issued.headers.raw
    await guard.buffered(issued)
    if (issued.content, issued.headers.raw) != original:
        pytest.fail("Fixture guard changed the original login response bytes", pytrace=False)

    response = _synthetic_error(cookie)
    with pytest.raises(pytest.fail.Exception, match="^Response exposed private fixture data$"):
        await guard.buffered(response)
    stream = httpx.Response(200, text=f"event: report\ndata: {cookie}\n\n")
    with pytest.raises(pytest.fail.Exception, match="^Response exposed private fixture data$"):
        await _frame(stream.aiter_lines(), response.request, guard)


@pytest.mark.parametrize("code", ("REPORT_EXPIRED", "ARTIFACT_EXPIRED"))
def test_expiry_messages_cannot_expose_old_metadata(code: str) -> None:
    """An error message with correct structure still must not echo a previously projected synthetic hash.

    Failure diagnostics must use fixed text without the original message.
    """
    response = _synthetic_error("Old projection synthetic-fixture-projection-hash", code)
    with pytest.raises(pytest.fail.Exception, match="Expiry response message differs"):
        _error(response, 410, code)


async def test_failed_workspace_fixture_keeps_body_out_of_diagnostics() -> None:
    """The fixture's real-state check uses fixed information on the synthetic failure path.

    It remains private even if a server fault body contains unknown values.
    """
    transport = httpx.MockTransport(
        lambda request: httpx.Response(409, text="synthetic-fixture-helper-body", request=request)
    )
    async with httpx.AsyncClient(
        base_url="https://veriq.invalid",
        transport=transport,
        event_hooks={"response": [_FixtureGuard().buffered]},
    ) as client:
        with pytest.raises(pytest.fail.Exception, match="Fixture HTTP request returned"):
            await create_workspace(client, "alpha")


async def _record_events(run: _OnlineRun, proof: dict[str, Any], headers: dict[str, str]) -> None:
    """Use the real device event endpoint to write two consecutive events.

    The private log marker checks the read boundary of history and live streams.
    """
    envelope = {
        "schemaVersion": "1.0",
        "attemptId": run.attempt_id,
        "timestamp": clock.stamp(clock.now()),
    }
    events = [
        {
            **envelope,
            "sequence": 1,
            "type": "ATTEMPT_STARTED",
            "payload": {"engineVersion": "0.1.0", "sourceHash": "0" * 64},
        },
        {
            **envelope,
            "sequence": 2,
            "type": "LOG",
            "payload": {"level": "INFO", "message": _PRIVATE},
        },
    ]
    response = await run.client.post(
        f"/api/v1/runtime/attempts/{run.attempt_id}/events",
        json={**proof, "events": events},
        headers=headers,
    )
    _json(response, "EventBatchDTOEnvelope")


@pytest.fixture(name="active_run")
async def _active_run(site: Site) -> _OnlineRun:
    """Reuse the real service with migration guards and the small queue fixture.

    Complete enrollment, claim, and activation with employee and device identities respectively.
    """
    client, database = site
    guard = _FixtureGuard()
    client.event_hooks["response"][:] = [guard.buffered]
    assert (await setup(client)).status_code == 201
    assert (await login(client)).status_code == 200
    workspace_id = await create_workspace(client, "alpha")
    (job_id,) = await _queue_jobs(client, database, workspace_id, 1)
    credential = await create_device(client, workspace_id)
    headers = _device_auth(credential)
    claim = _json(
        await client.post(
            "/api/v1/runtime/jobs/claim",
            headers=headers,
            json=_claim_body(credential),
        ),
        "ClaimDTOEnvelope",
    )["data"]
    attempt_id = claim["attemptId"]
    proof = {key: claim[key] for key in ("leaseToken", "fencingToken")}
    activation = await client.post(
        f"/api/v1/runtime/attempts/{attempt_id}/activate", json=proof, headers=headers
    )
    _json(activation, "ActivationDTOEnvelope")
    alias = orm_alias(database.settings)
    job = await run_orm_transaction(
        alias,
        lambda: JobRow.objects.using(alias).get(workspace_id=workspace_id, business_id=job_id),
    )
    assert job.has_run_id and job.has_case_execution_id
    assert job.active_attempt_id == attempt_id
    run = _OnlineRun(
        site, workspace_id, job.run_id, job.case_execution_id, credential, claim, guard
    )
    await _record_events(run, proof, headers)
    return run


@pytest.fixture(name="uploaded_trace")
async def _uploaded_trace(
    active_run: _OnlineRun, monkeypatch: pytest.MonkeyPatch, tmp_path: pathlib.Path
) -> AsyncIterator[AttemptUploadRow]:
    """Use the real file backend at a process-private temporary path.

    Retain restricted-artifact reads and content verification, and clean up bytes after the test.
    """
    run = active_run
    with tempfile.TemporaryDirectory(dir=tmp_path) as directory, monkeypatch.context() as scoped:
        scoped.chdir(directory)
        digest = await _upload(
            run.client, run.credential, run.claim, _RAW_TRACE, "trace.zip", "TRACE"
        )
        alias = run.alias

        def read_upload():
            upload = AttemptUploadRow.objects.using(alias).get(
                workspace_id=run.workspace_id,
                attempt_id=run.attempt_id,
                sha256=digest,
            )
            artifact = ArtifactRow.objects.using(alias).get(
                workspace_id=run.workspace_id, sha256=digest
            )
            return upload, artifact

        upload, artifact = await run_orm_transaction(alias, read_upload)
        assert upload.complete
        assert artifact.storage_backend == "FILE"
        yield upload


async def _expire_attempt(run: _OnlineRun) -> None:
    """The independent transaction writes only the Attempt's retention fact.

    Raw events and artifacts remain so read paths decide rejection themselves.
    """
    alias = run.alias

    def expire():
        attempt = AttemptRow.objects.using(alias).get(
            workspace_id=run.workspace_id, business_id=run.attempt_id
        )
        attempt.facts = {**attempt.facts, "metadataExpiredAt": clock.stamp(clock.now())}
        attempt.save(using=alias, update_fields=["facts"])

    await run_orm_transaction(alias, expire, lock_installation=True)


async def _account(client: httpx.AsyncClient) -> dict[str, Any]:
    """Verify the current employee session through the ordinary account endpoint.

    Read the user identifier and system-administrator flag to judge authorization and retention
    independence.
    """
    response = await client.get("/api/v1/account")
    return cast(dict[str, Any], _json(response, "AdminUserDTOEnvelope")["data"])


def _session_digest(client: httpx.AsyncClient) -> str:
    """Compare only the digest of the employee session cookie.

    The raw value enters neither assertion differences nor failure logs exposed by the test fixture.
    """
    cookie = client.cookies.get("veriq_session")
    if not cookie:
        pytest.fail("Employee session cookie is missing", pytrace=False)
    return token_digest.digest(cookie)


async def _other_report(run: _OnlineRun) -> str:
    """Create an independent valid run with the same employee in another authorized space.

    Later report reads after the expiry response are then observable.
    """
    workspace_id = await create_workspace(run.client, "still-visible")
    (job_id,) = await _queue_jobs(run.client, run.database, workspace_id, 1)
    alias = run.alias
    job = await run_orm_transaction(
        alias,
        lambda: JobRow.objects.using(alias).get(workspace_id=workspace_id, business_id=job_id),
    )
    assert job.has_run_id
    return f"/api/v1/workspaces/{workspace_id}/runs/{job.run_id}/report"


async def _assert_session(
    run: _OnlineRun, actor: str, session_digest: str, other_report: str
) -> None:
    """Keep using the original employee client to read the account and a valid report in another space.

    This prevents domain expiry from being interpreted as the whole login session failing.
    """
    assert _session_digest(run.client) == session_digest
    assert (await _account(run.client))["id"] == actor
    report = _json(await run.client.get(other_report), "RunReportDTOEnvelope")["data"]
    assert report["run"]["id"] == other_report.split("/")[-2]
    assert report["run"]["state"] == "QUEUED"
    assert _session_digest(run.client) == session_digest


def _assert_events(events: list[dict[str, Any]], run: _OnlineRun) -> None:
    """The first read must truly include the two events submitted by the device.

    The log retains its event position but private content must not enter the report projection.
    """
    for event in events:
        _validate("ReportEventDTO", event)
    assert [(event["sequence"], event["type"], event["attemptId"]) for event in events] == [
        (1, "ATTEMPT_STARTED", run.attempt_id),
        (2, "LOG", run.attempt_id),
    ]
    assert events[1]["payload"] == {"withheld": True}


async def _frame(
    lines: AsyncIterator[str], request: httpx.Request, guard: _FixtureGuard
) -> dict[str, str]:
    """Read one real stream event terminated by a blank line, guarding private data line by line.

    Skip keepalive comments while retaining a verifiable raw event name.
    """
    frame: dict[str, str] = {}
    async for line in lines:
        guard.check(line, request)
        if not line:
            if frame:
                return frame
        elif not line.startswith(":"):
            field, delimiter, value = line.partition(": ")
            assert delimiter and field in ("id", "event", "data") and field not in frame
            frame[field] = value
    pytest.fail("Stream closed before the expected event", pytrace=False)


async def test_case_metadata_expiry_precedes_first_sse_frame(active_run: _OnlineRun) -> None:
    """The case's own retention marker closes the run report and pre-first-frame subscription.

    The original employee's existing access in another space is preserved.
    """
    run = active_run
    actor = (await _account(run.client))["id"]
    cookie_digest = _session_digest(run.client)
    other_report = await _other_report(run)
    report_path = run.run_url + "/report"
    before = _json(await run.client.get(report_path), "RunReportDTOEnvelope")["data"]
    assert before["run"]["id"] == run.run_id
    assert before["cases"][0]["id"] == run.case_id
    attempt = before["cases"][0]["attempts"][0]
    assert attempt["id"] == run.attempt_id and attempt["finishedAt"] is None
    alias = run.alias

    def expire_case():
        case = CaseExecutionRow.objects.using(alias).get(
            workspace_id=run.workspace_id, business_id=run.case_id
        )
        case.provenance = {**case.provenance, "metadataExpiredAt": clock.stamp(clock.now())}
        case.save(using=alias, update_fields=["provenance"])

    await run_orm_transaction(alias, expire_case, lock_installation=True)
    _error(await run.client.get(report_path), 410, "REPORT_EXPIRED")
    response = await run.client.post(run.run_url + "/events/stream", json={}, timeout=_WAIT)
    _error(response, 410, "REPORT_EXPIRED")
    assert "event: report" not in response.text
    await _assert_session(run, actor, cookie_digest, other_report)


async def test_attempt_metadata_expiry_hides_live_report_projections(
    active_run: _OnlineRun, uploaded_trace: AttemptUploadRow
) -> None:
    """History and the evidence list first return real events and upload metadata.

    They then consistently return the no-old-content error according to the Attempt's own marker.
    """
    run = active_run
    report_path = run.run_url + "/report"
    history_path = run.attempt_url + "/history"
    artifacts_path = run.attempt_url + "/artifacts"
    run_artifacts_path = report_path + "/artifacts"
    display_path = f"{run.run_url}/attempts/{run.attempt_id}/display"
    report = _json(await run.client.get(report_path), "RunReportDTOEnvelope")["data"]
    assert report["cases"][0]["attempts"][0]["id"] == run.attempt_id
    history = _json(await run.client.get(history_path), "ReportHistoryDTOEnvelope")["data"]
    _assert_events(history["items"], run)
    assert history["nextSequence"] == 2 and history["hasMore"] is False
    evidence = _json(await run.client.get(artifacts_path), "ReportArtifactsDTOEnvelope")["data"]
    assert evidence["items"] == [
        {
            "id": uploaded_trace.business_id,
            "attemptId": run.attempt_id,
            "sha256": uploaded_trace.sha256,
            "kind": "TRACE",
            "sensitivity": "CREDENTIAL_RESTRICTED",
            "sizeBytes": len(_RAW_TRACE),
            "state": "AVAILABLE",
        }
    ]
    matches = _json(
        await run.client.get(artifacts_path, params={"q": "trace", "page": 2, "size": 1}),
        "ReportArtifactsDTOEnvelope",
    )["data"]
    assert matches["total"] == 1 and matches["items"] == []
    run_evidence = _json(
        await run.client.get(
            run_artifacts_path, params={"caseExecutionId": run.case_id, "q": "TRACE"}
        ),
        "RunReportArtifactsEnvelope",
    )["data"]
    assert run_evidence["items"] == [
        {**evidence["items"][0], "caseExecutionId": run.case_id, "attemptNo": 1}
    ]
    _error(
        await run.client.get(run_artifacts_path, params={"caseExecutionId": "invalid"}),
        400,
        "INVALID_FILTER",
    )
    display = _json(await run.client.get(display_path), "ReportDisplayDTOEnvelope")["data"]
    assert display["metadataStatus"] == "ABSENT"
    await _expire_attempt(run)
    for path in (report_path, history_path, artifacts_path, run_artifacts_path, display_path):
        _error(await run.client.get(path), 410, "REPORT_EXPIRED")


async def test_open_stream_emits_expiry_and_closes(active_run: _OnlineRun) -> None:
    """Commit the retention marker only after a real report frame is delivered.

    The client then receives the expiry domain event and a clean stream end.
    """
    run = active_run
    actor = (await _account(run.client))["id"]
    cookie_digest = _session_digest(run.client)
    other_report = await _other_report(run)
    async with run.client.stream(
        "POST", run.run_url + "/events/stream", json={}, timeout=_WAIT
    ) as response:
        assert response.status_code == 200
        assert response.headers["content-type"] == "text/event-stream"
        assert response.headers["cache-control"] == "no-store"
        lines = response.aiter_lines()
        first = await asyncio.wait_for(_frame(lines, response.request, run.guard), _WAIT)
        assert first["event"] == "report" and first["id"]
        payload = json.loads(first["data"])
        _validate("RunReportDTO", payload["report"])
        assert payload["report"]["run"]["id"] == run.run_id
        _assert_events(payload["events"], run)
        await _expire_attempt(run)
        final = await asyncio.wait_for(_frame(lines, response.request, run.guard), _WAIT)
        assert final["event"] == "authorization" and "id" not in final
        assert json.loads(final["data"]) == {"code": "REPORT_EXPIRED"}
        if await asyncio.wait_for(anext(lines, None), _WAIT) is not None:
            pytest.fail("Stream continued after the expiry event", pytrace=False)
    await _assert_session(run, actor, cookie_digest, other_report)


async def test_expired_report_respects_workspace_authorization(active_run: _OnlineRun) -> None:
    """Administrators must also hold current membership in the target space.

    Cross-space references and membership revocation take precedence over report retention judgment.
    """
    run = active_run
    account = await _account(run.client)
    assert account["systemAdmin"] is True
    other = await create_workspace(run.client, "foreign")
    stream_path = run.run_url + "/events/stream"
    paths = (
        (run.run_url + "/report", "RUN_NOT_FOUND"),
        (f"{run.run_url}/attempts/{run.attempt_id}/display", "RUN_NOT_FOUND"),
        (run.attempt_url + "/history", "ATTEMPT_NOT_FOUND"),
        (run.attempt_url + "/artifacts", "ATTEMPT_NOT_FOUND"),
    )
    await _expire_attempt(run)
    for path, code in paths:
        _error(await run.client.get(path), 410, "REPORT_EXPIRED")
        foreign = path.replace(run.workspace_id, other, 1)
        _error(await run.client.get(foreign), 404, code)
    foreign_stream = stream_path.replace(run.workspace_id, other, 1)
    _error(await run.client.post(foreign_stream, json={}), 404, "RUN_NOT_FOUND")

    # First keep a revocation record, then remove the member row; both committed states must deny the
    # still-valid system-administrator session access to the original space.
    alias = run.alias
    members = MemberRow.objects.using(alias).filter(
        workspace_id=run.workspace_id, user_id=account["id"]
    )
    for absent in (False, True):
        if absent:
            await run_orm_transaction(alias, members.delete, lock_installation=True)
        else:
            await run_orm_transaction(
                alias, lambda: members.update(status="REMOVED"), lock_installation=True
            )
        for path, _code in paths:
            _error(await run.client.get(path), 403, "WORKSPACE_FORBIDDEN")
        _error(await run.client.post(stream_path, json={}), 403, "WORKSPACE_FORBIDDEN")


def _assert_download(response: httpx.Response, upload_id: str) -> None:
    """Compare synthetic raw bytes only on an authorized successful download.

    Also verify sandbox, attachment, no-cache, and no-sniff headers for isolated content.
    """
    assert response.status_code == 200
    if response.content != _RAW_TRACE:
        pytest.fail("Downloaded bytes differ from the synthetic fixture", pytrace=False)
    assert response.headers["content-type"] == "application/octet-stream"
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["content-security-policy"] == "sandbox; default-src 'none'"
    assert response.headers["content-disposition"] == f'attachment; filename="{upload_id}.bin"'
    assert response.headers["x-content-type-options"] == "nosniff"


async def test_raw_evidence_keeps_independent_acl_and_expiry(
    active_run: _OnlineRun, uploaded_trace: AttemptUploadRow
) -> None:
    """After metadata expiry, raw bytes still depend on environment management permission and the artifact's own expiry.

    Upload and storage rows are verified separately.
    """
    run = active_run
    actor = (await _account(run.client))["id"]
    path = f"{run.attempt_url}/artifacts/{uploaded_trace.business_id}"
    _assert_download(await run.client.get(path), uploaded_trace.business_id)
    await _expire_attempt(run)
    _error(await run.client.get(run.attempt_url + "/artifacts"), 410, "REPORT_EXPIRED")
    _assert_download(await run.client.get(path), uploaded_trace.business_id)
    alias = run.alias
    member = MemberRow.objects.using(alias).filter(workspace_id=run.workspace_id, user_id=actor)
    await run_orm_transaction(alias, lambda: member.update(role="EXECUTOR"), lock_installation=True)
    _error(await run.client.get(path), 403, "WORKSPACE_FORBIDDEN")

    # Restore environment management permission and commit the two raw-artifact expiry states one at a
    # time, each independently returning the raw-artifact retention error.
    def expire_evidence(expire_upload):
        upload = AttemptUploadRow.objects.using(alias).filter(
            workspace_id=run.workspace_id, business_id=uploaded_trace.business_id
        )
        artifact = ArtifactRow.objects.using(alias).filter(
            workspace_id=run.workspace_id, sha256=uploaded_trace.sha256
        )
        member.update(role="OWNER")
        upload.update(
            has_expired_at=expire_upload, expired_at=clock.now() if expire_upload else ABSENT_TIME
        )
        artifact.update(
            has_expired_at=not expire_upload,
            expired_at=ABSENT_TIME if expire_upload else clock.now(),
        )

    for expire_upload in (True, False):
        await run_orm_transaction(
            alias, lambda: expire_evidence(expire_upload), lock_installation=True
        )
        _error(await run.client.get(path), 410, "ARTIFACT_EXPIRED")


async def test_raw_evidence_reauthorizes_after_external_read(
    active_run: _OnlineRun,
    uploaded_trace: AttemptUploadRow,
    monkeypatch,
) -> None:
    """Commit a member permission change during an external file read.

    A production download must re-verify access before writing the success domain audit and sending bytes.
    """
    from srv.reports.services.artifact import FileArtifactStore

    run = active_run
    actor = (await _account(run.client))["id"]
    path = f"{run.attempt_url}/artifacts/{uploaded_trace.business_id}"
    finished_read = asyncio.Event()
    release_read = asyncio.Event()
    original = FileArtifactStore.read

    async def blocked_read(store, workspace, digest, size, incarnation=None):
        content = await original(store, workspace, digest, size, incarnation)
        finished_read.set()
        await release_read.wait()
        return content

    monkeypatch.setattr(FileArtifactStore, "read", blocked_read)
    alias = run.alias
    member = MemberRow.objects.using(alias).filter(workspace_id=run.workspace_id, user_id=actor)
    pending = asyncio.create_task(run.client.get(path))
    try:
        await asyncio.wait_for(finished_read.wait(), timeout=5)
        await run_orm_transaction(
            alias, lambda: member.update(role="EXECUTOR"), lock_installation=True
        )
    finally:
        release_read.set()
        response = await asyncio.wait_for(pending, timeout=5)
    _error(response, 403, "WORKSPACE_FORBIDDEN")

    def verify_audit():
        audits = AuditRow.objects.using(alias)
        audit = audits.get(business_id=response.headers["X-Request-Id"])
        assert audit.action == "http.cookie.403.get.report-artifact"
        assert audit.workspace_id == run.workspace_id and audit.actor_id == actor
        assert not audits.filter(
            action="artifact.download", target_id=uploaded_trace.business_id
        ).exists()

    await run_orm_transaction(alias, verify_audit)

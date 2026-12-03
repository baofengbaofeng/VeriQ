"""Use a real compiled release, browser, and Runtime process to verify attempt cleanup, crash compensation.

Cancellation, and retry safety.
"""

import asyncio
import json
import os
import shutil
import signal
import subprocess
from pathlib import Path
import httpx
import pytest
from fake_upstream import json_response, listen_upstream
from runtime_fixture import (
    agent_once,
    guardian_diagnostics,
    runtime_browser_executable,
    server_compile_once,
)
from employee_fixture import login, setup, workspace
from execution_fixture import device
from test_publish import published
from srv.core.contracts import canonical_bytes
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from uuid import uuid4


@pytest.fixture(name="business")
async def business_service():
    facts = {
        "writes": 0,
        "reads": 0,
        "readonly_cookies": [],
        "prepare": [],
        "cleanup": [],
        "cookies": [],
        "fixtureIds": [],
        "hold_status": False,
        "echo_observed": asyncio.Event(),
        "echo_release": asyncio.Event(),
        "prepared": asyncio.Event(),
    }

    release_status = asyncio.Event()

    async def read(request, path):
        """Synthetic business reads record the current identity, Cookies, and loopback network requests.

        Independent events control the blocking window for browser preparation and cancellation.
        """
        if path == "identity":
            authorization = request.headers.get("Authorization")
            return json_response(
                {
                    "id": (
                        "fixture-service"
                        if authorization == "Bearer synthetic-fixture"
                        else "reader"
                    )
                }
            )
        if path == "verified" and (echo := request.url.params.get("echo")):
            facts["echo"] = echo
            if facts.get("echo_mode") == "fail":
                return httpx.Response(302, headers={"location": "/mismatch?seen=" + echo})
            if facts.get("echo_mode") == "hold":
                return httpx.Response(200, html="<div>" + echo + "</div><img src='/echo-hold'>")
            return httpx.Response(200, html=echo)
        if path == "echo-hold":
            facts["echo_observed"].set()
            await facts["echo_release"].wait()
            return httpx.Response(200)
        if path == "readonly-status":
            facts["reads"] += 1
            return json_response({"ok": facts["reads"] == 2})
        if path == "readonly":
            facts["readonly_cookies"].append(request.headers.get("Cookie", ""))
            return httpx.Response(
                200, html="Read only", headers={"set-cookie": "readonly_attempt=present; Path=/"}
            )
        if path == "status":
            if facts["hold_status"]:
                try:
                    await asyncio.wait_for(release_status.wait(), 30)
                except TimeoutError:
                    pass
            return json_response({"ok": len(facts["prepare"]) == 2})
        facts["cookies"].append(request.headers.get("Cookie", ""))
        return httpx.Response(
            200,
            html="<div veriq-id='name'>Ready</div>",
            headers={"set-cookie": f"attempt={len(facts['prepare'])}; Path=/"},
        )

    async def business(request):
        """Record each fixture prepare and cleanup request.

        After synthetic business has been written, use an empty response to simulate the service
        connection closing before sending a receipt.
        """
        path = request.url.path.removeprefix("/")
        if request.method == "GET":
            return await read(request, path)
        if request.method != "POST":
            return httpx.Response(405)
        if path == "write":
            facts["writes"] += 1
            return None
        body = json.loads(request.content)
        expected = f"{body['workspaceId']}:{body['caseExecutionId']}:{body['attemptNo']}"
        assert body["idempotencyKey"] == expected
        if path == "prepare":
            facts["prepare"].append(expected)
            facts["prepared"].set()
            fid = str(uuid4())
            facts["fixtureIds"].append(fid)
            return json_response(
                {
                    "fixtureId": fid,
                    "namespace": body["namespace"],
                    "variables": {},
                    "cleanupToken": "restricted-cleanup",
                }
            )
        facts["cleanup"].append(expected)
        return json_response({"status": "CLEANED"})

    async with listen_upstream(business) as origin:
        try:
            yield origin, facts
        finally:
            release_status.set()
            facts["echo_release"].set()


@pytest.mark.parametrize("failure", [False, True])
async def test_server_compiler_completion_and_sanitized_failure_then_agent_execution(
    site, tmp_path, failure, business
):
    """Both successful and failed server compilation should settle the publish job directly.

    The real agent produces execution and recovery evidence only for cases with a later successful publication.
    """
    from srv.execution.models import AttemptRow, JobRow, RunRow
    from srv.reports.artifact_orm import read_native_artifact
    from srv.resources.models import ValidationReceiptRow

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    catalog = await published(
        c,
        db,
        ws,
        "catalog",
        "ELEMENT_CATALOG",
        {
            "schemaVersion": "1.0",
            "elements": [{"key": "name", "locator": {"by": "veriqId", "value": "name"}}],
        },
    )
    fixture_id = await published(
        c,
        db,
        ws,
        "fixture",
        "FIXTURE",
        {
            "schemaVersion": "1.0",
            "prepare": {"method": "POST", "path": "/prepare"},
            "query": {"method": "GET", "path": "/query"},
            "cleanup": {"method": "POST", "path": "/cleanup"},
            "inputSchema": {"type": "object"},
            "outputSchema": {"type": "object"},
            "ttlSeconds": 60,
        },
    )
    doc = {
        "schemaVersion": "1.0",
        "caseKey": "case",
        "title": "Actual compiler",
        "kind": "READ",
        "roleKey": "reader",
        "catalogVersionId": catalog,
        "fixtureVersionId": fixture_id,
        "steps": (
            [{"id": "open", "action": "click", "target": "missing"}]
            if failure
            else [
                {"id": "open", "action": "goto", "path": "/"},
                {
                    "id": "status",
                    "action": "apiRequest",
                    "method": "GET",
                    "path": "/status",
                    "observers": [
                        {
                            "id": "response",
                            "method": "GET",
                            "path": "/status",
                            "window": {"mode": "UNTIL_ACTION_SETTLED", "quietMs": 0},
                        }
                    ],
                    "afterAssertions": [
                        {
                            "id": "ready",
                            "type": "responseField",
                            "source": "response:response",
                            "pointer": "/ok",
                            "operator": "equals",
                            "expected": True,
                            "severity": "BLOCK",
                            "expectedSource": "REQ-ready",
                        }
                    ],
                },
            ]
        ),
    }
    resource = await c.post(
        f"/api/v1/workspaces/{ws}/resources",
        json={
            "kind": "CASE",
            "key": "target",
            "name": "Target",
            "content": {"kind": "CASE", "document": doc},
        },
    )
    assert resource.status_code == 201, resource.text
    base = f"/api/v1/workspaces/{ws}/resources/{resource.json()['data']['id']}"
    preview = (await c.get(base + "/validation-preview")).json()["data"]
    queued = await c.post(
        base + "/validate",
        json={"revision": preview["revision"], "sourceHash": preview["sourceHash"]},
    )
    assert queued.status_code == 202, queued.text
    job_id = queued.json()["data"]["id"]
    alias = orm_alias(db.settings)
    jobs = JobRow.objects.using(alias).filter(workspace_id=ws)
    attempts_in_workspace = AttemptRow.objects.using(alias).filter(workspace_id=ws)
    runs = RunRow.objects.using(alias).filter(workspace_id=ws)

    def validation_source():
        job = jobs.get(business_id=job_id)
        return read_native_artifact(alias, ws, job.snapshot_hash).content

    source = await run_orm_transaction(alias, validation_source)
    source_path = tmp_path / "source.json"
    source_path.write_bytes(source)
    output = tmp_path / "build"
    process = await asyncio.create_subprocess_exec(
        "node",
        "--import",
        "../contracts/node_modules/tsx/dist/loader.mjs",
        "tests/queue-fixture.ts",
        str(source_path),
        str(output),
        *(["--expect-failure"] if failure else []),
        cwd="packages/runner-sdk",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await process.communicate()
    assert process.returncode == 0, stderr.decode()
    records = json.loads((output / "index.json").read_text())
    config = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    Path(config["approved_engine_inventory_path"]).write_bytes(
        canonical_bytes(records["inventory"])
    )
    release = tmp_path / "release"
    release.mkdir()
    (release / "inventory.json").write_bytes(canonical_bytes(records["inventory"]))
    for file in records["inventory"]["engines"][0]["files"]:
        target = release / file["path"]
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes((output / file["sha256"]).read_bytes())
    shutil.rmtree(output)
    await server_compile_once(db, release)

    def compilation_state():
        return (
            jobs.get(business_id=job_id),
            attempts_in_workspace.filter(job_id=job_id).exists(),
            ValidationReceiptRow.objects.using(alias)
            .filter(workspace_id=ws, job_id=job_id)
            .count(),
        )

    job, has_attempts, receipts = await run_orm_transaction(alias, compilation_state)
    assert not has_attempts
    assert job.state == "FINISHED"
    assert job.outcome == ("ERROR" if failure else "PASSED"), job.server_compile_result
    compilation_id = job.server_compilation_id
    assert compilation_id is not None
    assert receipts == (0 if failure else 1)
    job_path = f"/api/v1/workspaces/{ws}/jobs/{job_id}"
    if failure:
        result = (await c.get(job_path)).json()["data"]
        assert result["errorCode"] == "UNKNOWN_ELEMENT"
        assert result["diagnostics"][0]["code"] == "UNKNOWN_ELEMENT"
        assert "compiledBundleSha256" not in result
        assert (await c.get(job_path + "/validation-receipt")).status_code == 409

    else:
        receipt = (await c.get(job_path + "/validation-receipt")).json()["data"]
        assert receipt["serverCompilationId"] == compilation_id
        assert "attemptId" not in receipt and "runtimeId" not in receipt
        published_case = await c.post(
            base + "/publish",
            json={"revision": preview["revision"], "validationReceiptId": receipt["id"]},
        )
        assert published_case.status_code == 201, published_case.text
        d = await device(c, ws)
        base_runtime = f"/api/v1/workspaces/{ws}/runtimes/{d['runnerId']}"
        assert (
            await c.put(
                base_runtime + "/grants",
                json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
            )
        ).status_code == 200
        assert (
            await c.put(
                base_runtime + "/trust",
                json={"trustStatus": "MANAGED", "allowCredentialDelivery": True},
            )
        ).status_code == 200
        profile = tmp_path / "profile"
        profile.mkdir(mode=0o700)
        (profile / "device.json").write_text(
            json.dumps({"server": str(c.base_url).rstrip("/"), **d})
        )
        os.chmod(profile / "device.json", 0o600)
        origin, facts = business
        secrets = {}
        for ref in ["business", "fixture"]:
            secrets[ref] = (
                await c.post(
                    f"/api/v1/workspaces/{ws}/credentials",
                    json={
                        "secretRef": ref,
                        "value": {"token": "synthetic-" + ref},
                        "allowedIdentityIds": [
                            "reader" if ref == "business" else "fixture-service"
                        ],
                    },
                )
            ).json()["data"]["versionId"]
        adapter = (
            await c.post(
                f"/api/v1/workspaces/{ws}/auth-adapters",
                json={
                    "configuration": {
                        "kind": "HTTP_BEARER",
                        "identityPath": "/identity",
                        "identityPointer": "/id",
                    }
                },
            )
        ).json()["data"]["versionId"]

        def identity(ref):
            return {
                "authAdapterVersionId": adapter,
                "secretRef": ref,
                "secretVersionId": secrets[ref],
                "allowedIdentityIds": ["reader" if ref == "business" else "fixture-service"],
            }

        environment = await published(
            c,
            db,
            ws,
            "env",
            "ENVIRONMENT",
            {
                "schemaVersion": "1.0",
                "baseURL": origin,
                "apiBaseURL": origin,
                "fixtureBaseURL": origin,
                "allowedOrigins": [origin],
                "locale": "en",
                "timezone": "UTC",
                "roles": [{"roleKey": "reader", **identity("business")}],
                "fixtureIdentity": identity("fixture"),
            },
        )
        admitted = await c.post(
            f"/api/v1/workspaces/{ws}/runs",
            headers={"Idempotency-Key": str(uuid4())},
            json={
                "caseVersionIds": [published_case.json()["data"]["id"]],
                "environmentVersionId": environment,
                "roleKeys": ["reader"],
                "browsers": ["chromium"],
                "runtimeIds": [d["runnerId"]],
                "maxRetries": 1,
            },
        )
        assert admitted.status_code == 202, admitted.text
        for _ in range(2):
            await agent_once(profile, release)

        def execution_state(run_id):
            run = runs.get(business_id=run_id)
            job = jobs.get(run_id=run.business_id, has_run_id=True)
            attempts = list(
                attempts_in_workspace.filter(job_id=job.business_id).order_by("attempt_no")
            )
            return run, attempts

        run, attempts = await run_orm_transaction(
            alias, lambda: execution_state(admitted.json()["data"]["id"])
        )
        assert run.state == "FINISHED" and run.outcome == "UNSTABLE"
        assert [a.outcome for a in attempts] == ["FAILED", "PASSED"]
        assert all(a.capacity_state == "RELEASED" for a in attempts)
        assert len({a.snapshot_hash for a in attempts}) == 2
        assert len(set(facts["prepare"])) == 2
        assert len(set(facts["fixtureIds"])) == 2
        assert facts["cleanup"] == facts["prepare"]
        assert facts["cookies"] == ["", ""]

        # Submit another Run with the same published version, wait for the fixture-preparation event, confirm
        # it entered the second Attempt, then terminate the Worker process group.
        admitted = await c.post(
            f"/api/v1/workspaces/{ws}/runs",
            headers={"Idempotency-Key": str(uuid4())},
            json={
                "caseVersionIds": [published_case.json()["data"]["id"]],
                "environmentVersionId": environment,
                "roleKeys": ["reader"],
                "browsers": ["chromium"],
                "runtimeIds": [d["runnerId"]],
                "maxRetries": 1,
            },
        )
        assert admitted.status_code == 202, admitted.text
        await agent_once(profile, release)
        facts["hold_status"] = True
        facts["prepared"].clear()
        crashing = asyncio.create_task(agent_once(profile, release, expected_code=1))
        await asyncio.wait_for(facts["prepared"].wait(), 90)

        def crashed_snapshot():
            crashed_job = jobs.get(run_id=admitted.json()["data"]["id"], has_run_id=True)
            crashed = attempts_in_workspace.get(business_id=crashed_job.active_attempt_id)
            return crashed, json.loads(
                read_native_artifact(alias, ws, crashed.snapshot_hash).content
            )

        crashed, original = await run_orm_transaction(alias, crashed_snapshot)
        assert crashed.attempt_no == 2
        journal = json.loads(
            (profile / "agent/processes" / f"{crashed.business_id}.process.json").read_text()
        )
        assert journal["state"] == "RUNNING"
        assert journal["guardianPid"] != journal["pid"]
        assert os.getpgid(journal["pid"]) == journal["pid"]
        assert os.getpgid(journal["guardianPid"]) == journal["guardianPid"]
        attempt_journal = json.loads(
            (profile / "agent/attempts" / f"{crashed.business_id}.json").read_text()
        )
        pending_claim = json.loads((profile / "agent/claim-request.json").read_text())
        assert attempt_journal["claimRequestId"] == pending_claim["clientRequestId"]
        assert Path(f"/proc/{journal['pid']}/comm").read_bytes().strip() == b"veriq_runner"
        os.killpg(journal["pid"], signal.SIGKILL)
        await crashing
        stopped = await run_orm_transaction(
            alias, lambda: attempts_in_workspace.get(business_id=crashed.business_id)
        )
        assert stopped.capacity_state == "RELEASED", guardian_diagnostics(profile)
        facts["hold_status"] = False
        account = (
            await c.post(f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Compensation"})
        ).json()["data"]
        token = (
            await c.post(
                f"/api/v1/workspaces/{ws}/service-accounts/{account['id']}/tokens",
                json={"purpose": "MAINTENANCE", "operations": ["fixture-cleanups/reconcile"]},
            )
        ).json()["data"]["token"]
        compensation = await c.post(
            "/internal/v1/maintenance/fixture-cleanups/reconcile",
            headers={"Authorization": "Bearer " + token, "Idempotency-Key": str(uuid4())},
            json={"workspaceId": ws, "limit": 100},
        )
        assert compensation.status_code == 200, compensation.text
        assert compensation.json()["data"]["processedCount"] == 1

        def cleanup_snapshot():
            job = jobs.get(
                origin_attempt_id=crashed.business_id, has_origin_attempt_id=True, kind="CLEANUP"
            )
            return job, json.loads(read_native_artifact(alias, ws, job.snapshot_hash).content)

        cleanup_job, subject = await run_orm_transaction(alias, cleanup_snapshot)
        assert subject["attemptNo"] == 2
        assert secrets["business"] not in json.dumps(subject)
        assert subject["namespace"] == original["namespace"]
        assert subject["caseExecutionId"] == original["caseExecutionId"]
        assert subject["secretVersions"] == [
            {"secretRef": "fixture", "versionId": secrets["fixture"]}
        ]
        missing_browser = "/nonexistent/veriq-cleanup-must-not-launch-browser"
        await agent_once(
            profile,
            release,
            browser=missing_browser,
            expected_code=1,
            expected_error="DOCTOR_FAILED",
        )
        cleanup_jobs = jobs.filter(business_id=cleanup_job.business_id)
        cleanup_attempts = attempts_in_workspace.filter(job_id=cleanup_job.business_id)
        unclaimed, claimed = await run_orm_transaction(
            alias, lambda: (cleanup_jobs.get(), cleanup_attempts.exists())
        )
        assert unclaimed.state == "QUEUED" and unclaimed.active_attempt_id is None
        assert not claimed
        # First complete the capability check with the locked browser, then provide the nonexistent path only to
        # the actual execution supervisor, verifying the cleanup job does not launch a browser.
        await asyncio.to_thread(
            subprocess.run,
            [
                "node",
                "--import",
                "tsx",
                "tests/support/run-connected-attempt.ts",
                str(profile),
                str(release),
                await runtime_browser_executable(),
                "cleanup",
                missing_browser,
            ],
            cwd="runtime",
            check=True,
            timeout=100,
        )
        cleaned, cleanup_attempt = await run_orm_transaction(
            alias, lambda: (cleanup_jobs.get(), cleanup_attempts.get())
        )
        assert cleaned.state == "FINISHED" and cleaned.outcome == "PASSED"
        assert cleanup_attempt.runtime_id == d["runnerId"] and cleanup_attempt.outcome == "PASSED"
        assert facts["cleanup"][-1] == facts["prepare"][-1]
        assert facts["prepare"][-1].endswith(":2")
        # Delay the fixture status response, cancel the Run from the control plane after the preparation event,
        # then verify the final state is CANCELLED and the cleanup key matches the prepare request.
        facts["hold_status"] = True
        facts["prepared"].clear()
        cancelled = await c.post(
            f"/api/v1/workspaces/{ws}/runs",
            headers={"Idempotency-Key": str(uuid4())},
            json={
                "caseVersionIds": [published_case.json()["data"]["id"]],
                "environmentVersionId": environment,
                "roleKeys": ["reader"],
                "browsers": ["chromium"],
                "runtimeIds": [d["runnerId"]],
            },
        )
        assert cancelled.status_code == 202, cancelled.text
        cancelling = asyncio.create_task(agent_once(profile, release))
        await asyncio.wait_for(facts["prepared"].wait(), 90)
        response = await c.post(
            f"/api/v1/workspaces/{ws}/runs/{cancelled.json()['data']['id']}/cancel",
            json={"reason": "Physical Agent cancellation"},
        )
        assert response.status_code == 200, response.text
        await cancelling
        facts["hold_status"] = False
        run = await run_orm_transaction(
            alias, lambda: runs.get(business_id=cancelled.json()["data"]["id"])
        )
        assert run.state == "FINISHED" and run.outcome == "CANCELLED"
        assert facts["cleanup"][-1] == facts["prepare"][-1]

        # Compile and publish POST and GET cases without a data fixture, then run them with the same engine
        # release directory, comparing business observation and retry results.
        # A request that disconnects after writing is recorded as WRITE_POSSIBLE; a read-only branch is
        # recorded as READ_ONLY_OBSERVED.
        # Read-only retry uses a different snapshot, and neither page request carries a Cookie.
        for method in ["POST", "GET"]:
            retry_doc = {k: v for k, v in doc.items() if k != "fixtureVersionId"}
            retry_doc["caseKey"] = "no-fixture-" + method.lower()
            retry_doc["steps"] = (
                [{"id": "write", "action": "apiRequest", "method": "POST", "path": "/write"}]
                if method == "POST"
                else [
                    {"id": "open", "action": "goto", "path": "/readonly"},
                    {
                        **doc["steps"][1],
                        "path": "/readonly-status",
                        "observers": [
                            {**doc["steps"][1]["observers"][0], "path": "/readonly-status"}
                        ],
                    },
                ]
            )
            created = await c.post(
                f"/api/v1/workspaces/{ws}/resources",
                json={
                    "kind": "CASE",
                    "key": retry_doc["caseKey"],
                    "name": retry_doc["caseKey"],
                    "content": {"kind": "CASE", "document": retry_doc},
                },
            )
            assert created.status_code == 201, created.text
            retry_base = f"/api/v1/workspaces/{ws}/resources/{created.json()['data']['id']}"
            retry_preview = (await c.get(retry_base + "/validation-preview")).json()["data"]
            queued = await c.post(
                retry_base + "/validate",
                json={
                    "revision": retry_preview["revision"],
                    "sourceHash": retry_preview["sourceHash"],
                },
            )
            assert queued.status_code == 202, queued.text
            await server_compile_once(db, release)
            receipt = (
                await c.get(
                    f"/api/v1/workspaces/{ws}/jobs/{queued.json()['data']['id']}/validation-receipt"
                )
            ).json()["data"]
            approved = await c.post(
                retry_base + "/publish",
                json={
                    "revision": retry_preview["revision"],
                    "validationReceiptId": receipt["id"],
                },
            )
            assert approved.status_code == 201, approved.text
            admitted = await c.post(
                f"/api/v1/workspaces/{ws}/runs",
                headers={"Idempotency-Key": str(uuid4())},
                json={
                    "caseVersionIds": [approved.json()["data"]["id"]],
                    "environmentVersionId": environment,
                    "roleKeys": ["reader"],
                    "browsers": ["chromium"],
                    "runtimeIds": [d["runnerId"]],
                    "maxRetries": 1,
                },
            )
            assert admitted.status_code == 202, admitted.text
            await agent_once(profile, release)
            # Poll again and check Attempt counts; the GET case should have two attempts, while the POST case should
            # have one attempt and record only one business write.
            await agent_once(profile, release)
            run, attempts = await run_orm_transaction(
                alias, lambda: execution_state(admitted.json()["data"]["id"])
            )
            assert run.state == "FINISHED"
            assert run.outcome == ("FAILED" if method == "POST" else "UNSTABLE")
            assert len(attempts) == (1 if method == "POST" else 2)
            assert all(a.capacity_state == "RELEASED" for a in attempts)
            completions = [
                json.loads((profile / "agent/work" / a.business_id / "completion.json").read_text())
                for a in attempts
            ]
            assert all(item["cleanupStatus"] == "NOT_REQUIRED" for item in completions)
            if method == "POST":
                assert attempts[0].facts["retryReasonCode"] == "RETRY_SAFETY_UNCONFIRMED"
                assert completions[0]["retrySafety"] == "WRITE_POSSIBLE"
                assert facts["writes"] == 1
            else:
                assert all(item["retrySafety"] == "READ_ONLY_OBSERVED" for item in completions)
                assert len({a.snapshot_hash for a in attempts}) == 2
                assert facts["reads"] == 2
                assert facts["readonly_cookies"] == ["", ""]

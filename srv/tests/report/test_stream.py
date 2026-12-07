import asyncio
import json
from threading import Event
from uuid import uuid4

from django.db.backends.utils import CursorWrapper
import httpx
from employee_fixture import login, setup, workspace
from execution_fixture import device
from test_lease_mysql import auth, claim_body, queued_browser_jobs
from test_completion_mysql import upload
from srv.execution.models import JobRow
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.workspaces.models import MemberRow


async def event(lines):
    result = {}

    async def read():
        async for line in lines:
            if not line:
                if result:
                    return result
                continue
            if line.startswith("id: "):
                result["id"] = line[4:]
            if line.startswith("event: "):
                result["event"] = line[7:]
            if line.startswith("data: "):
                result["data"] = json.loads(line[6:])
        raise AssertionError("Stream ended before event")

    return await asyncio.wait_for(read(), 10)


async def test_sse_replays_once_and_closes_after_membership_revocation(site, monkeypatch):

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    jobs = await queued_browser_jobs(c, db, ws, 1)
    credential = await device(c, ws)
    claim = (
        await c.post(
            "/api/v1/runtime/jobs/claim", json=claim_body(credential), headers=auth(credential)
        )
    ).json()["data"]
    proof = {k: claim[k] for k in ["leaseToken", "fencingToken"]}
    endpoint = f"/api/v1/runtime/attempts/{claim['attemptId']}"
    assert (
        await c.post(endpoint + "/activate", json=proof, headers=auth(credential))
    ).status_code == 200
    events = [
        {
            "schemaVersion": "1.0",
            "attemptId": claim["attemptId"],
            "sequence": 1,
            "timestamp": "2026-11-11T12:00:00Z",
            "type": "ATTEMPT_STARTED",
            "payload": {"engineVersion": "0.1.0", "sourceHash": "0" * 64},
        }
    ]
    assert (
        await c.post(
            endpoint + "/events", json={**proof, "events": events}, headers=auth(credential)
        )
    ).status_code == 200
    assert (
        await c.post(
            endpoint + "/events", json={**proof, "events": events}, headers=auth(credential)
        )
    ).status_code == 200
    alias = orm_alias(db.settings)
    run_id = await run_orm_transaction(
        alias, lambda: JobRow.objects.using(alias).get(workspace_id=ws, business_id=jobs[0]).run_id
    )
    path = f"/api/v1/workspaces/{ws}/runs/{run_id}/events/stream"
    from srv.reports.services.report_stream import encode_cursor

    actor = (await c.get("/api/v1/account")).json()["data"]["id"]
    maximum = encode_cursor(
        "b" * 64,
        {"workspaceId": ws, "runId": run_id, "userId": actor},
        {str(uuid4()): 9007199254740991 for _ in range(2000)},
    )
    # Send a signed cursor at the interface capacity limit with an actual POST, verifying that execution
    # attempt positions not belonging to this run still trigger resynchronization.
    # Then send an oversized cursor body to verify the transport size limit returns 413.
    invalid = await c.post(path, json={"cursor": maximum})
    assert invalid.status_code == 400 and invalid.json()["code"] == "REPORT_RESYNC_REQUIRED"
    oversized = await c.post(path, json={"cursor": "x" * (256 * 1024)})
    assert oversized.status_code == 413
    async with httpx.AsyncClient(
        base_url=str(c.base_url), cookies=c.cookies, headers=c.headers, timeout=10
    ) as raw:
        async with raw.stream("POST", path, json={"projection": "header"}) as response:
            assert response.status_code == 200, await response.aread()
            header = await event(response.aiter_lines())
            assert header["event"] == "header" and "cases" not in header["data"]
            assert header["data"]["statistics"]["caseCount"] == 1
        async with raw.stream("POST", path, json={}) as response:
            assert response.status_code == 200
            first = await event(response.aiter_lines())
            assert len(first["data"]["events"]) == 1
            assert all(
                first["data"]["report"][k] == header["data"][k]
                for k in ("gateNow", "gateAtExecution", "statistics")
            )
            cursor = first["id"]
            disconnected_id = response.headers["X-Request-Id"]
        async with asyncio.timeout(5):
            while True:
                disconnected = await run_orm_transaction(
                    alias,
                    lambda: (
                        AuditRow.objects.using(alias).filter(business_id=disconnected_id).first()
                    ),
                )
                if disconnected:
                    assert disconnected.action == "http.cookie.499.post.report-stream"
                    assert disconnected.workspace_id == ws
                    break
                await asyncio.sleep(0.05)
        async with raw.stream("POST", path, json={"cursor": cursor}) as response:
            lines = response.aiter_lines()
            replay = await event(lines)
            assert replay["data"]["events"] == []
            # Idle rounds still validate membership and device; narrow-column probes must not read the full
            # Attempt (especially fencing/lease) or lock the installation row.
            statements = []
            acquired = asyncio.Event()
            release = Event()
            loop = asyncio.get_running_loop()

            def hold_installation_lock():
                loop.call_soon_threadsafe(acquired.set)
                assert release.wait(10)

            holder = asyncio.create_task(
                run_orm_transaction(alias, hold_installation_lock, lock_installation=True)
            )
            original = CursorWrapper.execute

            def capture(wrapper, statement, params=None):
                statements.append(statement.lower())
                return original(wrapper, statement, params)

            try:
                await asyncio.wait_for(acquired.wait(), 5)
                with monkeypatch.context() as patch:
                    patch.setattr(CursorWrapper, "execute", capture)
                    assert await asyncio.wait_for(anext(lines), 5) == ": keepalive"
            finally:
                release.set()
                await holder
            assert statements
            assert not any("for update" in sql or "lease_token_hash" in sql for sql in statements)
            await upload(c, credential, claim, b"report-only evidence", "trace.zip", "TRACE")
            evidence = await event(lines)
            assert evidence["event"] == "report" and evidence["data"]["events"] == []
            runtime = f"/api/v1/workspaces/{ws}/runtimes/{credential['runnerId']}"
            assert (
                await c.put(
                    runtime + "/grants",
                    json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
                )
            ).status_code == 200
            assert (
                await c.put(
                    runtime + "/trust",
                    json={"trustStatus": "MANAGED", "allowCredentialDelivery": False},
                )
            ).status_code == 200
            trust_update = await event(lines)
            assert trust_update["event"] == "report" and trust_update["data"]["events"] == []
            attempt = trust_update["data"]["report"]["cases"][0]["attempts"][0]
            assert attempt["provenance"]["trustStatus"] == "USER_REGISTERED"
            assert not attempt["gateNow"]["passed"]
            actor = (await c.get("/api/v1/account")).json()["data"]["id"]
            member = MemberRow.objects.using(alias).filter(workspace_id=ws, user_id=actor)
            await run_orm_transaction(
                alias, lambda: member.update(status="REMOVED"), lock_installation=True
            )
            revoked = await event(lines)
            assert revoked["event"] == "authorization"
            assert revoked["data"]["code"] == "WORKSPACE_FORBIDDEN"
        assert (await raw.post(path, json={"cursor": cursor})).status_code == 403

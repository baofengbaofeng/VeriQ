"""Verify claim scope, receipts, and same-identifier replay after disconnection with a real device and Django HTTP."""

import asyncio
from datetime import timedelta
from threading import Event
from uuid import uuid4

import httpx
from django.db.models.functions import Now
from control_fixture import bind_loopback_sockets, listen_control
from test_auth import login, setup
from test_lease_mysql import auth, claim_body, device, queued_browser_jobs
from test_workspace import workspace

from srv.config.asgi import ControlASGI

from srv.execution.models import AttemptRow, CapacityPoolRow, ClaimReceiptRow, ResourceLeaseRow
from srv.operations.models import AuditRow
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias
from srv.config.settings import Settings

PATH = "/api/v1/runtime/jobs/claim"


async def _scope(site):
    client, database = site
    await setup(client)
    await login(client)
    workspace_id = await workspace(client)
    credential = await device(client, workspace_id)
    return client, database, workspace_id, credential


async def test_native_claim_validates_device_scope_and_replays_empty_receipt(site):
    client, database, workspace_id, credential = await _scope(site)
    data = claim_body(credential)
    headers = auth(credential)
    no_device = await client.post(PATH, json=data)
    assert no_device.status_code == 401 and no_device.json()["code"] == "DEVICE_UNAUTHORIZED"
    foreign_origin = await client.post(
        PATH, json=data, headers={**headers, "Origin": "https://not-origin.example"}
    )
    assert foreign_origin.status_code == 403 and foreign_origin.json()["code"] == "ORIGIN_FORBIDDEN"
    foreign_runner = await client.post(
        PATH, json={**data, "runnerId": str(uuid4())}, headers=headers
    )
    assert foreign_runner.status_code == 403 and foreign_runner.json()["code"] == "DEVICE_MISMATCH"
    for _ in range(2):
        empty = await client.post(PATH, json=data, headers=headers)
        assert empty.status_code == 204 and empty.content == b"", empty.text
    alias = orm_alias(database.settings)
    receipt = await ClaimReceiptRow.objects.using(alias).aget()
    assert not receipt.has_attempt_id and receipt.workspace_id == workspace_id
    records = AuditRow.objects.using(alias).filter(
        actor_id=credential["runnerId"], workspace_id=workspace_id
    )
    actions = [action async for action in records.values_list("action", flat=True)]
    assert actions.count("http.device.204.post.claim") == 2
    assert actions.count("http.device.403.post.claim") == 1


async def test_native_claim_commits_after_client_disconnect_and_recovers_same_attempt(
    site, monkeypatch
):
    from srv.execution.claim_drf import JobClaim
    from srv.transport.native_control import native_state

    client, database, workspace_id, credential = await _scope(site)
    await queued_browser_jobs(client, database, workspace_id, 2)
    request = claim_body(credential)
    loop = asyncio.get_running_loop()
    claim_id = loop.create_future()
    disconnected = asyncio.Event()
    commit = Event()
    original_claim = JobClaim.post
    original_asgi = ControlASGI.__call__

    def indicate_claim(attempt_id, delivery_aborted):
        if not claim_id.done():
            claim_id.set_result((attempt_id, delivery_aborted))

    def pause_before_commit(view, http_request):
        result = original_claim(view, http_request)
        if not commit.is_set():
            delivery_aborted = native_state(http_request).disconnect
            assert delivery_aborted is not None
            loop.call_soon_threadsafe(indicate_claim, result.data["attemptId"], delivery_aborted)
            assert commit.wait(10)
        return result

    async def observe_disconnect(app, scope, receive, send):
        async def observe():
            message = await receive()
            if scope.get("path") == PATH and message["type"] == "http.disconnect":
                disconnected.set()
            return message

        await original_asgi(app, scope, observe, send)

    monkeypatch.setattr(JobClaim, "post", pause_before_commit)
    monkeypatch.setattr(ControlASGI, "__call__", observe_disconnect)
    async with httpx.AsyncClient(base_url=str(client.base_url), trust_env=False) as downstream:
        lost = asyncio.create_task(downstream.post(PATH, json=request, headers=auth(credential)))
        try:
            attempt_id, delivery_aborted = await asyncio.wait_for(claim_id, 10)
            lost.cancel()
            await asyncio.gather(lost, return_exceptions=True)
            await asyncio.wait_for(disconnected.wait(), 5)
            assert await asyncio.to_thread(delivery_aborted.wait, 5)
        finally:
            commit.set()
            if not lost.done():
                lost.cancel()
                await asyncio.gather(lost, return_exceptions=True)

    replay = await client.post(PATH, json=request, headers=auth(credential))
    assert replay.status_code == 200, replay.text
    assert replay.json()["data"]["attemptId"] == attempt_id
    assert replay.json()["data"]["fencingToken"] == 2
    alias = orm_alias(database.settings)
    attempt = await AttemptRow.objects.using(alias).aget()
    receipt = await ClaimReceiptRow.objects.using(alias).aget()
    assert attempt.business_id == receipt.attempt_id == attempt_id and receipt.has_attempt_id
    assert receipt.client_request_id == request["clientRequestId"]
    # Wait for the independent request audit to commit; the disconnected response and the successfully
    # committed business claim should both retain their facts and verified attribution.
    async with asyncio.timeout(5):
        while True:
            audit = (
                await AuditRow.objects.using(alias)
                .filter(
                    action="http.device.499.post.claim",
                    actor_id=credential["runnerId"],
                    workspace_id=workspace_id,
                )
                .aexists()
            )
            if audit:
                break
            await asyncio.sleep(0.01)


async def test_native_claim_reports_committed_expiry_on_two_django_nodes(site, tmp_path):
    client, database, workspace_id, credential = await _scope(site)
    await queued_browser_jobs(client, database, workspace_id, 1)
    body, headers = claim_body(credential), auth(credential)
    original = await client.post(PATH, json=body, headers=headers)
    assert original.status_code == 200, original.text
    attempt_id = original.json()["data"]["attemptId"]
    alias = orm_alias(database.settings)
    assert (
        await AttemptRow.objects.using(alias)
        .filter(business_id=attempt_id)
        .aupdate(
            lease_expires_at=Now() - timedelta(seconds=1),
        )
        == 1
    )
    settings = Settings(
        database_url=database.settings.database_url,
        public_url=str(client.base_url).rstrip("/"),
        environment="development",
        master_key="a" * 64,
        signing_key="b" * 64,
        audit_spool_directory=str(tmp_path / "peer-audit"),
    )
    peer = Database(settings)
    socks = bind_loopback_sockets(0, "127.0.0.1")
    try:
        async with listen_control(settings, peer, socks):
            peer_url = f"http://127.0.0.1:{socks[0].getsockname()[1]}"
            replies = await asyncio.gather(
                client.post(PATH, json=body, headers=headers),
                client.post(peer_url + PATH, json=body, headers=headers),
            )
    finally:
        await peer.close()
    for reply in replies:
        assert reply.status_code == 409, reply.text
        assert reply.json()["code"] == "UNACTIVATED_CLAIM_CLOSED"
        assert reply.json()["details"] == {"clientRequestId": body["clientRequestId"]}
    attempt = await AttemptRow.objects.using(alias).aget()
    assert attempt.business_id == attempt_id
    assert attempt.phase == "FINISHED" and attempt.capacity_state == "RELEASED"
    assert {
        state
        async for state in ResourceLeaseRow.objects.using(alias).values_list("state", flat=True)
    } == {"RELEASED"}
    assert {
        used async for used in CapacityPoolRow.objects.using(alias).values_list("used", flat=True)
    } == {0}

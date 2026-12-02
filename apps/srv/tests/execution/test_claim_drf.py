"""通过真实设备和 Django HTTP 验收领取范围、回执及断线后的同编号重放。"""

import asyncio
from importlib.util import find_spec
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import select, text
from control_fixture import listen_control
from test_auth import login, setup
from test_lease_mysql import auth, claim_body, device, queued_browser_jobs
from test_workspace import workspace

from veriq_server.control_asgi import ControlASGI
from tornado.netutil import bind_sockets

from veriq_server.db import Attempt, AuditLog, CapacityPool, ClaimReceipt, Database, ResourceLease
from veriq_server.services.jobs import JobService
from veriq_server.settings import Settings

PATH = "/api/v1/runtime/jobs/claim"
pytestmark = pytest.mark.skipif(
    find_spec("MySQLdb") is None, reason="Production Django ORM required"
)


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
    async with database.sessions() as session:
        receipts = (await session.scalars(select(ClaimReceipt))).all()
        assert len(receipts) == 1 and receipts[0].attempt_id is None
        assert receipts[0].workspace_id == workspace_id
        actions = (
            await session.scalars(
                select(AuditLog.action).where(
                    AuditLog.actor_id == credential["runnerId"],
                    AuditLog.workspace_id == workspace_id,
                )
            )
        ).all()
        assert actions.count("http.device.204.post.claim") == 2
        assert actions.count("http.device.403.post.claim") == 1


async def test_native_claim_commits_after_client_disconnect_and_recovers_same_attempt(
    site, monkeypatch
):
    client, database, workspace_id, credential = await _scope(site)
    await queued_browser_jobs(client, database, workspace_id, 2)
    request = claim_body(credential)
    claim_id = asyncio.get_running_loop().create_future()
    disconnected = asyncio.Event()
    commit = asyncio.Event()
    original_claim = JobService.claim
    original_asgi = ControlASGI.__call__

    async def pause_before_commit(service, actor, body):
        result = await original_claim(service, actor, body)
        if not claim_id.done():
            assert isinstance(result, dict)
            claim_id.set_result(result["attemptId"])
            await asyncio.wait_for(commit.wait(), 10)
        return result

    async def observe_disconnect(app, scope, receive, send):
        async def observe():
            message = await receive()
            if scope.get("path") == PATH and message["type"] == "http.disconnect":
                disconnected.set()
            return message

        await original_asgi(app, scope, observe, send)

    monkeypatch.setattr(JobService, "claim", pause_before_commit)
    monkeypatch.setattr(ControlASGI, "__call__", observe_disconnect)
    async with httpx.AsyncClient(base_url=str(client.base_url)) as downstream:
        lost = asyncio.create_task(downstream.post(PATH, json=request, headers=auth(credential)))
        try:
            attempt_id = await asyncio.wait_for(claim_id, 10)
            lost.cancel()
            await asyncio.gather(lost, return_exceptions=True)
            await asyncio.wait_for(disconnected.wait(), 5)
        finally:
            commit.set()
            if not lost.done():
                lost.cancel()
                await asyncio.gather(lost, return_exceptions=True)

    replay = await client.post(PATH, json=request, headers=auth(credential))
    assert replay.status_code == 200, replay.text
    assert replay.json()["data"]["attemptId"] == attempt_id
    assert replay.json()["data"]["fencingToken"] == 2
    async with database.sessions() as session:
        attempts = (await session.scalars(select(Attempt))).all()
        receipts = (await session.scalars(select(ClaimReceipt))).all()
        assert len(attempts) == len(receipts) == 1
        assert attempts[0].id == receipts[0].attempt_id == attempt_id
        assert receipts[0].client_request_id == request["clientRequestId"]


async def test_native_claim_reports_committed_expiry_on_two_django_nodes(site, tmp_path):
    client, database, workspace_id, credential = await _scope(site)
    await queued_browser_jobs(client, database, workspace_id, 1)
    body, headers = claim_body(credential), auth(credential)
    original = await client.post(PATH, json=body, headers=headers)
    assert original.status_code == 200, original.text
    attempt_id = original.json()["data"]["attemptId"]
    async with database.sessions.begin() as session:
        await session.execute(
            text(
                "UPDATE veriq_attempts SET lease_expires_at=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND "
                "WHERE business_id=:attempt"
            ),
            {"attempt": attempt_id},
        )
    settings = Settings(
        database_url=database.engine.url.render_as_string(hide_password=False),
        public_url=str(client.base_url).rstrip("/"),
        environment="development",
        master_key="a" * 64,
        signing_key="b" * 64,
        audit_spool_directory=str(tmp_path / "peer-audit"),
    )
    peer = Database(settings)
    socks = bind_sockets(0, "127.0.0.1")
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
    async with database.sessions() as session:
        attempt = (await session.scalars(select(Attempt))).one()
        assert attempt.id == attempt_id
        assert attempt.phase == "FINISHED" and attempt.capacity_state == "RELEASED"
        assert set(await session.scalars(select(ResourceLease.state))) == {"RELEASED"}
        assert set(await session.scalars(select(CapacityPool.used))) == {0}

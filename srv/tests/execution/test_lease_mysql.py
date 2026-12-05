import asyncio
from hashlib import sha256
from uuid import uuid4

import httpx
import pytest
from django.db.models.functions import Now
from datetime import timedelta

from test_auth import setup, login
from test_workspace import workspace
from control_fixture import bind_loopback_sockets, listen_control
from srv.core.contracts import canonical_bytes
from srv.execution.models import (
    AttemptRow,
    CapacityPoolRow,
    CaseExecutionRow,
    ExecutionPlanRow,
    JobRow,
    ResourceLeaseRow,
    RunRow,
)
from srv.operations.models import AuditRow
from srv.persistence.db import Database
from srv.persistence.django_orm import (
    database_utc,
    orm_alias,
    run_orm_connection,
    run_orm_transaction,
)
from srv.reports.artifact_orm import store_native_artifact
from srv.reports.models import ArtifactRow, AttemptUploadRow
from srv.config.settings import Settings
from srv.core.validation import api_document

from execution_fixture import CAPABILITIES as CAPABILITIES, device as device


async def test_empty_claim_is_idempotent_and_requires_current_device(site):
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    credential = await device(c, ws)
    data = {
        "runnerId": credential["runnerId"],
        "clientRequestId": str(uuid4()),
        "availableSlots": 100,
        "capabilities": CAPABILITIES,
    }
    headers = {"Authorization": "Bearer " + credential["deviceToken"]}
    path, method = next(
        (path, method)
        for path, methods in api_document()["paths"].items()
        for method, operation in methods.items()
        if operation["operationId"] == "claimJob"
    )
    assert method == "post"
    assert (await c.post(path, json=data)).status_code == 401
    first = await c.post(path, json=data, headers=headers)
    assert first.status_code == 204, first.text
    assert (await c.post(path, json=data, headers=headers)).status_code == 204
    await c.post(f"/api/v1/workspaces/{ws}/runtimes/{credential['runnerId']}/revoke", json={})
    assert (await c.post(path, json=data, headers=headers)).status_code == 401


async def queued_browser_jobs(c, db, ws, count):

    actor = (await c.get("/api/v1/account")).json()["data"]["id"]
    result = []
    alias = orm_alias(db.settings)

    def queue():
        run_id = str(uuid4())
        attributed = f"USER:{actor}"
        clock = database_utc(alias)
        intent = store_native_artifact(
            alias, ws, canonical_bytes({"runId": run_id, "testFixture": "queue-only"}), attributed
        )
        RunRow.objects.using(alias).create(
            business_id=run_id,
            workspace_id=ws,
            initiator_user_id=actor,
            created_by=attributed,
            updated_by=attributed,
            idempotency_key=run_id,
            request_hash=intent,
            trigger_kind="MANUAL",
            source="CONNECTED_LOCAL",
            state="QUEUED",
            snapshot_hash=intent,
            created_at=clock,
        )
        for _ in range(count):
            jid = str(uuid4())
            content = store_native_artifact(
                alias, ws, canonical_bytes({"jobId": jid, "testFixture": "queue-only"}), attributed
            )
            candidate, case_id = str(uuid4()), str(uuid4())
            CaseExecutionRow.objects.using(alias).create(
                business_id=case_id,
                workspace_id=ws,
                run_id=run_id,
                case_version_id=candidate,
                candidate_version_id=candidate,
                has_candidate_version_id=True,
                source_snapshot_hash=content,
                variant_key=content,
                provenance={"fixture": "queue-only"},
                state="QUEUED",
                created_by=attributed,
                updated_by=attributed,
            )
            JobRow.objects.using(alias).create(
                run_id=run_id,
                has_run_id=True,
                case_execution_id=case_id,
                has_case_execution_id=True,
                business_id=jid,
                workspace_id=ws,
                kind="TEST",
                subject_id=case_id,
                state="QUEUED",
                snapshot_hash=content,
                manifest_hash=content,
                initiator_user_id=actor,
                required_capabilities={"engineVersion": "0.1.0", "browser": "chromium"},
                created_by=attributed,
                updated_by=attributed,
                created_at=clock,
            )
            result.append(jid)

    await run_orm_transaction(alias, queue, lock_installation=True)
    return result


async def expire_attempts(db):
    """Use the database's current time to move the test attempt into the expired branch.

    Continue triggering normal reclamation through public endpoints.
    """
    await AttemptRow.objects.using(orm_alias(db.settings)).aupdate(
        lease_expires_at=Now() - timedelta(seconds=1)
    )


def claim_body(credential, request_id=None):
    return {
        "runnerId": credential["runnerId"],
        "clientRequestId": request_id or str(uuid4()),
        "availableSlots": 100,
        "capabilities": CAPABILITIES,
    }


def auth(credential):
    return {"Authorization": "Bearer " + credential["deviceToken"]}


async def test_twenty_http_claimers_atomically_respect_global_and_workspace_capacity(site):

    c, db = site
    await setup(c)
    await login(c)
    workspaces = [await workspace(c, key="first"), await workspace(c, key="second")]
    devices = []
    for ws in workspaces:
        await queued_browser_jobs(c, db, ws, 10)
        devices.extend([await device(c, ws) for _ in range(10)])
    replies = await asyncio.gather(
        *[
            c.post("/api/v1/runtime/jobs/claim", json=claim_body(d), headers=auth(d))
            for d in devices
        ]
    )
    assert [r.status_code for r in replies].count(200) == 4, [r.text for r in replies]
    assert [r.status_code for r in replies].count(204) == 16
    alias = orm_alias(db.settings)

    def verify_capacity():
        attempts = list(AttemptRow.objects.using(alias).all())
        assert len(attempts) == 4 and len({a.job_id for a in attempts}) == 4
        for ws in workspaces:
            assert sum(a.workspace_id == ws for a in attempts) == 2
        pools = CapacityPoolRow.objects.using(alias).all()
        assert all(pool.used <= pool.limit for pool in pools)
        returned = {
            reply.json()["data"]["leaseToken"] for reply in replies if reply.status_code == 200
        }
        assert all(attempt.lease_token_hash not in returned for attempt in attempts)

    await run_orm_connection(alias, verify_capacity)


async def test_claim_recovery_rotates_fence_and_activation_cannot_be_repeated_as_new_work(site):

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    await queued_browser_jobs(c, db, ws, 2)
    data = claim_body(d)
    first = (await c.post("/api/v1/runtime/jobs/claim", json=data, headers=auth(d))).json()["data"]
    recovered = (await c.post("/api/v1/runtime/jobs/claim", json=data, headers=auth(d))).json()[
        "data"
    ]
    assert recovered["attemptId"] == first["attemptId"]
    assert recovered["fencingToken"] > first["fencingToken"]
    assert recovered["leaseToken"] != first["leaseToken"]
    endpoint = f"/api/v1/runtime/attempts/{first['attemptId']}"

    def proof(claim):
        return {k: claim[k] for k in ["leaseToken", "fencingToken"]}

    old = await c.post(endpoint + "/activate", json=proof(first), headers=auth(d))
    assert old.status_code == 409 and old.json()["code"] == "STALE_FENCE"
    alias = orm_alias(db.settings)

    def corrupt_snapshot():
        attempt = AttemptRow.objects.using(alias).get(business_id=first["attemptId"])
        snapshot = ArtifactRow.objects.using(alias).get(
            workspace_id=ws, sha256=attempt.snapshot_hash
        )
        ArtifactRow.objects.using(alias).filter(pk=snapshot.pk).update(
            content=b"corrupt test snapshot"
        )
        return snapshot.content

    original = await run_orm_transaction(alias, corrupt_snapshot)
    invalid = await c.post(endpoint + "/activate", json=proof(recovered), headers=auth(d))
    assert invalid.status_code == 409 and invalid.json()["code"] == "INVALID_ARTIFACT"
    alias = orm_alias(db.settings)

    def restore_snapshot():
        attempt = AttemptRow.objects.using(alias).get(business_id=first["attemptId"])
        assert attempt.activated_at is None and attempt.phase == "LEASED"
        assert (
            ArtifactRow.objects.using(alias)
            .filter(workspace_id=ws, sha256=attempt.snapshot_hash)
            .update(content=original)
            == 1
        )

    await run_orm_transaction(alias, restore_snapshot)
    assert (
        await c.post(endpoint + "/activate", json=proof(recovered), headers=auth(d))
    ).status_code == 200
    duplicate = await c.post(endpoint + "/activate", json=proof(recovered), headers=auth(d))
    assert duplicate.status_code == 409 and duplicate.json()["code"] == "ATTEMPT_ALREADY_ACTIVATED"
    repeated = await c.post("/api/v1/runtime/jobs/claim", json=data, headers=auth(d))
    assert repeated.status_code == 409 and repeated.json()["code"] == "ATTEMPT_ALREADY_ACTIVATED"
    alias = orm_alias(db.settings)

    def verify_and_expire_claim():
        attempt = AttemptRow.objects.using(alias).get()
        assert attempt.capacity_state == "HELD"
        assert attempt.execution_provenance["runtimeId"] == d["runnerId"]
        assert attempt.execution_provenance["requesterAuthorized"] is True
        assert attempt.execution_provenance["credentialDeliveryRequired"] is False
        AttemptRow.objects.using(alias).filter(pk=attempt.pk).update(
            lease_expires_at=Now() - timedelta(seconds=1)
        )

    await run_orm_transaction(alias, verify_and_expire_claim)
    heartbeat = await c.post(
        endpoint + "/heartbeat",
        json={**proof(recovered), "progress": {"phase": "RUNNING"}},
        headers=auth(d),
    )
    assert heartbeat.status_code == 409 and heartbeat.json()["code"] == "LEASE_EXPIRED"


async def test_scoped_maintenance_quarantines_unknown_process_until_stop_confirmation(site):

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    await queued_browser_jobs(c, db, ws, 1)
    claim = (
        await c.post("/api/v1/runtime/jobs/claim", json=claim_body(d), headers=auth(d))
    ).json()["data"]
    proof = {k: claim[k] for k in ["leaseToken", "fencingToken"]}
    base = f"/api/v1/runtime/attempts/{claim['attemptId']}"
    assert (await c.post(base + "/activate", json=proof, headers=auth(d))).status_code == 200

    partial = await c.post(
        base + "/artifact-uploads",
        json={
            **proof,
            "kind": "LOG",
            "filename": "partial.log",
            "contentType": "text/plain",
            "sha256": sha256(b"abc").hexdigest(),
            "sizeBytes": 3,
            "sensitivity": "REDACTED",
        },
        headers=auth(d),
    )
    assert partial.status_code == 201, partial.text
    partial_id = partial.json()["data"]["artifactId"]
    put_headers = {
        **auth(d),
        "Content-Type": "application/octet-stream",
        "X-VeriQ-Lease-Token": proof["leaseToken"],
        "X-VeriQ-Fencing-Token": str(proof["fencingToken"]),
    }
    assert (
        await c.put(
            partial.json()["data"]["uploadUrl"] + "?offset=0", content=b"a", headers=put_headers
        )
    ).status_code == 200
    account = (
        await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Lease maintenance"}
        )
    ).json()["data"]
    token = await c.post(
        f"/api/v1/workspaces/{ws}/service-accounts/{account['id']}/tokens",
        json={
            "purpose": "MAINTENANCE",
            "operations": ["expired-leases/reap", "capacity/reconcile"],
        },
    )
    assert token.status_code == 201, token.text
    headers = {
        "Authorization": "Bearer " + token.json()["data"]["token"],
        "Idempotency-Key": str(uuid4()),
    }
    await expire_attempts(db)
    response = await c.post(
        "/internal/v1/maintenance/expired-leases/reap",
        json={"workspaceId": ws, "limit": 10},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["data"]["processedCount"] == 1
    assert (
        await c.post(
            "/internal/v1/maintenance/expired-leases/reap",
            json={"workspaceId": ws, "limit": 10},
            headers=headers,
        )
    ).json()["data"] == response.json()["data"]
    alias = orm_alias(db.settings)

    def verify_quarantine():
        attempt = AttemptRow.objects.using(alias).get()
        assert attempt.capacity_state == "QUARANTINED" and attempt.outcome == "ERROR"
        assert AttemptUploadRow.objects.using(alias).get(business_id=partial_id).content == b""
        assert CapacityPoolRow.objects.using(alias).get(key="00/global/browser").used == 1

    await run_orm_connection(alias, verify_quarantine)
    stop = {
        "fencingToken": claim["fencingToken"],
        "processStopped": True,
        "cleanupStatus": "NOT_REQUIRED",
        "stoppedAt": "2026-11-11T12:00:00Z",
    }
    assert (await c.post(base + "/reconcile", json=stop, headers=auth(d))).status_code == 200
    alias = orm_alias(db.settings)

    def verify_release():
        attempt = AttemptRow.objects.using(alias).get()
        assert attempt.capacity_state == "RELEASED" and attempt.outcome == "ERROR"
        assert CapacityPoolRow.objects.using(alias).get(key="00/global/browser").used == 0

    await run_orm_connection(alias, verify_release)

    # A legacy version may leave the contradiction of a released lease with a quarantined Attempt. The check
    # reports only facts; an administrator can still review and then release the quarantine.
    assert (
        await AttemptRow.objects.using(orm_alias(db.settings))
        .filter(business_id=claim["attemptId"])
        .aupdate(capacity_state="QUARANTINED")
        == 1
    )
    inconsistent = await c.post(
        "/internal/v1/maintenance/capacity/reconcile",
        json={"workspaceId": ws, "limit": 10},
        headers={**headers, "Idempotency-Key": str(uuid4())},
    )
    assert (
        inconsistent.status_code == 409 and inconsistent.json()["code"] == "CAPACITY_INCONSISTENT"
    )


async def test_bounded_chunk_upload_retains_exact_large_bytes_and_rejects_wrong_offset(site):

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    await queued_browser_jobs(c, db, ws, 1)
    claim = (
        await c.post("/api/v1/runtime/jobs/claim", json=claim_body(d), headers=auth(d))
    ).json()["data"]
    proof = {k: claim[k] for k in ["leaseToken", "fencingToken"]}
    base = f"/api/v1/runtime/attempts/{claim['attemptId']}"
    assert (await c.post(base + "/activate", json=proof, headers=auth(d))).status_code == 200
    content = b"large-real-upload-content\x00" * 140000
    digest = sha256(content).hexdigest()
    upload = await c.post(
        base + "/artifact-uploads",
        json={
            **proof,
            "kind": "SOURCE",
            "filename": "vendor/engine.tgz",
            "contentType": "application/octet-stream",
            "sha256": digest,
            "sizeBytes": len(content),
            "sensitivity": "REDACTED",
        },
        headers=auth(d),
    )
    assert upload.status_code == 201, upload.text
    target = upload.json()["data"]["uploadUrl"]
    headers = {
        **auth(d),
        "Content-Type": "application/octet-stream",
        "X-VeriQ-Lease-Token": claim["leaseToken"],
        "X-VeriQ-Fencing-Token": str(claim["fencingToken"]),
    }
    assert (await c.put(target + "?offset=1", content=b"x", headers=headers)).status_code == 409
    duplicate = await c.put(target + "?offset=1&offset=0", content=b"x", headers=headers)
    assert duplicate.status_code == 400 and duplicate.json()["code"] == "INVALID_FILTER"
    assert (
        await c.put(
            target + "?offset=0",
            content=b"x",
            headers={**headers, "X-VeriQ-Fencing-Token": str(claim["fencingToken"] + 1)},
        )
    ).status_code == 409
    bad = await c.post(
        base + "/artifact-uploads",
        json={
            **proof,
            "kind": "LOG",
            "filename": "wrong.log",
            "contentType": "text/plain",
            "sha256": "0" * 64,
            "sizeBytes": 3,
            "sensitivity": "REDACTED",
        },
        headers=auth(d),
    )
    assert bad.status_code == 201
    mismatch = await c.put(
        bad.json()["data"]["uploadUrl"] + "?offset=0", content=b"abc", headers=headers
    )
    assert mismatch.status_code == 409 and mismatch.json()["code"] == "UPLOAD_HASH_MISMATCH"
    for offset in range(0, len(content), 1024 * 1024):
        chunk = content[offset : offset + 1024 * 1024]
        response = await c.put(target + f"?offset={offset}", content=chunk, headers=headers)
        assert response.status_code == 200, response.text
        assert (
            await c.put(target + f"?offset={offset}", content=chunk, headers=headers)
        ).status_code == 200
    retained = await ArtifactRow.objects.using(orm_alias(db.settings)).aget(
        workspace_id=ws, sha256=digest
    )
    assert retained.content == content and retained.size_bytes == len(content)


@pytest.mark.parametrize("expired", [False, True])
async def test_actual_dropped_http_response_recovers_only_the_unactivated_attempt(site, expired):
    """A real loopback service disconnects the response after committing the claim.

    The client must connect directly to the test port to verify recovery of the unactivated claim without system-proxy
    interference.
    """

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    await queued_browser_jobs(c, db, ws, 2)
    data = claim_body(d)
    committed = asyncio.get_running_loop().create_future()

    async def drop_response(reader, writer):
        try:
            head = await reader.readuntil(b"\r\n\r\n")
            length = next(
                int(line.split(b":", 1)[1])
                for line in head.split(b"\r\n")
                if line.lower().startswith(b"content-length:")
            )
            body = await reader.readexactly(length)
            reply = await c.post(
                "/api/v1/runtime/jobs/claim",
                content=body,
                headers={**auth(d), "Content-Type": "application/json"},
            )
            committed.set_result(reply.status_code)
        except Exception as error:
            if not committed.done():
                committed.set_exception(error)
        finally:
            writer.close()
            await writer.wait_closed()

    proxy = await asyncio.start_server(drop_response, "127.0.0.1", 0)

    try:
        port = proxy.sockets[0].getsockname()[1]
        async with httpx.AsyncClient(trust_env=False) as downstream:
            with pytest.raises(httpx.RemoteProtocolError):
                await downstream.post(
                    f"http://127.0.0.1:{port}/api/v1/runtime/jobs/claim", json=data, headers=auth(d)
                )
        assert await committed == 200
    finally:
        proxy.close()
        await proxy.wait_closed()
    if expired:
        await expire_attempts(db)
        closed = await reconcile_on_peer(c, db, "/api/v1/runtime/jobs/claim", data, auth(d))
        assert closed.status_code == 409 and closed.json()["code"] == "UNACTIVATED_CLAIM_CLOSED"
        assert closed.json()["details"] == {"clientRequestId": data["clientRequestId"]}
        return
    recovered = await c.post("/api/v1/runtime/jobs/claim", json=data, headers=auth(d))
    assert recovered.status_code == 200, recovered.text
    attempt = await AttemptRow.objects.using(orm_alias(db.settings)).aget()
    assert attempt.business_id == recovered.json()["data"]["attemptId"]
    assert attempt.fencing_token == 2 and attempt.activated_at is None


async def test_admin_audit_release_preserves_lost_outcome_and_requires_workspace_manager(site):
    from test_workspace import new_member, client

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    await queued_browser_jobs(c, db, ws, 1)
    claim = (
        await c.post("/api/v1/runtime/jobs/claim", json=claim_body(d), headers=auth(d))
    ).json()["data"]
    assert (
        await AttemptRow.objects.using(orm_alias(db.settings))
        .filter(business_id=claim["attemptId"])
        .aupdate(
            phase="FINISHED", outcome_value="ERROR", has_outcome=True, capacity_state="QUARANTINED"
        )
        == 1
    )
    path = f"/api/v1/workspaces/{ws}/attempts/{claim['attemptId']}/reconcile"
    data = {"processStopped": True, "reason": "Operator inspected stopped process tree"}
    await new_member(c, ws, role="EXECUTOR")
    async with client(c, "member@example.com") as member:
        denied = await member.post(path, json=data)
        assert denied.status_code == 403, denied.text
    released = await c.post(path, json=data)
    assert released.status_code == 200, released.text
    repeated = await c.post(path, json=data)
    assert repeated.status_code == 200, repeated.text
    alias = orm_alias(db.settings)

    def verify_manager_audit():
        attempt = AttemptRow.objects.using(alias).get(business_id=claim["attemptId"])
        assert attempt.capacity_state == "RELEASED" and attempt.outcome == "ERROR"
        record = AuditRow.objects.using(alias).get(business_id=released.json()["data"]["auditId"])
        assert record.workspace_id == ws and record.target_id == attempt.business_id

    await run_orm_connection(alias, verify_manager_audit)


async def test_page_cleanup_authority_requires_explicit_cancel_and_live_lease(site):
    """Verify that after an explicit user cancellation.

    Cleanup permission is retained only for an activated attempt still within its lease and run limits, and is revoked
    after the run budget is exhausted.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    runtime = await device(c, ws)
    await queued_browser_jobs(c, db, ws, 1)
    claim = (
        await c.post("/api/v1/runtime/jobs/claim", json=claim_body(runtime), headers=auth(runtime))
    ).json()["data"]
    proof = {k: claim[k] for k in ["leaseToken", "fencingToken"]}
    endpoint = f"/api/v1/runtime/attempts/{claim['attemptId']}"
    run_id = (await RunRow.objects.using(orm_alias(db.settings)).aget()).business_id
    payload = {**proof, "progress": {"phase": "RUNNING"}}
    cross_workspace = await workspace(c, key="no-attempt-access")
    cross_runtime = await device(c, cross_workspace)
    denied = await c.post(endpoint + "/heartbeat", json=payload, headers=auth(cross_runtime))
    assert denied.status_code == 403 and denied.json()["code"] == "ATTEMPT_FORBIDDEN"
    stale = await c.post(
        endpoint + "/heartbeat",
        json={**payload, "fencingToken": proof["fencingToken"] + 1},
        headers=auth(runtime),
    )
    assert stale.status_code == 409 and stale.json()["code"] == "STALE_FENCE"
    early = await c.post(endpoint + "/heartbeat", json=payload, headers=auth(runtime))
    assert early.status_code == 409 and early.json()["code"] == "INVALID_PHASE"
    assert (
        await c.post(endpoint + "/activate", json=proof, headers=auth(runtime))
    ).status_code == 200

    async def heartbeat():
        response = await c.post(endpoint + "/heartbeat", json=payload, headers=auth(runtime))
        assert response.status_code == 200, response.text
        audit_row = await AuditRow.objects.using(orm_alias(db.settings)).aget(
            business_id=response.headers["X-Request-Id"]
        )
        assert audit_row.action == "http.device.200.post.heartbeat"
        assert (audit_row.actor_id, audit_row.workspace_id) == (runtime["runnerId"], ws)
        return response.json()["data"]

    active = await heartbeat()
    assert active["cancelRequested"] is False and "pageCleanupAllowed" not in active
    cancelled = await c.post(
        f"/api/v1/workspaces/{ws}/runs/{run_id}/cancel", json={"reason": "Stop this Run"}
    )
    assert cancelled.status_code == 200, cancelled.text
    assert cancelled.json()["data"]["state"] == "CANCEL_REQUESTED"
    explicit = await heartbeat()
    assert explicit["cancelRequested"] is True
    assert explicit["pageCleanupAllowed"] is True
    assert explicit["leaseExpiresAt"] == active["leaseExpiresAt"]

    # Artificially create the timing where the Run budget is just exhausted while the attempt record still
    # retains a lease, forbidding the original user cancellation from counting as execution authorization.
    assert (
        await RunRow.objects.using(orm_alias(db.settings))
        .filter(workspace_id=ws, business_id=run_id)
        .aupdate(created_at=Now() - timedelta(minutes=31))
        == 1
    )
    expired = await heartbeat()
    assert expired["cancelRequested"] is True and "pageCleanupAllowed" not in expired


async def test_current_requester_revocation_blocks_content_while_device_owner_remains_authorized(
    site,
):
    from test_workspace import new_member, client

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    original = (await c.get("/api/v1/account")).json()["data"]["id"]
    successor = await new_member(c, ws, role="ADMIN")
    assert (
        await c.put(
            f"/api/v1/workspaces/{ws}/members/{successor}",
            json={"role": "OWNER", "status": "ACTIVE"},
        )
    ).status_code == 200
    await queued_browser_jobs(c, db, ws, 2)
    async with client(c, "member@example.com") as owner:
        d = await device(owner, ws)
        shared = await owner.put(
            f"/api/v1/workspaces/{ws}/runtimes/{d['runnerId']}/grants",
            json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
        )
        assert shared.status_code == 200, shared.text
        claim = (
            await c.post("/api/v1/runtime/jobs/claim", json=claim_body(d), headers=auth(d))
        ).json()["data"]
        proof = {k: claim[k] for k in ["leaseToken", "fencingToken"]}
        endpoint = f"/api/v1/runtime/attempts/{claim['attemptId']}"
        assert (
            await c.post(endpoint + "/activate", json=proof, headers=auth(d))
        ).status_code == 200
        removed = await owner.put(
            f"/api/v1/workspaces/{ws}/members/{original}",
            json={"role": "VIEWER", "status": "ACTIVE"},
        )
        assert removed.status_code == 200, removed.text
        # After the initiator is demoted to a read-only member, the device query still succeeds, but snapshot
        # access for that attempt is rejected and heartbeat also asks for cancellation.
        assert (await c.get("/api/v1/runtime/self", headers=auth(d))).status_code == 200
        headers = {
            **auth(d),
            "X-VeriQ-Lease-Token": proof["leaseToken"],
            "X-VeriQ-Fencing-Token": str(proof["fencingToken"]),
        }
        assert (await c.get(claim["snapshotUrl"], headers=headers)).status_code == 403
        heartbeat = await c.post(
            endpoint + "/heartbeat",
            json={**proof, "progress": {"phase": "RUNNING"}},
            headers=auth(d),
        )
        assert heartbeat.status_code == 200 and heartbeat.json()["data"]["cancelRequested"] is True
        assert "pageCleanupAllowed" not in heartbeat.json()["data"]
        assert (
            await c.post("/api/v1/runtime/jobs/claim", json=claim_body(d), headers=auth(d))
        ).status_code == 204


async def test_native_execution_token_revocation_stops_device_renewal(site, tmp_path):
    """Recheck the initiator's revocation on another Django node.

    The current device can still query itself normally.
    """
    from test_trigger import service_token

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    credential = await device(c, ws)
    runtime_id = credential["runnerId"]
    shared = await c.put(
        f"/api/v1/workspaces/{ws}/runtimes/{runtime_id}/grants",
        json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
    )
    assert shared.status_code == 200, shared.text
    [job_id] = await queued_browser_jobs(c, db, ws, 1)
    plan_id = str(uuid4())
    alias = orm_alias(db.settings)

    def create_scoped_plan():
        job = JobRow.objects.using(alias).get(business_id=job_id)
        ExecutionPlanRow.objects.using(alias).create(
            business_id=plan_id,
            workspace_id=ws,
            name="Heartbeat scoped test",
            revision=1,
            next_sequence=2,
            archived=False,
            selection={"runtimeIds": [runtime_id]},
            initiator_user_id=job.initiator_user_id,
            created_by=job.created_by,
            updated_by=job.updated_by,
            created_at=database_utc(alias),
        )

    await run_orm_transaction(alias, create_scoped_plan)
    account, token = await service_token(c, ws, {"id": plan_id}, operations=["trigger"])
    alias = orm_alias(db.settings)

    def bind_service_token():
        job = JobRow.objects.using(alias).get(business_id=job_id)
        assert (
            RunRow.objects.using(alias)
            .filter(business_id=job.run_id)
            .update(
                plan_id=plan_id,
                has_plan_id=True,
                plan_revision=1,
                has_plan_revision=True,
                plan_sequence=1,
                has_plan_sequence=True,
                requester_service_token_id=token["id"],
                has_requester_service_token_id=True,
            )
            == 1
        )
        assert (
            JobRow.objects.using(alias)
            .filter(pk=job.pk)
            .update(
                requester_service_token_id=token["id"],
                has_requester_service_token_id=True,
            )
            == 1
        )

    await run_orm_transaction(alias, bind_service_token)

    claimed = await c.post(
        "/api/v1/runtime/jobs/claim", json=claim_body(credential), headers=auth(credential)
    )
    assert claimed.status_code == 200, claimed.text
    lease = claimed.json()["data"]
    path = f"/api/v1/runtime/attempts/{lease['attemptId']}"
    proof = {key: lease[key] for key in ("leaseToken", "fencingToken")}
    active = await c.post(path + "/activate", json=proof, headers=auth(credential))
    assert active.status_code == 200, active.text
    payload = {**proof, "progress": {"phase": "RUNNING"}}
    settings = Settings(
        database_url=db.settings.database_url,
        public_url=str(c.base_url).rstrip("/"),
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        audit_spool_directory=str(tmp_path / "heartbeat-peer-audit"),
    )
    peer_db = Database(settings)
    sockets = bind_loopback_sockets(0, "127.0.0.1")
    peer_origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
    try:
        async with (
            listen_control(settings, peer_db, sockets),
            httpx.AsyncClient(base_url=peer_origin, headers=auth(credential)) as peer,
        ):
            renewed = await peer.post(path + "/heartbeat", json=payload)
            assert renewed.status_code == 200 and not renewed.json()["data"]["cancelRequested"]
            revoked = await c.post(
                f"/api/v1/workspaces/{ws}/service-accounts/{account}/tokens/{token['id']}/revoke",
                json={},
            )
            assert revoked.status_code == 200, revoked.text
            assert (await peer.get("/api/v1/runtime/self")).status_code == 200
            stopped = await peer.post(path + "/heartbeat", json=payload)
            assert stopped.status_code == 200, stopped.text
            result = stopped.json()["data"]
            assert result["cancelRequested"] and "pageCleanupAllowed" not in result
            assert result["leaseExpiresAt"] == renewed.json()["data"]["leaseExpiresAt"]
            denied = await peer.post(path + "/activate", json=proof)
            assert denied.status_code == 401 and denied.json()["code"] == "SERVICE_TOKEN_INVALID"
    finally:
        await peer_db.close()


async def test_native_device_credential_resolution_checks_current_attempt(site):
    """Decrypt frozen synthetic credentials under a real activated lease.

    Cover the fence, delivery approval, and version revocation.
    """

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    workspace_path = f"/api/v1/workspaces/{ws}"
    credential = await device(c, ws)
    runtime_id = credential["runnerId"]
    runtime_path = f"{workspace_path}/runtimes/{runtime_id}"
    assert (
        await c.put(
            runtime_path + "/grants",
            json={
                "workspaceId": ws,
                "userIds": [],
                "sharedWithWorkspace": True,
            },
        )
    ).status_code == 200
    assert (
        await c.put(
            runtime_path + "/trust",
            json={"trustStatus": "MANAGED", "allowCredentialDelivery": False},
        )
    ).status_code == 200
    value = {"token": "synthetic-native-resolution-fixture"}
    issued = await c.post(
        workspace_path + "/credentials",
        json={
            "secretRef": "fixture_secret",
            "value": value,
            "allowedIdentityIds": ["reader"],
        },
    )
    assert issued.status_code == 201, issued.text
    target = {key: issued.json()["data"][key] for key in ("secretRef", "versionId")}
    adapter = await c.post(
        workspace_path + "/auth-adapters",
        json={
            "configuration": {
                "kind": "HTTP_BEARER",
                "identityPath": "/me",
                "identityPointer": "/id",
            },
        },
    )
    assert adapter.status_code == 201, adapter.text
    role = {
        "roleKey": "reader",
        "authAdapterVersionId": adapter.json()["data"]["versionId"],
        "secretRef": target["secretRef"],
        "secretVersionId": target["versionId"],
        "allowedIdentityIds": ["reader"],
    }
    [job_id] = await queued_browser_jobs(c, db, ws, 1)
    alias = orm_alias(db.settings)

    def freeze_credential_reference():
        job = JobRow.objects.using(alias).get(business_id=job_id)
        snapshot_hash = store_native_artifact(
            alias,
            ws,
            canonical_bytes(
                {
                    "roleKey": "reader",
                    "environment": {"roles": [role]},
                    "secretVersions": [target],
                }
            ),
            job.created_by,
        )
        assert (
            JobRow.objects.using(alias).filter(pk=job.pk).update(snapshot_hash=snapshot_hash) == 1
        )

    await run_orm_transaction(alias, freeze_credential_reference, lock_installation=True)
    claimed = await c.post(
        "/api/v1/runtime/jobs/claim", json=claim_body(credential), headers=auth(credential)
    )
    assert claimed.status_code == 200, claimed.text
    lease = claimed.json()["data"]
    attempt_path = f"/api/v1/runtime/attempts/{lease['attemptId']}"
    path = attempt_path + "/credentials/resolve"
    proof = {key: lease[key] for key in ("leaseToken", "fencingToken")}
    headers = {
        **auth(credential),
        "X-VeriQ-Lease-Token": proof["leaseToken"],
        "X-VeriQ-Fencing-Token": str(proof["fencingToken"]),
    }
    missing = await c.post(path, json=target)
    assert missing.status_code == 403 and missing.json()["code"] == "ATTEMPT_PROOF_REQUIRED"
    malformed = await c.post(path, json=target, headers={**headers, "X-VeriQ-Fencing-Token": "-1"})
    assert malformed.status_code == 400 and malformed.json()["code"] == "INVALID_ATTEMPT_PROOF"
    stale = await c.post(
        path,
        json=target,
        headers={
            **headers,
            "X-VeriQ-Fencing-Token": str(proof["fencingToken"] + 1),
        },
    )
    assert stale.status_code == 409 and stale.json()["code"] == "STALE_FENCE"
    inactive = await c.post(path, json=target, headers=headers)
    assert inactive.status_code == 409 and inactive.json()["code"] == "ACTIVATION_REQUIRED"
    assert (
        await c.post(attempt_path + "/activate", json=proof, headers=auth(credential))
    ).status_code == 200
    no_grant = await c.post(path, json=target, headers=headers)
    assert no_grant.status_code == 403 and no_grant.json()["code"] == "CREDENTIAL_GRANT_DENIED"
    assert (
        await c.put(runtime_path + "/credential-delivery", json={"allowCredentialDelivery": True})
    ).status_code == 200
    unassigned = await c.post(path, json={**target, "versionId": str(uuid4())}, headers=headers)
    assert unassigned.status_code == 403 and unassigned.json()["code"] == "CREDENTIAL_NOT_ASSIGNED"
    empty = await c.post(path, json={**target, "secretRef": ""}, headers=headers)
    assert empty.status_code == 403 and empty.json()["code"] == "CREDENTIAL_NOT_ASSIGNED"
    resolved = await c.post(
        path, json=target, headers={**headers, "Origin": "https://other.example"}
    )
    assert resolved.status_code == 200 and resolved.headers["Cache-Control"] == "no-store"
    assert resolved.json()["data"] == {**target, "value": value}
    event = await AuditRow.objects.using(orm_alias(db.settings)).aget(
        business_id=resolved.headers["X-Request-Id"]
    )
    assert event.action == "http.device.200.post.credential-resolve"
    assert (event.actor_id, event.workspace_id) == (runtime_id, ws) and not event.has_target_id
    attempts = AttemptRow.objects.using(alias).filter(business_id=lease["attemptId"])
    lease_expires_at = (await attempts.aget()).lease_expires_at
    assert await attempts.aupdate(lease_expires_at=Now() - timedelta(seconds=1)) == 1
    expired = await c.post(path, json=target, headers=headers)
    assert expired.status_code == 409 and expired.json()["code"] == "LEASE_EXPIRED"
    assert value["token"] not in expired.text
    assert await attempts.aupdate(lease_expires_at=lease_expires_at) == 1
    revoke = (
        f"{workspace_path}/credentials/{target['secretRef']}/versions/{target['versionId']}/revoke"
    )
    assert (await c.post(revoke, json={})).status_code == 200
    rejected = await c.post(path, json=target, headers=headers)
    assert rejected.status_code == 409 and rejected.json()["code"] == "CREDENTIAL_REVOKED"


async def test_unknown_process_revokes_live_authority_and_stop_aggregates_run(site):

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    await queued_browser_jobs(c, db, ws, 1)
    claim = (
        await c.post("/api/v1/runtime/jobs/claim", json=claim_body(d), headers=auth(d))
    ).json()["data"]
    proof = {k: claim[k] for k in ["leaseToken", "fencingToken"]}
    base = f"/api/v1/runtime/attempts/{claim['attemptId']}"
    assert (await c.post(base + "/activate", json=proof, headers=auth(d))).status_code == 200
    facts = {
        "fencingToken": claim["fencingToken"],
        "processStopped": False,
        "cleanupStatus": "PENDING",
        "stoppedAt": "2026-11-11T12:00:00Z",
    }
    stale = await c.post(
        base + "/reconcile",
        json={**facts, "fencingToken": claim["fencingToken"] + 1},
        headers=auth(d),
    )
    assert stale.status_code == 409 and stale.json()["code"] == "STALE_FENCE"
    assert (await c.post(base + "/reconcile", json=facts, headers=auth(d))).status_code == 200
    heartbeat = await c.post(
        base + "/heartbeat", json={**proof, "progress": {"phase": "RUNNING"}}, headers=auth(d)
    )
    assert heartbeat.status_code == 409, heartbeat.text
    alias = orm_alias(db.settings)

    def verify_reconciliation():
        attempt = AttemptRow.objects.using(alias).get()
        run = RunRow.objects.using(alias).get()
        assert attempt.capacity_state == "QUARANTINED" and attempt.outcome == "ERROR"
        assert run.state == "FINISHED" and run.outcome == "ERROR"

    await run_orm_connection(alias, verify_reconciliation)
    assert (
        await c.post(base + "/reconcile", json={**facts, "processStopped": True}, headers=auth(d))
    ).status_code == 200
    late = await reconcile_on_peer(c, db, base + "/reconcile", facts, auth(d))
    assert late.status_code == 200 and late.json()["data"]["capacityReleased"], late.text
    alias = orm_alias(db.settings)

    def verify_peer_reconciliation():
        attempt = AttemptRow.objects.using(alias).get()
        audits = AuditRow.objects.using(alias)
        event = audits.get(business_id=late.json()["data"]["auditId"])
        assert event.action == "attempt.stop_unknown_after_release"
        operation = audits.get(business_id=late.headers["X-Request-Id"])
        assert operation.action == "http.device.200.post.reconcile"
        assert (operation.actor_id, operation.workspace_id) == (d["runnerId"], ws)
        assert attempt.facts["stopConfirmation"] == {**facts, "processStopped": True}
        assert set(ResourceLeaseRow.objects.using(alias).values_list("state", flat=True)) == {
            "RELEASED"
        }
        assert set(CapacityPoolRow.objects.using(alias).values_list("used", flat=True)) == {0}
        assert attempt.capacity_state == "RELEASED" and attempt.outcome == "ERROR"

    await run_orm_connection(alias, verify_peer_reconciliation)


async def reconcile_on_peer(c, db, path, facts, headers):
    """Use an independent Django ASGI and database connection pool.

    Verify the same claim and stop ledger across nodes.
    """
    settings = Settings(
        database_url=db.settings.database_url,
        public_url=str(c.base_url).rstrip("/"),
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        audit_spool_directory=str(db.operation_audit_spool.directory / "peer"),
    )
    peer_db = Database(settings)
    sockets = bind_loopback_sockets(0, "127.0.0.1")
    try:
        async with listen_control(settings, peer_db, sockets):
            peer_url = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
            return await c.post(peer_url + path, json=facts, headers=headers)
    finally:
        await peer_db.close()


@pytest.mark.parametrize(
    ("cancellation", "retry"),
    [("RUN_TIMEOUT", False), ("RUN_TIMEOUT", True), ("USER_CANCELLED", True)],
)
async def test_timeout_and_cancel_reduce_failed_retry_with_unclaimed_case(
    site, cancellation, retry
):
    """Put a retry with existing failure history and a first-time queued case into the same run.

    Verify their respective results and run reasons through two cancellation entry points.
    """

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    await queued_browser_jobs(c, db, ws, 2)
    failed_case = None
    if retry:
        d = await device(c, ws)
        claim = (
            await c.post("/api/v1/runtime/jobs/claim", json=claim_body(d), headers=auth(d))
        ).json()["data"]
        alias = orm_alias(db.settings)

        def record_failed_retry():
            attempt = AttemptRow.objects.using(alias).get(business_id=claim["attemptId"])
            job = JobRow.objects.using(alias).get(business_id=attempt.job_id)
            AttemptRow.objects.using(alias).filter(pk=attempt.pk).update(
                phase="FINISHED", outcome_value="FAILED", has_outcome=True
            )
            JobRow.objects.using(alias).filter(pk=job.pk).update(
                state="QUEUED", outcome_value="", has_outcome=False
            )
            return job.case_execution_id

        failed_case = await run_orm_transaction(alias, record_failed_retry)
    account = (
        await c.post(f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Reaper"})
    ).json()["data"]
    token = (
        await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts/{account['id']}/tokens",
            json={"purpose": "MAINTENANCE", "operations": ["expired-leases/reap"]},
        )
    ).json()["data"]["token"]
    alias = orm_alias(db.settings)

    def backdate_run():
        run = RunRow.objects.using(alias).get()
        assert (
            RunRow.objects.using(alias)
            .filter(pk=run.pk)
            .update(created_at=Now() - timedelta(minutes=31))
            == 1
        )
        return run.business_id

    run_id = await run_orm_transaction(alias, backdate_run)
    if cancellation == "RUN_TIMEOUT":
        response = await c.post(
            "/internal/v1/maintenance/expired-leases/reap",
            json={"workspaceId": ws, "limit": 10},
            headers={"Authorization": "Bearer " + token, "Idempotency-Key": str(uuid4())},
        )
    else:
        response = await c.post(
            f"/api/v1/workspaces/{ws}/runs/{run_id}/cancel", json={"reason": "Cancel queued retry"}
        )
    assert response.status_code == 200, response.text
    alias = orm_alias(db.settings)

    def verify_case_outcomes():
        run = RunRow.objects.using(alias).get()
        assert (run.state, run.outcome, run.reason_code) == (
            "FINISHED",
            "FAILED" if retry else "CANCELLED",
            cancellation,
        )
        for job in JobRow.objects.using(alias).all():
            expected = "FAILED" if job.case_execution_id == failed_case else "CANCELLED"
            execution = CaseExecutionRow.objects.using(alias).get(business_id=job.case_execution_id)
            assert (
                (job.state, job.outcome)
                == (execution.state, execution.outcome)
                == ("FINISHED", expected)
            )
        assert [attempt.outcome for attempt in AttemptRow.objects.using(alias).all()] == (
            ["FAILED"] if retry else []
        )

    await run_orm_connection(alias, verify_case_outcomes)


async def test_claim_scans_past_multiple_pages_of_ineligible_older_jobs(site):

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    offline, eligible = await device(c, ws), await device(c, ws)
    older = await queued_browser_jobs(c, db, ws, 205)
    newer = await queued_browser_jobs(c, db, ws, 1)
    alias = orm_alias(db.settings)

    def restrict_claim_devices():
        # Restrict the old job to being claimable by another device, verifying the current device can skip over
        # multiple pages of ineligible jobs.
        jobs = JobRow.objects.using(alias)
        for identities, binding in ((older, offline), (newer, eligible)):
            for job in jobs.filter(business_id__in=identities):
                jobs.filter(pk=job.pk).update(
                    required_capabilities={
                        **job.required_capabilities,
                        "runtimeIds": [binding["runnerId"]],
                    }
                )

    await run_orm_transaction(alias, restrict_claim_devices)
    reply = await c.post(
        "/api/v1/runtime/jobs/claim", json=claim_body(eligible), headers=auth(eligible)
    )
    assert reply.status_code == 200, reply.text
    assert reply.json()["data"]["jobId"] == newer[0]
    assert await AttemptRow.objects.using(orm_alias(db.settings)).acount() == 1


@pytest.mark.parametrize("maintenance_first", [False, True])
async def test_expired_unactivated_claim_closes_once_across_api_nodes(site, maintenance_first):
    """Verify that two interface nodes concurrently replaying the same expired unactivated request close it only once.

    Remaining compatible with a legacy receipt saved after the maintenance flow harvests it first.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    await queued_browser_jobs(c, db, ws, 1)
    data, path = claim_body(d), "/api/v1/runtime/jobs/claim"
    first = (await c.post(path, json=data, headers=auth(d))).json()["data"]
    await expire_attempts(db)
    if maintenance_first:
        account = (
            await c.post(f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Lease reaper"})
        ).json()["data"]
        token = (
            await c.post(
                f"/api/v1/workspaces/{ws}/service-accounts/{account['id']}/tokens",
                json={"purpose": "MAINTENANCE", "operations": ["expired-leases/reap"]},
            )
        ).json()["data"]["token"]
        reaped = await c.post(
            "/internal/v1/maintenance/expired-leases/reap",
            json={"workspaceId": ws, "limit": 10},
            headers={"Authorization": "Bearer " + token, "Idempotency-Key": str(uuid4())},
        )
        assert reaped.status_code == 200, reaped.text
        alias = orm_alias(db.settings)

        def record_ambiguous_outcome():
            rows = AttemptRow.objects.using(alias).filter(business_id=first["attemptId"])
            attempt = rows.get()
            assert attempt.facts["errorCode"] == "UNACTIVATED_CLAIM_CLOSED"
            # Keep the capacity and original claim association, verifying that a lost worker outcome still strictly
            # checks the actual stop fact.
            rows.update(facts={**attempt.facts, "cleanup": "UNKNOWN", "errorCode": "WORKER_LOST"})

        await run_orm_transaction(alias, record_ambiguous_outcome)
    alias = orm_alias(db.settings)

    def make_proof_ambiguous():
        rows = AttemptRow.objects.using(alias).filter(business_id=first["attemptId"])
        attempt = rows.get()
        if maintenance_first:
            rows.update(facts={**attempt.facts, "processStopped": False})
        else:
            rows.update(phase="PREPARING")
        return attempt.phase, attempt.facts

    previous_phase, previous_facts = await run_orm_transaction(alias, make_proof_ambiguous)
    ambiguous = await c.post(path, json=data, headers=auth(d))
    assert ambiguous.status_code == 409 and ambiguous.json()["code"] == "LEASE_EXPIRED"
    alias = orm_alias(db.settings)

    def restore_proof():
        rows = AttemptRow.objects.using(alias).filter(business_id=first["attemptId"])
        assert rows.get().capacity_state == ("RELEASED" if maintenance_first else "HELD")
        rows.update(phase=previous_phase, facts=previous_facts)

    await run_orm_transaction(alias, restore_proof)

    conflict = await c.post(path, json={**data, "availableSlots": 0}, headers=auth(d))
    assert conflict.status_code == 409 and conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"

    replies = await asyncio.gather(
        c.post(path, json=data, headers=auth(d)),
        reconcile_on_peer(c, db, path, data, auth(d)),
    )
    for reply in replies:
        assert reply.status_code == 409, reply.text
        assert reply.json()["code"] == "UNACTIVATED_CLAIM_CLOSED"
        assert reply.json()["details"] == {"clientRequestId": data["clientRequestId"]}
    alias = orm_alias(db.settings)

    def verify_single_closure():
        attempt = AttemptRow.objects.using(alias).get()
        job = JobRow.objects.using(alias).get(business_id=attempt.job_id)
        case = CaseExecutionRow.objects.using(alias).get(business_id=job.case_execution_id)
        run = RunRow.objects.using(alias).get(business_id=job.run_id)
        assert attempt.business_id == job.active_attempt_id == first["attemptId"]
        assert attempt.activated_at is None and attempt.phase == "FINISHED"
        assert attempt.capacity_state == "RELEASED" and attempt.outcome == "ERROR"
        assert all((row.state, row.outcome) == ("FINISHED", "ERROR") for row in (job, case, run))
        assert set(ResourceLeaseRow.objects.using(alias).values_list("state", flat=True)) == {
            "RELEASED"
        }
        assert set(CapacityPoolRow.objects.using(alias).values_list("used", flat=True)) == {0}

    await run_orm_connection(alias, verify_single_closure)
    activate = await c.post(
        f"/api/v1/runtime/attempts/{first['attemptId']}/activate",
        json={k: first[k] for k in ("leaseToken", "fencingToken")},
        headers=auth(d),
    )
    assert activate.status_code == 409 and activate.json()["code"] == "LEASE_EXPIRED"

    await queued_browser_jobs(c, db, ws, 1)
    next_claim = await c.post(path, json=claim_body(d), headers=auth(d))
    assert (
        next_claim.status_code == 200
        and next_claim.json()["data"]["attemptId"] != first["attemptId"]
    )
    replay = await c.post(path, json=data, headers=auth(d))
    assert replay.status_code == 409 and replay.json()["code"] == "UNACTIVATED_CLAIM_CLOSED"
    pools = CapacityPoolRow.objects.using(orm_alias(db.settings)).values_list("used", flat=True)
    assert {used async for used in pools} == {1}


async def test_reaper_isolates_inconsistent_claim_without_rolling_back_other_expiries(site):
    """Make one expired claim's capacity ledger mismatch, verifying reclamation quarantines it.

    Commits another normal expired reclamation, refusing a whole rollback that masks progress.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    one, two = await device(c, ws), await device(c, ws)
    await queued_browser_jobs(c, db, ws, 2)
    path, req = "/api/v1/runtime/jobs/claim", claim_body(one)
    first = (await c.post(path, json=req, headers=auth(one))).json()["data"]
    second = (await c.post(path, json=claim_body(two), headers=auth(two))).json()["data"]
    key = f"02/runtime/{one['runnerId']}"
    alias = orm_alias(db.settings)

    def distort_capacity():
        # Keep the capacity reservation row's held state but zero the device-pool count, verifying reclamation
        # refuses to touch a mismatched ledger that would violate the non-negative constraint.
        assert CapacityPoolRow.objects.using(alias).filter(key=key).update(used=0) == 1
        AttemptRow.objects.using(alias).update(lease_expires_at=Now() - timedelta(seconds=1))

    await run_orm_transaction(alias, distort_capacity)
    refused = await c.post(path, json=req, headers=auth(one))
    assert refused.status_code == 409 and refused.json()["code"] == "CAPACITY_INCONSISTENT"
    attempt = await AttemptRow.objects.using(orm_alias(db.settings)).aget(
        business_id=first["attemptId"]
    )
    assert attempt.phase == "LEASED"
    account = (
        await c.post(f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Lease reaper"})
    ).json()["data"]
    token = (
        await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts/{account['id']}/tokens",
            json={"purpose": "MAINTENANCE", "operations": ["expired-leases/reap"]},
        )
    ).json()["data"]["token"]
    maintenance = "/internal/v1/maintenance/expired-leases/reap"
    args = {"workspaceId": ws, "limit": 10}
    headers = {"Authorization": "Bearer " + token, "Idempotency-Key": str(uuid4())}
    reaped = await c.post(maintenance, json=args, headers=headers)
    assert reaped.status_code == 200 and reaped.json()["data"]["processedCount"] == 2
    repeated = await reconcile_on_peer(c, db, maintenance, args, headers)
    assert repeated.status_code == 200 and repeated.json()["data"] == reaped.json()["data"]
    conflict = await c.post(maintenance, json={**args, "limit": 5}, headers=headers)
    assert conflict.status_code == 409 and conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
    event = await AuditRow.objects.using(orm_alias(db.settings)).aget(
        business_id=repeated.headers["X-Request-Id"]
    )
    assert event.action == "http.service.200.post.expired-leases/reap"
    assert (event.actor_id, event.workspace_id) == (account["id"], ws)
    alias = orm_alias(db.settings)

    def verify_isolated_reaping():
        bad = AttemptRow.objects.using(alias).get(business_id=first["attemptId"])
        good = AttemptRow.objects.using(alias).get(business_id=second["attemptId"])
        assert bad.capacity_state == "QUARANTINED" and bad.facts["errorCode"] == "WORKER_LOST"
        assert (
            good.capacity_state == "RELEASED"
            and good.facts["errorCode"] == "UNACTIVATED_CLAIM_CLOSED"
        )
        lease = ResourceLeaseRow.objects.using(alias).get(attempt_id=bad.business_id, pool_key=key)
        assert lease.state == "QUARANTINED"
        assert CapacityPoolRow.objects.using(alias).get(key="00/global/browser").used == 1

    await run_orm_connection(alias, verify_isolated_reaping)
    replay = await c.post(path, json=req, headers=auth(one))
    assert replay.status_code == 409 and replay.json()["code"] == "LEASE_EXPIRED"

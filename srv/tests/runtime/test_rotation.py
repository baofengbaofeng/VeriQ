from datetime import timedelta
from django.db.models.functions import Now
from srv.accounts.models import EmployeeRow
from srv.devices.models import RuntimeRow, RuntimeTokenRow
from srv.persistence.django_orm import orm_alias
import asyncio
import secrets
from uuid import uuid4
from test_grants import ready, enroll


async def test_exact_rotation_recovery_does_not_restore_old_device_authority(site):

    c, db, ws = await ready(site)
    credential = await enroll(c, ws)
    old = credential["deviceToken"]
    headers = {"Authorization": "Bearer " + old}
    path = "/api/v1/runtime/token/rotate"
    body = {"clientRequestId": str(uuid4()), "replacementToken": secrets.token_urlsafe(32)}
    replies = await asyncio.gather(*[c.post(path, json=body, headers=headers) for _ in range(2)])
    assert [r.status_code for r in replies] == [200, 200]
    assert replies[0].json()["data"] == replies[1].json()["data"]
    assert replies[0].json()["data"]["deviceToken"] == body["replacementToken"]
    assert (await c.get("/api/v1/runtime/self", headers=headers)).status_code == 401
    for bad in [
        dict(body, clientRequestId=str(uuid4())),
        dict(body, replacementToken=secrets.token_urlsafe(32)),
    ]:
        assert (await c.post(path, json=bad, headers=headers)).status_code == 401
    successor = {"Authorization": "Bearer " + body["replacementToken"]}
    assert (await c.get("/api/v1/runtime/self", headers=successor)).status_code == 200
    rows = RuntimeTokenRow.objects.using(orm_alias(db.settings)).values_list(
        "token_hash", "rotation_request_id", "successor_hash"
    )
    persisted = [row async for row in rows]
    assert persisted and all(
        old not in str(row) and body["replacementToken"] not in str(row) for row in persisted
    )
    rotated = await c.post(path, json={}, headers=successor)
    assert rotated.status_code == 200
    assert (await c.post(path, json=body, headers=headers)).status_code == 401
    current = {"Authorization": "Bearer " + rotated.json()["data"]["deviceToken"]}
    issuer = await c.get("/api/v1/runtime/issuer", headers=current)
    assert (issuer.status_code, issuer.json()["code"]) == (503, "ISSUER_UNAVAILABLE")
    assert (await c.get("/api/v1/runtime/issuer")).status_code == 401
    assert (await c.post("/api/v1/runtime/logout", json={}, headers=current)).status_code == 200
    assert (await c.get("/api/v1/runtime/self", headers=current)).status_code == 401


async def test_rotation_recovery_rejects_expired_successor_revoked_owner_and_same_token(site):
    c, db, ws = await ready(site)
    credential = await enroll(c, ws)
    headers = {"Authorization": "Bearer " + credential["deviceToken"]}
    path = "/api/v1/runtime/token/rotate"
    body = {"clientRequestId": str(uuid4()), "replacementToken": credential["deviceToken"]}
    assert (await c.post(path, json=body, headers=headers)).status_code == 400
    body["replacementToken"] = secrets.token_urlsafe(32)
    assert (await c.post(path, json=body, headers=headers)).status_code == 200
    await (
        RuntimeTokenRow.objects.using(orm_alias(db.settings))
        .filter(revoked=False)
        .aupdate(expires_at=Now() - timedelta(seconds=1))
    )
    assert (await c.post(path, json=body, headers=headers)).status_code == 401
    credential = await enroll(c, ws)
    headers = {"Authorization": "Bearer " + credential["deviceToken"]}
    body = {"clientRequestId": str(uuid4()), "replacementToken": secrets.token_urlsafe(32)}
    assert (await c.post(path, json=body, headers=headers)).status_code == 200
    revoke = f"/api/v1/workspaces/{ws}/runtimes/{credential['runnerId']}/revoke"
    assert (await c.post(revoke)).status_code == 415
    invalid = await c.post(revoke, json={"unexpected": True})
    assert invalid.status_code == 400 and invalid.json()["code"] == "INVALID_REQUEST"
    assert (await c.post(path, json=body, headers=headers)).status_code == 200
    assert (await c.post(revoke, json={})).status_code == 200
    assert (await c.post(path, json=body, headers=headers)).status_code == 401


async def test_exact_recovery_rechecks_current_owner_after_successor_was_issued(site):
    c, db, ws = await ready(site)
    credential = await enroll(c, ws)
    headers = {"Authorization": "Bearer " + credential["deviceToken"]}
    body = {"clientRequestId": str(uuid4()), "replacementToken": secrets.token_urlsafe(32)}
    path = "/api/v1/runtime/token/rotate"
    assert (await c.post(path, json=body, headers=headers)).status_code == 200
    alias = orm_alias(db.settings)
    runtime = await RuntimeRow.objects.using(alias).aget(business_id=credential["runnerId"])
    await (
        EmployeeRow.objects.using(alias)
        .filter(business_id=runtime.owner_user_id)
        .aupdate(disabled=True)
    )
    assert (await c.post(path, json=body, headers=headers)).status_code == 401
    assert (
        await c.get(
            "/api/v1/runtime/self", headers={"Authorization": "Bearer " + body["replacementToken"]}
        )
    ).status_code == 401

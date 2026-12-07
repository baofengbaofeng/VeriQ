"""Verify how device authentication, the first claim, and replay of historical requests affect the online timestamp.

Platform inventory, observing the device's current public state through HTTP.
"""

from datetime import timedelta
from django.db.models.functions import Now
from srv.devices.models import RuntimeRow
from srv.persistence.django_orm import orm_alias
from uuid import uuid4


from test_grants import ready, enroll, CAPABILITIES


async def test_presence_is_recent_authenticated_claim_not_registration_or_get(site):
    """After enrollment, an authenticated claim is required to refresh the online timestamp.

    After advancing database time, both inventory reads and an expired heartbeat must remain offline.
    """
    c, db, ws = await ready(site)
    d = await enroll(c, ws)
    headers = {"Authorization": "Bearer " + d["deviceToken"]}
    info = (await c.get("/api/v1/runtime/self", headers=headers)).json()["data"]
    assert info["status"] == "OFFLINE" and "lastSeenAt" not in info
    response = await c.post(
        "/api/v1/runtime/jobs/claim",
        headers=headers,
        json={
            "runnerId": d["runnerId"],
            "clientRequestId": str(uuid4()),
            "capabilities": CAPABILITIES,
            "availableSlots": 1,
        },
    )
    assert response.status_code == 204
    info = (await c.get("/api/v1/runtime/self", headers=headers)).json()["data"]
    assert info["status"] == "ONLINE"
    assert info["lastSeenAt"]
    await (
        RuntimeRow.objects.using(orm_alias(db.settings))
        .filter(business_id=d["runnerId"])
        .aupdate(last_seen_at=Now() - timedelta(seconds=61))
    )
    assert (await c.get("/api/v1/runtime/self", headers=headers)).json()["data"][
        "status"
    ] == "OFFLINE"
    assert (
        await c.post(
            f"/api/v1/runtime/attempts/{uuid4()}/heartbeat",
            headers=headers,
            json={"leaseToken": "x" * 43, "fencingToken": 1, "progress": {"phase": "RUNNING"}},
        )
    ).status_code in [403, 404, 409]
    assert (await c.get("/api/v1/runtime/self", headers=headers)).json()["data"][
        "status"
    ] == "OFFLINE"


async def test_fresh_authenticated_claim_corrects_legacy_mac_architecture_only(site):
    """Correct the architecture in the legacy inventory with the first claim from an authenticated device.

    Verify that replay, cross-device, and version-mismatch cases all preserve the original record.
    """
    client, _, workspace = await ready(site)
    legacy = {**CAPABILITIES, "os": "darwin"}
    credential = await enroll(client, workspace, private=False, capabilities=legacy)
    assert (
        await client.put(
            f"/api/v1/workspaces/{workspace}/runtimes/{credential['runnerId']}/trust",
            json={"trustStatus": "MANAGED", "allowCredentialDelivery": True},
        )
    ).status_code == 200
    headers = {"Authorization": "Bearer " + credential["deviceToken"]}
    path = "/api/v1/runtime/jobs/claim"

    async def inventory():
        response = await client.get("/api/v1/runtime/self", headers=headers)
        assert response.status_code == 200
        return response.json()["data"]

    def claim(capabilities):
        return {
            "runnerId": credential["runnerId"],
            "clientRequestId": str(uuid4()),
            "availableSlots": 0,
            "capabilities": capabilities,
        }

    before = await inventory()
    assert before["trustStatus"] == "MANAGED" and before["allowCredentialDelivery"]
    old_request = claim(legacy)
    assert (await client.post(path, json=old_request, headers=headers)).status_code == 204
    updated = claim({**legacy, "arch": "arm64", "jobKinds": ["CLEANUP"]})
    assert (await client.post(path, json=updated)).status_code == 401
    assert (
        await client.post(path, json={**updated, "runnerId": str(uuid4())}, headers=headers)
    ).status_code == 403
    wrong_engine = claim({**legacy, "arch": "arm64", "engineVersion": "0.2.0"})
    assert (await client.post(path, json=wrong_engine, headers=headers)).status_code == 204
    assert (await inventory())["capabilities"] == legacy
    assert (await client.post(path, json=updated, headers=headers)).status_code == 204
    assert (await client.post(path, json=old_request, headers=headers)).status_code == 204
    assert (await client.post(path, json=updated, headers=headers)).status_code == 204
    after = await inventory()
    assert after["capabilities"] == {**legacy, "arch": "arm64"}
    for field in before.keys() - {"status", "lastSeenAt", "capabilities"}:
        assert after[field] == before[field]

    await assert_linux_inventory_unchanged(client, workspace, updated)


async def assert_linux_inventory_unchanged(client, workspace, mac_claim):
    """Separately enroll a Linux device recognized by the server.

    Verify that a claim carrying another platform's architecture does not change that device's existing
    capability record.
    """
    linux = await enroll(client, workspace)
    linux_headers = {"Authorization": "Bearer " + linux["deviceToken"]}
    cross_platform = {**mac_claim, "clientRequestId": str(uuid4()), "runnerId": linux["runnerId"]}
    assert (
        await client.post("/api/v1/runtime/jobs/claim", json=cross_platform, headers=linux_headers)
    ).status_code == 204
    info = (await client.get("/api/v1/runtime/self", headers=linux_headers)).json()["data"]
    assert info["capabilities"] == CAPABILITIES

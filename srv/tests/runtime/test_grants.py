from datetime import timedelta
from django.db.models.functions import Now
from srv.core.problem import Problem
from srv.devices.models import RuntimeEnrollmentRow, RuntimeTokenRow
from srv.execution.services.dispatch_orm import check_runtime_dispatch
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.workspaces.models import ServiceTokenRow
from srv.workspaces.services.access_orm import authorize_workspace_member
import asyncio

import pytest
from test_auth import setup, login
from test_workspace import workspace, new_member, client

CAPABILITIES = {"engineVersion": "0.1.0", "os": "linux", "arch": "x64", "browsers": ["chromium"]}


async def begin(c, **extra):
    r = await c.post(
        "/api/v1/runtime/enrollments",
        json={
            "name": "Private laptop",
            "location": "CONNECTED_LOCAL",
            "capabilities": CAPABILITIES,
            **extra,
        },
    )
    assert r.status_code == 201, r.text
    return r.json()["data"]


async def enroll(c, ws, *, private=True, users=None, capabilities=None):
    device = await begin(c, capabilities=CAPABILITIES if capabilities is None else capabilities)
    approved = await c.post(
        f"/api/v1/runtime/enrollments/{device['id']}/approve",
        json={
            "userCode": device["userCode"],
            "workspaceId": ws,
            "private": private,
            "sharedWithUserIds": users or [],
        },
    )
    assert approved.status_code == 200, approved.text
    r = await c.post("/api/v1/runtime/enrollments/poll", json={"deviceCode": device["deviceCode"]})
    assert r.status_code == 200, r.text
    return r.json()["data"]


async def ready(site):
    c, db = site
    await setup(c)
    await login(c)
    return c, db, await workspace(c)


async def test_private_owner_consent_current_grants_and_real_token_revocation(site):
    c, db, ws = await ready(site)
    await new_member(c, ws, role="ADMIN")
    async with client(c, "member@example.com") as owner:
        credential = await enroll(owner, ws)
        rid = credential["runnerId"]
        base = f"/api/v1/workspaces/{ws}/runtimes/{rid}"
        # Neither a system administrator nor a Workspace owner can read another person's private device;
        # device-ownership checks must not be implicitly bypassed because the requester has an admin identity.
        assert (await c.get(base)).status_code == 403
        assert (
            await c.put(
                base + "/grants",
                json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
            )
        ).status_code == 403
        assert (
            await c.put(
                base + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": True}
            )
        ).status_code == 403
        row = (await owner.get(base)).json()["data"]
        assert row["status"] == "OFFLINE" and row["trustStatus"] == "USER_REGISTERED"
        assert "lastSeenAt" not in row

        actor = (await c.get("/api/v1/account")).json()["data"]["id"]
        alias = orm_alias(db.settings)

        def dispatch():
            workspace = authorize_workspace_member(alias, actor, ws)
            return check_runtime_dispatch(alias, actor, workspace, [rid])

        with pytest.raises(Problem) as denied:
            await run_orm_transaction(alias, dispatch, lock_installation=True)
        assert denied.value.status == 403
        shared = await owner.put(
            base + "/grants", json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True}
        )
        assert shared.status_code == 200, shared.text
        assert (
            await owner.put(
                base + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": True}
            )
        ).status_code == 403
        assert (
            await c.put(
                base + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": True}
            )
        ).status_code == 200
        selected = await run_orm_transaction(alias, dispatch, lock_installation=True)
        assert [row.business_id for row in selected] == [rid]
        headers = {"Authorization": "Bearer " + credential["deviceToken"]}
        assert (await c.get("/api/v1/runtime/self", headers=headers)).status_code == 200
        revoked = await owner.post(base + "/revoke", json={})
        assert revoked.status_code == 200
        assert (await c.get("/api/v1/runtime/self", headers=headers)).status_code == 401


async def test_enrollment_secrets_separated_single_use_and_rotation(site):
    c, db, ws = await ready(site)
    d = await begin(c)
    assert d["userCode"] != d["deviceCode"] and len(d["deviceCode"]) >= 43
    assert d["deviceCode"] not in d["verificationUrl"]
    poll = "/api/v1/runtime/enrollments/poll"
    assert (await c.post(poll, json={"deviceCode": d["userCode"]})).status_code == 401
    pending = await c.post(poll, json={"deviceCode": d["deviceCode"]})
    assert pending.status_code == 409 and pending.json()["code"] == "ENROLLMENT_PENDING"
    approval = {
        "userCode": d["userCode"],
        "workspaceId": ws,
        "private": True,
        "sharedWithUserIds": [],
    }
    path = f"/api/v1/runtime/enrollments/{d['id']}/approve"
    results = await asyncio.gather(c.post(path, json=approval), c.post(path, json=approval))
    assert sorted(r.status_code for r in results) == [200, 409]
    results = await asyncio.gather(
        *[c.post(poll, json={"deviceCode": d["deviceCode"]}) for _ in range(2)]
    )
    assert sorted(r.status_code for r in results) == [200, 401]
    token = next(r.json()["data"] for r in results if r.status_code == 200)["deviceToken"]
    headers = {"Authorization": "Bearer " + token}
    rotated = await c.post("/api/v1/runtime/token/rotate", json={}, headers=headers)
    assert rotated.status_code == 200, rotated.text
    assert (await c.get("/api/v1/runtime/self", headers=headers)).status_code == 401
    new = rotated.json()["data"]["deviceToken"]
    assert (
        await c.get("/api/v1/runtime/self", headers={"Authorization": "Bearer " + new})
    ).status_code == 200
    hashes = RuntimeTokenRow.objects.using(orm_alias(db.settings)).values_list(
        "token_hash", flat=True
    )
    rows = [value async for value in hashes]
    assert token not in rows and new not in rows and all(len(value) == 64 for value in rows)


async def test_expiry_membership_removal_and_client_trust_rejected(site):
    c, db, ws = await ready(site)
    assert (
        await c.post(
            "/api/v1/runtime/enrollments",
            json={
                "name": "Bad",
                "location": "CONNECTED_LOCAL",
                "capabilities": CAPABILITIES,
                "trustStatus": "MANAGED",
            },
        )
    ).status_code == 400
    uid = await new_member(c, ws, role="EXECUTOR")
    async with client(c, "member@example.com") as member:
        d = await begin(member)
        await (
            RuntimeEnrollmentRow.objects.using(orm_alias(db.settings))
            .filter(business_id=d["id"])
            .aupdate(expires_at=Now() - timedelta(seconds=1))
        )
        assert (
            await member.post(
                f"/api/v1/runtime/enrollments/{d['id']}/approve",
                json={
                    "userCode": d["userCode"],
                    "workspaceId": ws,
                    "private": True,
                    "sharedWithUserIds": [],
                },
            )
        ).status_code == 401
        credentials = await enroll(member, ws)
        headers = {"Authorization": "Bearer " + credentials["deviceToken"]}
        assert (await member.get("/api/v1/runtime/self", headers=headers)).status_code == 200
        assert (await c.delete(f"/api/v1/workspaces/{ws}/members/{uid}")).status_code == 200
        assert (await member.get("/api/v1/runtime/self", headers=headers)).status_code == 401


async def test_cross_workspace_grants_and_private_rollback_of_trust(site):
    c, _, ws = await ready(site)
    other = await workspace(c, "other")
    outsider = await new_member(c, other, role="EXECUTOR")
    credential = await enroll(c, ws, private=False)
    rid = credential["runnerId"]
    base = f"/api/v1/workspaces/{ws}/runtimes/{rid}"
    assert (
        await c.put(
            base + "/grants",
            json={"workspaceId": other, "userIds": [], "sharedWithWorkspace": True},
        )
    ).status_code == 422
    assert (
        await c.put(
            base + "/grants",
            json={"workspaceId": ws, "userIds": [outsider], "sharedWithWorkspace": False},
        )
    ).status_code == 422
    assert (
        await c.put(
            base + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": True}
        )
    ).status_code == 200
    private = await c.put(
        base + "/grants", json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": False}
    )
    assert private.status_code == 200
    assert private.json()["data"]["trustStatus"] == "USER_REGISTERED"
    assert private.json()["data"]["allowCredentialDelivery"] is False
    listed = await c.get(f"/api/v1/workspaces/{ws}/runtimes?size=1")
    assert listed.status_code == 200 and len(listed.json()["data"]["items"]) == 1
    assert (await c.get(f"/api/v1/workspaces/{ws}/runtimes?size=101")).status_code == 400


async def test_service_account_bootstrap_current_scope_and_disable(site):
    c, _, ws = await ready(site)
    base = f"/api/v1/workspaces/{ws}/service-accounts"
    created = await c.post(base, json={"name": "Deployment"})
    assert created.status_code == 201, created.text
    sid = created.json()["data"]["id"]
    issued = await c.post(base + f"/{sid}/tokens", json={"purpose": "RUNTIME_ENROLLMENT"})
    assert issued.status_code == 201, issued.text
    secret = issued.json()["data"]["token"]
    payload = {"name": "Cloud worker", "capabilities": CAPABILITIES, "sharedWithWorkspace": True}
    headers = {"Authorization": "Bearer " + secret}
    results = await asyncio.gather(
        *[
            c.post("/api/v1/runtime/enrollments/service", json=payload, headers=headers)
            for _ in range(2)
        ]
    )
    assert sorted(r.status_code for r in results) == [201, 401]
    credential = next(r.json()["data"] for r in results if r.status_code == 201)
    device = {"Authorization": "Bearer " + credential["deviceToken"]}
    info = await c.get("/api/v1/runtime/self", headers=device)
    assert info.status_code == 200
    assert info.json()["data"]["ownerType"] == "SERVICE_ACCOUNT"
    assert info.json()["data"]["ownerId"] == sid
    assert info.json()["data"]["trustStatus"] == "USER_REGISTERED"
    other = await workspace(c, "other")
    assert (
        await c.get(f"/api/v1/workspaces/{other}/runtimes/{credential['runnerId']}")
    ).status_code == 404
    assert (
        await c.post(base + f"/{sid}/tokens", json={"purpose": "MAINTENANCE"})
    ).status_code == 400
    disabled = await c.post(base + f"/{sid}/disable", json={})
    assert disabled.status_code == 200
    assert (await c.get("/api/v1/runtime/self", headers=device)).status_code == 401
    assert (
        await c.post(base + f"/{sid}/tokens", json={"purpose": "RUNTIME_ENROLLMENT"})
    ).status_code == 403
    await new_member(c, ws)
    async with client(c, "member@example.com") as member:
        assert (await member.get(base)).status_code == 403
        assert (await member.post(base, json={"name": "Forbidden"})).status_code == 403


async def test_pending_poll_rate_limit_and_token_expiry(site):
    c, db, ws = await ready(site)
    d = await begin(c)
    path = "/api/v1/runtime/enrollments/poll"
    assert (await c.post(path, json={"deviceCode": d["deviceCode"]})).status_code == 409
    assert (await c.post(path, json={"deviceCode": d["deviceCode"]})).status_code == 429
    credential = await enroll(c, ws)
    await (
        RuntimeTokenRow.objects.using(orm_alias(db.settings))
        .all()
        .aupdate(expires_at=Now() - timedelta(seconds=1))
    )
    assert (
        await c.get(
            "/api/v1/runtime/self", headers={"Authorization": "Bearer " + credential["deviceToken"]}
        )
    ).status_code == 401


async def test_service_bootstrap_expiry_revoke_and_cannot_cross_scope(site):
    c, db, ws = await ready(site)
    base = f"/api/v1/workspaces/{ws}/service-accounts"
    account = (await c.post(base, json={"name": "Build deployment"})).json()["data"]
    token = (
        await c.post(base + f"/{account['id']}/tokens", json={"purpose": "RUNTIME_ENROLLMENT"})
    ).json()["data"]
    payload = {"name": "Expired", "capabilities": CAPABILITIES, "sharedWithWorkspace": False}
    await (
        ServiceTokenRow.objects.using(orm_alias(db.settings))
        .filter(business_id=token["id"])
        .aupdate(expires_at=Now() - timedelta(seconds=1))
    )
    assert (
        await c.post(
            "/api/v1/runtime/enrollments/service",
            json=payload,
            headers={"Authorization": "Bearer " + token["token"]},
        )
    ).status_code == 401
    token = (
        await c.post(base + f"/{account['id']}/tokens", json={"purpose": "RUNTIME_ENROLLMENT"})
    ).json()["data"]
    assert (
        await c.post(base + f"/{account['id']}/tokens/{token['id']}/revoke", json={})
    ).status_code == 200
    assert (
        await c.post(
            "/api/v1/runtime/enrollments/service",
            json=payload,
            headers={"Authorization": "Bearer " + token["token"]},
        )
    ).status_code == 401
    other = await workspace(c, "unrelated")
    assert (
        await c.post(
            f"/api/v1/workspaces/{other}/service-accounts/{account['id']}/tokens",
            json={"purpose": "RUNTIME_ENROLLMENT"},
        )
    ).status_code == 404
    assert (
        not await ServiceTokenRow.objects.using(orm_alias(db.settings))
        .filter(token_hash=token["token"])
        .aexists()
    )


async def test_inspection_csrf_token_scope_and_unsupported_methods(site):
    c, _, ws = await ready(site)
    d = await begin(c)
    inspect_path = "/api/v1/runtime/enrollments/inspect"
    body = {"userCode": d["userCode"]}
    r = await c.post(inspect_path, json=body)
    assert r.status_code == 200 and r.json()["data"]["name"] == "Private laptop"
    assert d["deviceCode"] not in r.text
    denied = await c.post(inspect_path, json=body, headers={"X-CSRF-Token": ""})
    assert (denied.status_code, denied.json()["code"]) == (403, "CSRF_FORBIDDEN")
    await new_member(c, ws, role="VIEWER")
    async with client(c, "member@example.com") as viewer:
        denied = await viewer.post(
            f"/api/v1/runtime/enrollments/{d['id']}/approve",
            json={
                "userCode": d["userCode"],
                "workspaceId": ws,
                "private": True,
                "sharedWithUserIds": [],
            },
        )
        assert denied.status_code == 403 and denied.json()["code"] == "WORKSPACE_FORBIDDEN"
    credential = await enroll(c, ws)
    headers = {"Authorization": "Bearer " + credential["deviceToken"]}
    mixed = await c.post(
        "/api/v1/runtime/enrollments/inspect", json={"userCode": d["userCode"]}, headers=headers
    )
    assert mixed.status_code == 401 and mixed.json()["code"] == "EMPLOYEE_SESSION_REQUIRED"
    # Use the same device token to access the Web management interface and internal Runtime interface,
    # verifying that device identity authenticates only the latter and that logout invalidates the token.
    import httpx

    async with httpx.AsyncClient(base_url=c.base_url, headers=headers) as native:
        assert (await native.get(f"/api/v1/workspaces/{ws}/runtimes")).status_code == 401
        inspected = await native.post(
            "/api/v1/runtime/enrollments/inspect", json={"userCode": d["userCode"]}
        )
        assert (
            inspected.status_code == 401 and inspected.json()["code"] == "EMPLOYEE_SESSION_REQUIRED"
        )
        assert (await native.get("/api/v1/runtime/self")).status_code == 200
        assert (await native.post("/api/v1/runtime/self", json={})).status_code == 405
        assert (await native.get("/api/v1/runtime/token/rotate")).status_code == 405
        assert (await native.post("/api/v1/runtime/logout", json={})).status_code == 200
        assert (await native.get("/api/v1/runtime/self")).status_code == 401
    # Earlier device enrollment used the fixture's default same-origin Origin; here pass a foreign Origin
    # explicitly to verify the same entry point returns 403.
    assert (
        await c.post(
            "/api/v1/runtime/enrollments",
            json={"name": "x", "location": "CONNECTED_LOCAL", "capabilities": CAPABILITIES},
            headers={"Origin": "https://other.example"},
        )
    ).status_code == 403


async def test_runtime_routes_reject_wrong_methods_before_argument_dispatch(site):
    c, _, ws = await ready(site)
    rid = "11111111-1111-4111-8111-111111111111"
    for method, path in [
        ("put", f"/api/v1/workspaces/{ws}/runtimes"),
        ("post", f"/api/v1/workspaces/{ws}/runtimes"),
        ("put", f"/api/v1/workspaces/{ws}/service-accounts/{rid}/tokens"),
        ("get", f"/api/v1/workspaces/{ws}/service-accounts/{rid}/disable"),
    ]:
        response = await c.request(method, path, json={})
        assert response.status_code == 405, response.text


async def test_hardware_trust_and_workspace_secret_delivery_need_distinct_authorities(site):
    c, _, ws = await ready(site)
    global_id = await new_member(c, ws, email="security@example.com", role="VIEWER")
    await new_member(c, ws, email="project-admin@example.com", role="ADMIN")
    assert (
        await c.patch(f"/api/v1/admin/users/{global_id}", json={"systemAdmin": True})
    ).status_code == 200
    credential = await enroll(c, ws, private=False)
    base = f"/api/v1/workspaces/{ws}/runtimes/{credential['runnerId']}"
    async with (
        client(c, "security@example.com") as security,
        client(c, "project-admin@example.com") as manager,
    ):
        for role in ["VIEWER", "EDITOR"]:
            assert (
                await c.put(
                    f"/api/v1/workspaces/{ws}/members/{global_id}",
                    json={"role": role, "status": "ACTIVE"},
                )
            ).status_code == 200
            denied = await security.put(
                base + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": True}
            )
            assert denied.status_code == 403, denied.text
            assert (
                await security.put(
                    base + "/credential-delivery", json={"allowCredentialDelivery": True}
                )
            ).status_code == 403
        assert (
            await manager.put(
                base + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": False}
            )
        ).status_code == 403
        assert (
            await manager.put(base + "/credential-delivery", json={"allowCredentialDelivery": True})
        ).status_code == 403
        assert (
            await security.put(
                base + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": False}
            )
        ).status_code == 200
        approved = await manager.put(
            base + "/credential-delivery", json={"allowCredentialDelivery": True}
        )
        assert approved.status_code == 200, approved.text
        assert approved.json()["data"]["allowCredentialDelivery"] is True
        # Lowering device trust by security staff clears credential-delivery authorization; after the owner
        # removes sharing and user grants, neither the owner nor a workspace administrator can re-enable it.
        assert (
            await security.put(
                base + "/trust",
                json={"trustStatus": "USER_REGISTERED", "allowCredentialDelivery": False},
            )
        ).status_code == 200
        assert (await manager.get(base)).json()["data"]["allowCredentialDelivery"] is False
        assert (
            await c.put(
                base + "/grants",
                json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": False},
            )
        ).status_code == 200
        assert (
            await c.put(base + "/credential-delivery", json={"allowCredentialDelivery": True})
        ).status_code == 403
        assert (
            await manager.put(base + "/credential-delivery", json={"allowCredentialDelivery": True})
        ).status_code == 403

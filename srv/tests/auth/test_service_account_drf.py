"""Native service-account governance preserves the service token's scope, storage, and audit contract."""

from datetime import timedelta
from uuid import uuid4

import pytest

from test_auth import login, setup
from test_workspace import workspace
from srv.core.clock import now, stamp
from srv.core.token_digest import digest
from srv.execution.models import ExecutionPlanRow
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias
from srv.workspaces.models import ServiceTokenRow


async def test_service_account_status_filters_before_pagination(site):
    browser, _ = site
    assert (await setup(browser)).status_code == 201
    assert (await login(browser)).status_code == 200
    first, second = await workspace(browser), await workspace(browser, "other")
    base = f"/api/v1/workspaces/{first}/service-accounts"

    async def create(path, name):
        response = await browser.post(path, json={"name": name})
        assert response.status_code == 201
        return response.json()["data"]["id"]

    enabled = await create(base, "CI runner")
    disabled = await create(base, "CI retired runner")
    await create(base, "Device only")
    await create(f"/api/v1/workspaces/{second}/service-accounts", "CI external runner")
    assert (await browser.post(f"{base}/{disabled}/disable", json={})).status_code == 200

    for status, expected in (("false", enabled), ("true", disabled)):
        response = await browser.get(base, params={"disabled": status, "q": "ci", "size": 1})
        assert response.status_code == 200
        listing = response.json()["data"]
        assert (listing["total"], listing["totalPages"]) == (1, 1)
        assert [row["id"] for row in listing["items"]] == [expected]

    response = await browser.get(base, params={"q": "ci", "page": 2, "size": 1})
    listing = response.json()["data"]
    assert (listing["total"], listing["totalPages"], len(listing["items"])) == (2, 2, 1)

    for params in ({"disabled": "unknown"}, [("disabled", "true"), ("disabled", "false")]):
        response = await browser.get(base, params=params)
        assert response.status_code == 400 and response.json()["code"] == "INVALID_FILTER"


async def test_service_account_directory_reports_creation_issuance_and_owned_devices(site):
    browser, db = site
    assert (await setup(browser)).status_code == 201
    assert (await login(browser)).status_code == 200
    creator = (await browser.get("/api/v1/account")).json()["data"]["displayName"]
    workspace_id = await workspace(browser)
    base = f"/api/v1/workspaces/{workspace_id}/service-accounts"
    created = await browser.post(base, json={"name": "Test deployment"})
    assert created.status_code == 201
    account = created.json()["data"]["id"]
    tokens = f"{base}/{account}/tokens"

    async def directory_entry():
        listed = await browser.get(base, params={"id": account})
        assert listed.status_code == 200
        return listed.json()["data"]["items"][0]

    async def issue():
        result = await browser.post(tokens, json={"purpose": "RUNTIME_ENROLLMENT"})
        assert result.status_code == 201
        return result.json()["data"]

    empty = await directory_entry()
    assert empty["createdAt"].endswith("Z")
    assert empty["createdBy"] == {"kind": "USER", "displayName": creator}
    assert (empty["lastIssuedAt"], empty["activeTokenCount"], empty["registeredDeviceCount"]) == (
        None,
        0,
        0,
    )

    enrollment = await issue()
    registered = await browser.post(
        "/api/v1/runtime/enrollments/service",
        json={
            "name": "Managed by deployment account",
            "capabilities": {
                "engineVersion": "0.1.0",
                "os": "linux",
                "arch": "x64",
                "browsers": ["chromium"],
                "jobKinds": ["TEST"],
            },
            "sharedWithWorkspace": True,
        },
        headers={"Authorization": f"Bearer {enrollment['token']}"},
    )
    assert registered.status_code == 201
    runtime = registered.json()["data"]["runnerId"]
    expired = await issue()
    rows = ServiceTokenRow.objects.using(orm_alias(db.settings))
    await rows.filter(business_id=expired["id"]).aupdate(expires_at=now() - timedelta(seconds=1))
    valid = await issue()
    revoked = await issue()
    assert valid["id"] != revoked["id"]
    assert (await browser.post(f"{tokens}/{revoked['id']}/revoke", json={})).status_code == 200

    for status, expected_ids in (
        ("ISSUED", {expired["id"], valid["id"]}),
        ("CONSUMED", {enrollment["id"]}),
        ("REVOKED", {revoked["id"]}),
    ):
        filtered = await browser.get(
            tokens,
            params={"status": status, "purpose": "RUNTIME_ENROLLMENT", "q": "登记", "size": 1},
        )
        assert filtered.status_code == 200, filtered.text
        result = filtered.json()["data"]
        assert result["total"] == len(expected_ids)
        assert result["items"][0]["id"] in expected_ids
    for invalid in ([("status", "invalid")], [("status", "ISSUED"), ("status", "REVOKED")]):
        rejected = await browser.get(tokens, params=invalid)
        assert rejected.status_code == 400 and rejected.json()["code"] == "INVALID_FILTER"

    latest = await rows.aget(business_id=revoked["id"])
    listed = await directory_entry()
    assert listed["lastIssuedAt"] == stamp(latest.created_at)
    assert (listed["activeTokenCount"], listed["registeredDeviceCount"]) == (1, 1)
    assert set(listed) == {
        "id",
        "workspaceId",
        "name",
        "disabled",
        "createdAt",
        "createdBy",
        "lastIssuedAt",
        "activeTokenCount",
        "registeredDeviceCount",
    }

    assert (
        await browser.post(f"/api/v1/workspaces/{workspace_id}/runtimes/{runtime}/revoke", json={})
    ).status_code == 200
    assert (await browser.post(f"{base}/{account}/disable", json={})).status_code == 200
    disabled = await directory_entry()
    assert (disabled["activeTokenCount"], disabled["registeredDeviceCount"]) == (0, 0)
    assert disabled["lastIssuedAt"] == listed["lastIssuedAt"]


async def test_native_service_account_management_preserves_scopes_and_secrets(site):
    pytest.importorskip("MySQLdb")

    browser, db = site
    assert (await setup(browser)).status_code == 201
    assert (await login(browser)).status_code == 200
    employee = (await browser.get("/api/v1/account")).json()["data"]["id"]
    first, second = await workspace(browser), await workspace(browser, "other")
    plan, foreign_plan = str(uuid4()), str(uuid4())
    alias = orm_alias(db.settings)
    await ExecutionPlanRow.objects.using(alias).abulk_create(
        [
            ExecutionPlanRow(
                business_id=key,
                workspace_id=scope,
                name="Existing plan",
                selection={},
                revision=1,
                next_sequence=1,
                archived=False,
                initiator_user_id=employee,
                created_by=employee,
                created_at=now(),
                updated_by=employee,
            )
            for key, scope in ((plan, first), (foreign_plan, second))
        ]
    )

    base = f"/api/v1/workspaces/{first}/service-accounts"
    created = await browser.post(base, json={"name": "Scoped automation"})
    assert created.status_code == 201, created.text
    account = created.json()["data"]["id"]
    directory = await browser.get(base, params={"q": "SCOPED", "id": account})
    assert [row["id"] for row in directory.json()["data"]["items"]] == [account]

    path = f"{base}/{account}/tokens"
    data = {"purpose": "EXECUTION", "operations": ["read"], "planIds": [foreign_plan]}
    forbidden = await browser.post(path, json=data)
    assert forbidden.status_code == 422 and forbidden.json()["code"] == "INVALID_PLAN_SCOPE"
    issued = await browser.post(path, json={**data, "planIds": [plan]})
    assert issued.status_code == 201, issued.text
    token = issued.json()["data"]
    listed = (await browser.get(path, params={"q": "读取", "purpose": "EXECUTION"})).json()["data"]
    assert [(row["id"], row["planIds"]) for row in listed["items"]] == [(token["id"], [plan])]
    assert "token" not in listed["items"][0]
    row = await ServiceTokenRow.objects.using(alias).aget(business_id=token["id"])
    assert row.token_hash == digest(token["token"])

    foreign_path = f"/api/v1/workspaces/{second}/service-accounts/{account}/tokens"
    assert (await browser.get(foreign_path)).json()["code"] == "SERVICE_ACCOUNT_NOT_FOUND"
    bad_form = await browser.post(
        f"{path}/{token['id']}/revoke",
        json={},
        headers={"X-VeriQ-Agent-Form": str(uuid4())},
    )
    assert bad_form.status_code == 404 and bad_form.json()["code"] == "AGENT_FORM_NOT_FOUND"
    assert (await browser.get(path)).json()["data"]["items"][0]["revoked"] is False
    for _ in range(2):
        assert (await browser.post(f"{path}/{token['id']}/revoke", json={})).status_code == 200
    disabled = await browser.post(f"{base}/{account}/disable", json={})
    assert disabled.json()["data"]["disabled"] is True
    assert (await browser.post(path, json={"purpose": "RUNTIME_ENROLLMENT"})).json()[
        "code"
    ] == "SERVICE_ACCOUNT_DISABLED"
    events = (
        AuditRow.objects.using(alias).filter(workspace_id=first).values_list("action", flat=True)
    )
    actions = [action async for action in events]
    assert actions.count("service_token.revoked") == 1
    assert {
        "service_account.created",
        "service_account.disabled",
        "service_token.issued",
    } <= set(actions)

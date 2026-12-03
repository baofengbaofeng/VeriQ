"""Native service-account governance preserves the service token's scope, storage, and audit contract."""

from uuid import uuid4

import pytest

from test_auth import login, setup
from test_workspace import workspace
from srv.core.clock import now
from srv.core.token_digest import digest
from srv.execution.models import ExecutionPlanRow
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias
from srv.workspaces.models import ServiceTokenRow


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
    assert (
        forbidden.status_code == 422
        and forbidden.json()["code"] == "INVALID_PLAN_SCOPE"
    )
    issued = await browser.post(path, json={**data, "planIds": [plan]})
    assert issued.status_code == 201, issued.text
    token = issued.json()["data"]
    listed = (
        await browser.get(path, params={"q": "读取", "purpose": "EXECUTION"})
    ).json()["data"]
    assert [(row["id"], row["planIds"]) for row in listed["items"]] == [
        (token["id"], [plan])
    ]
    assert "token" not in listed["items"][0]
    row = await ServiceTokenRow.objects.using(alias).aget(business_id=token["id"])
    assert row.token_hash == digest(token["token"])

    foreign_path = f"/api/v1/workspaces/{second}/service-accounts/{account}/tokens"
    assert (await browser.get(foreign_path)).json()[
        "code"
    ] == "SERVICE_ACCOUNT_NOT_FOUND"
    bad_form = await browser.post(
        f"{path}/{token['id']}/revoke",
        json={},
        headers={"X-VeriQ-Agent-Form": str(uuid4())},
    )
    assert (
        bad_form.status_code == 404
        and bad_form.json()["code"] == "AGENT_FORM_NOT_FOUND"
    )
    assert (await browser.get(path)).json()["data"]["items"][0]["revoked"] is False
    for _ in range(2):
        assert (
            await browser.post(f"{path}/{token['id']}/revoke", json={})
        ).status_code == 200
    disabled = await browser.post(f"{base}/{account}/disable", json={})
    assert disabled.json()["data"]["disabled"] is True
    assert (await browser.post(path, json={"purpose": "RUNTIME_ENROLLMENT"})).json()[
        "code"
    ] == "SERVICE_ACCOUNT_DISABLED"
    events = (
        AuditRow.objects.using(alias)
        .filter(workspace_id=first)
        .values_list("action", flat=True)
    )
    actions = [action async for action in events]
    assert actions.count("service_token.revoked") == 1
    assert {
        "service_account.created",
        "service_account.disabled",
        "service_token.issued",
    } <= set(actions)

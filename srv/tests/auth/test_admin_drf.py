"""Verify authorization and transactions of administrator user operations with real HTTP and physical tables."""

from srv.accounts.models import ResetTokenRow
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias
from srv.workspaces.models import MemberRow
import pytest

from test_auth import login, setup
from test_workspace import client, workspace
from srv.core.token_digest import digest


async def test_admin_self_operations_are_rejected_even_with_a_backup_administrator(site):
    """Use native HTTP to check the authenticated target and preserve the original session and permissions."""
    browser, db = site
    assert (await setup(browser)).status_code == 201
    assert (await login(browser)).status_code == 200
    current = (await browser.get("/api/v1/account")).json()["data"]
    directory = "/api/v1/admin/users"
    backup = await browser.post(
        directory,
        json={
            "email": "backup@example.test",
            "displayName": "Backup administrator",
            "password": "Backup password 123!",
            "systemAdmin": True,
        },
    )
    assert backup.status_code == 201
    own_path = f"{directory}/{current['id']}"
    for method, endpoint, payload in (
        ("PATCH", own_path, {"disabled": True}),
        ("PATCH", own_path, {"systemAdmin": False}),
        ("POST", f"{own_path}/reset-link", {}),
        ("POST", f"{own_path}/sessions/revoke", {}),
    ):
        response = await browser.request(method, endpoint, json=payload)
        assert response.status_code == 409, response.text
        assert response.json()["code"] == "SELF_USER_OPERATION_FORBIDDEN"
    assert (await browser.get("/api/v1/account")).json()["data"] == current
    alias = orm_alias(db.settings)
    assert not await ResetTokenRow.objects.using(alias).filter(user_id=current["id"]).aexists()
    assert (
        not await AuditRow.objects.using(alias)
        .filter(
            target_id=current["id"], action__in=["user.updated", "reset.issued", "sessions.revoked"]
        )
        .aexists()
    )


async def test_admin_user_submission_rejects_blank_names_and_invalid_fields(site):
    """Verify field validation on the server independently of any client form."""
    browser, _ = site
    assert (await setup(browser)).status_code == 201
    assert (await login(browser)).status_code == 200
    directory = "/api/v1/admin/users"
    payload = {
        "email": "candidate@example.test",
        "displayName": "Candidate account",
        "password": "Candidate password 123!",
        "systemAdmin": False,
    }
    for invalid in (
        {"displayName": ""},
        {"displayName": " \t\u3000 "},
        {"email": "not-an-email"},
        {"email": "@"},
        {"email": "user@"},
        {"email": "a@b@c.test"},
        {"password": "short"},
        {"systemAdmin": "true"},
        {"unexpected": "unused"},
    ):
        response = await browser.post(directory, json={**payload, **invalid})
        assert response.status_code == 400, response.text
        assert response.json()["code"] == "INVALID_REQUEST"
    missing = await browser.post(
        directory, json={key: val for key, val in payload.items() if key != "displayName"}
    )
    assert missing.status_code == 400
    created = await browser.post(directory, json=payload)
    assert created.status_code == 201, created.text


async def test_native_admin_endpoints_use_real_mysql_transactions(site, monkeypatch):
    pytest.importorskip("MySQLdb")
    from django.db import IntegrityError
    from srv.accounts import request_audit

    browser, db = site
    assert (await setup(browser)).status_code == 201
    assert (await login(browser)).status_code == 200
    owner = (await browser.get("/api/v1/account")).json()["data"]["id"]
    scope = await workspace(browser)

    directory = "/api/v1/admin/users"
    email = "audit-target@example.com"
    created = await browser.post(
        directory,
        json={
            "email": email,
            "displayName": "Audit Target",
            "password": "Long password 123!",
            "systemAdmin": False,
        },
    )
    assert created.status_code == 201, created.text
    user_id = created.json()["data"]["id"]
    alias = orm_alias(db.settings)
    stored_tokens = ResetTokenRow.objects.using(alias).filter(user_id=user_id)
    await MemberRow.objects.using(alias).acreate(
        workspace_id=scope,
        user_id=user_id,
        role="VIEWER",
        status="ACTIVE",
        created_by=owner,
        updated_by=owner,
    )

    query = {
        "workspaceId": scope,
        "membership": "member",
        "role": "VIEWER",
        "q": "AUDIT TARGET",
    }
    page = (await browser.get(directory, params=query)).json()["data"]
    assert page["total"] == 1
    assert [(item["id"], item["isMember"], item["role"]) for item in page["items"]] == [
        (user_id, True, "VIEWER")
    ]
    assert (await browser.get(directory, params={**query, "page": 2})).json()["data"]["items"] == []
    assert (await browser.patch(f"{directory}/{owner}", json={"systemAdmin": False})).json()[
        "code"
    ] == "SELF_USER_OPERATION_FORBIDDEN"

    user_path = f"{directory}/{user_id}"
    async with client(browser, email) as employee:
        assert (await employee.get(directory)).json()["code"] == "ADMIN_REQUIRED"
        revoked = await browser.post(f"{user_path}/sessions/revoke", json={})
        assert revoked.status_code == 200, revoked.text
        assert (await employee.get("/api/v1/account")).status_code == 401

    tokens = []
    for _ in range(2):
        issued = await browser.post(f"{user_path}/reset-link", json={})
        assert issued.status_code == 200, issued.text
        tokens.append(issued.json()["data"]["url"].split("#token=")[1])
    assert tokens[0] != tokens[1]
    token = await stored_tokens.aget()
    assert token.token_hash == digest(tokens[1])

    def fail_audit(*args, **kwargs):
        raise IntegrityError("injected admin audit failure")

    with monkeypatch.context() as failure:
        failure.setattr(request_audit, "record_employee_audit", fail_audit)
        rejected = await browser.patch(user_path, json={"disabled": True})
    assert rejected.status_code == 409
    still_enabled = (await browser.get(directory, params={"q": email})).json()["data"]["items"]
    assert [user["disabled"] for user in still_enabled] == [False]
    token = await stored_tokens.aget()
    assert token.token_hash == digest(tokens[1])

    disabled = await browser.patch(user_path, json={"disabled": True})
    assert disabled.is_success and disabled.json()["data"]["disabled"] is True
    assert (await browser.post(f"{user_path}/reset-link", json={})).json()[
        "code"
    ] == "USER_DISABLED"
    assert not await stored_tokens.aexists()
    events = (
        AuditRow.objects.using(alias).filter(target_id=user_id).values_list("action", flat=True)
    )
    domain = {action async for action in events}
    assert {
        "user.created",
        "user.updated",
        "sessions.revoked",
        "reset.issued",
    } <= domain

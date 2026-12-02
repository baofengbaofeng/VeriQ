"""使用真实 HTTP 和物理表验证管理员用户操作的授权与事务。"""

from sqlalchemy import select
import pytest

from test_auth import login, setup
from test_workspace import client, workspace
from veriq_server.db import AuditLog, UserToken, WorkspaceMember
from veriq_server.service import digest


async def test_native_admin_endpoints_use_real_mysql_transactions(site, monkeypatch):
    pytest.importorskip("MySQLdb")
    from django.db import IntegrityError
    from veriq_server import admin_drf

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
    async with db.sessions.begin() as session:
        session.add(
            WorkspaceMember(workspace_id=scope, user_id=user_id, role="VIEWER", status="ACTIVE")
        )

    query = {"workspaceId": scope, "membership": "member", "role": "VIEWER", "q": "AUDIT TARGET"}
    page = (await browser.get(directory, params=query)).json()["data"]
    assert page["total"] == 1
    assert [(item["id"], item["isMember"], item["role"]) for item in page["items"]] == [
        (user_id, True, "VIEWER")
    ]
    assert (await browser.get(directory, params={**query, "page": 2})).json()["data"]["items"] == []
    assert (await browser.patch(f"{directory}/{owner}", json={"systemAdmin": False})).json()[
        "code"
    ] == "LAST_ADMIN"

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
    async with db.sessions() as session:
        token = (await session.scalars(select(UserToken).where(UserToken.user_id == user_id))).one()
        assert token.token_hash == digest(tokens[1])

    def fail_audit(*args, **kwargs):
        raise IntegrityError("injected admin audit failure")

    with monkeypatch.context() as failure:
        failure.setattr(admin_drf, "record_employee_audit", fail_audit)
        rejected = await browser.patch(user_path, json={"disabled": True})
    assert rejected.status_code == 409
    still_enabled = (await browser.get(directory, params={"q": email})).json()["data"]["items"]
    assert [user["disabled"] for user in still_enabled] == [False]
    async with db.sessions() as session:
        token = (await session.scalars(select(UserToken).where(UserToken.user_id == user_id))).one()
        assert token.token_hash == digest(tokens[1])

    disabled = await browser.patch(user_path, json={"disabled": True})
    assert disabled.is_success and disabled.json()["data"]["disabled"] is True
    assert (await browser.post(f"{user_path}/reset-link", json={})).json()[
        "code"
    ] == "USER_DISABLED"
    async with db.sessions() as session:
        assert (
            await session.scalars(select(UserToken).where(UserToken.user_id == user_id))
        ).first() is None
        domain = set(
            (
                await session.scalars(select(AuditLog.action).where(AuditLog.target_id == user_id))
            ).all()
        )
        assert {"user.created", "user.updated", "sessions.revoked", "reset.issued"} <= domain

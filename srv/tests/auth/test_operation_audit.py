"""HTTP audit records results with a verified identity; evidence contains no raw request.

Does not leak into other workspaces.
"""

from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias
import asyncio
from uuid import uuid4

import pytest

import test_employee_oauth_http
from test_auth import login, setup
from test_workspace import client, new_member, workspace

oauth_fixture = test_employee_oauth_http.oauth_fixture


async def test_native_audit_operations_share_scope_and_rollback_batch(
    oauth_deployment, site
):
    """Verify the two audit sources, cross-workspace scope, and whole-batch conflict rollback."""
    pytest.importorskip("MySQLdb")

    browser, _ = site
    token, _ = await test_employee_oauth_http.authorize(browser, oauth_deployment)
    account = (await browser.get("/api/v1/account")).json()["data"]["id"]
    scope = await workspace(browser)
    foreign_scope = await workspace(browser, "foreign-audit")
    await new_member(browser, scope)

    ui_event = {
        "id": str(uuid4()),
        "action": "viewWorkspaceAudit",
        "outcome": "denied",
        "occurredAt": "2026-01-01T12:00:00.000Z",
        "workspaceId": scope,
    }
    endpoint = "/api/v1/audit/ui-events"
    first = await browser.post(
        endpoint, json={"accountId": account, "events": [ui_event]}
    )
    assert first.is_success, first.text
    assert first.json()["data"]["accepted"] == [ui_event["id"]]
    conflict = await browser.post(
        endpoint,
        json={
            "accountId": account,
            "events": [
                {**ui_event, "id": str(uuid4())},
                {**ui_event, "workspaceId": foreign_scope},
            ],
        },
    )
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "AUDIT_EVENT_CONFLICT"

    desktop_event = {
        "id": str(uuid4()),
        "action": "recordingDraftSave",
        "outcome": "success",
        "occurredAt": ui_event["occurredAt"],
    }
    desktop = "/api/v1/audit/desktop-events"
    assert (
        await browser.post(desktop, json={"events": [desktop_event]})
    ).status_code == 401
    receipt = await browser.post(
        desktop,
        json={"events": [desktop_event]},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert receipt.is_success, receipt.text
    assert receipt.json()["data"]["accepted"] == [desktop_event["id"]]

    query = {
        "source": "ui",
        "outcome": "denied",
        "from": "2026-01-01",
        "to": "2026-01-02",
    }
    visible = await browser.get(f"/api/v1/workspaces/{scope}/audit", params=query)
    assert visible.is_success, visible.text
    page = visible.json()["data"]
    assert page["total"] == 1
    assert page["items"][0]["actorId"] == account
    assert page["daily"] == [{"date": "2026-01-01", "count": 1}]
    farther = await browser.get(
        f"/api/v1/workspaces/{scope}/audit", params={**query, "page": 2}
    )
    assert farther.json()["data"]["items"] == []
    assert farther.json()["data"]["total"] == 1
    async with client(browser, "member@example.com") as member:
        member_view = await member.get(
            f"/api/v1/workspaces/{scope}/audit", params=query
        )
        assert member_view.json()["data"]["total"] == 0
        assert (
            await member.get(f"/api/v1/workspaces/{foreign_scope}/audit")
        ).status_code == 403

    system = await browser.get("/api/v1/admin/audit", params={"source": "desktop"})
    assert system.is_success, system.text
    assert system.json()["data"]["total"] == 1
    assert system.json()["data"]["items"][0]["workspaceId"] is None


async def recorded(db, response):
    """Independent settlement after HTTP completion must be findable by the server-generated request identifier."""
    events = AuditRow.objects.using(orm_alias(db.settings)).filter(
        business_id=response.headers["X-Request-Id"]
    )
    for _ in range(50):
        event = await events.afirst()
        if event is not None:
            return event
        await asyncio.sleep(0.01)
    raise AssertionError("The HTTP outcome was not recorded")


async def test_authenticated_read_and_denial_are_audited_in_separate_scopes(site):
    """Concurrent requests record only their own verified identities; security-audit permission gates denial."""
    owner, db = site
    await setup(owner)
    await login(owner)
    owner_id = (await owner.get("/api/v1/account")).json()["data"]["id"]
    visible = await workspace(owner)
    foreign = await workspace(owner, "beta")
    member_id = await new_member(owner, visible)

    async with client(owner, "member@example.com") as member:
        cookies = (
            "veriq_session=" + owner.cookies["veriq_session"],
            "veriq_session=" + member.cookies["veriq_session"],
            "veriq_session=unverified",
            "",
        )
        profiles = await asyncio.gather(
            *(
                owner.get(
                    "/api/v1/account",
                    headers={"Cookie": cookie, "X-Audit-Actor": "USER:" + str(uuid4())},
                )
                for cookie in cookies
            )
        )
        for response, actor in zip(
            profiles, (owner_id, member_id, None, None), strict=True
        ):
            assert response.status_code == (200 if actor else 401)
            if actor:
                assert response.json()["data"]["id"] == actor
            event = await recorded(db, response)
            assert (event.actor_id if event.has_actor_id else None) == actor
            assert not event.has_workspace_id
            assert event.action == (
                "http.cookie.200.get.account"
                if actor
                else "http.anonymous.401.get.account"
            )
        allowed = await member.get(
            f"/api/v1/workspaces/{visible}?private=must-not-be-recorded",
            headers={"X-Audit-Actor": "SYSTEM:FORGED", "X-Audit-Source": "FORGED"},
        )
        denied = await member.get(f"/api/v1/workspaces/{foreign}")
        own_denied = await member.patch(
            f"/api/v1/workspaces/{visible}", json={"name": "Denied"}
        )
        member_audit = await member.get(
            f"/api/v1/workspaces/{visible}/audit", params={"outcome": "denied"}
        )
        assert member_audit.json()["data"]["total"] == 0

    assert allowed.status_code == 200
    assert denied.status_code == 403
    allowed_event = await recorded(db, allowed)
    denied_event = await recorded(db, denied)
    own_denied_event = await recorded(db, own_denied)
    assert (
        allowed_event.actor_id,
        allowed_event.workspace_id,
        allowed_event.action,
    ) == (
        member_id,
        visible,
        "http.cookie.200.get.workspace",
    )
    assert (
        denied_event.actor_id,
        denied_event.has_workspace_id,
        denied_event.action,
    ) == (
        member_id,
        False,
        "http.cookie.403.get.workspace",
    )
    assert (
        own_denied_event.actor_id,
        own_denied_event.workspace_id,
        own_denied_event.action,
    ) == (
        member_id,
        visible,
        "http.cookie.403.patch.workspace",
    )

    listed = await owner.get(
        f"/api/v1/workspaces/{visible}/audit", params={"q": "http.cookie.200"}
    )
    assert allowed_event.business_id in {
        row["id"] for row in listed.json()["data"]["items"]
    }
    own_denials = await owner.get(
        f"/api/v1/workspaces/{visible}/audit", params={"outcome": "denied"}
    )
    assert own_denied_event.business_id in {
        row["id"] for row in own_denials.json()["data"]["items"]
    }
    listed = await owner.get(
        f"/api/v1/workspaces/{foreign}/audit", params={"q": "http.cookie.403"}
    )
    assert denied_event.business_id not in {
        row["id"] for row in listed.json()["data"]["items"]
    }


async def test_failed_login_keeps_status_and_correlation_without_credentials(site):
    """A failed login keeps its result without writing the unauthenticated email, password, or actor into the audit."""
    browser, db = site
    await setup(browser)
    failed = await login(browser, "unverified@example.com", "must-not-be-recorded")
    assert failed.status_code == 401
    event = await recorded(db, failed)
    assert not (event.has_actor_id or event.has_workspace_id or event.has_target_id)
    assert event.action == "http.anonymous.401.post.login"

    rejected = await browser.options("/api/v1/workspaces")
    assert rejected.status_code == 405
    early_event = await recorded(db, rejected)
    assert early_event.action == "http.anonymous.405.options.workspaces"


async def test_system_audit_filters_before_pagination_and_rejects_ordinary_member(site):
    owner, db = site
    await setup(owner)
    await login(owner)
    visible = await workspace(owner)
    await new_member(owner, visible)
    async with client(owner, "member@example.com") as member:
        denied = await member.get("/api/v1/admin/audit")
        assert denied.status_code == 403
    expected = await recorded(db, denied)

    found = await owner.get(
        "/api/v1/admin/audit",
        params={"page": 1, "size": 1, "outcome": "denied", "q": "admin-audit"},
    )
    assert found.is_success
    data = found.json()["data"]
    assert data["total"] == 1
    assert [(row["id"], row["outcome"], row["source"]) for row in data["items"]] == [
        (expected.business_id, "denied", "cookie")
    ]
    assert sum(day["count"] for day in data["daily"]) == 1


async def test_desktop_event_replay_is_idempotent_and_identity_comes_from_oauth(
    oauth_deployment, site
):
    browser, _ = site
    token, _ = await test_employee_oauth_http.authorize(browser, oauth_deployment)
    identity = (await browser.get("/api/v1/account")).json()["data"]["id"]
    path = "/api/v1/audit/desktop-events"
    event = {
        "id": "c4f7e86d-fb3b-4cb2-bc71-1c2e6912272c",
        "action": "recordingDraftSave",
        "outcome": "success",
        "occurredAt": "2026-01-01T12:00:00.000Z",
    }
    assert (await browser.post(path, json={"events": [event]})).status_code == 401
    headers = {"Authorization": f"Bearer {token}"}
    for _ in range(2):
        response = await browser.post(path, json={"events": [event]}, headers=headers)
        assert response.status_code == 200
        assert response.json()["data"]["accepted"] == [event["id"]]
    assert (
        await browser.post(
            path, json={"events": [{**event, "outcome": "failure"}]}, headers=headers
        )
    ).status_code == 409
    assert (
        await browser.post(
            path,
            json={"events": [{**event, "actorId": "SYSTEM:FORGED"}]},
            headers=headers,
        )
    ).status_code == 400

    queried = await browser.get("/api/v1/admin/audit", params={"source": "desktop"})
    assert queried.is_success
    records = queried.json()["data"]
    assert records["total"] == 1
    assert (records["items"][0]["actorId"], records["items"][0]["workspaceId"]) == (
        identity,
        None,
    )


async def test_ui_activity_replay_keeps_identity_and_only_authorized_workspace(site):
    """Page observation never impersonates server execution; tampering or replay preserves the original audit event."""
    browser, _ = site
    await setup(browser)
    await login(browser)
    owner = (await browser.get("/api/v1/account")).json()["data"]["id"]
    allowed = await workspace(browser)
    foreign = await workspace(browser, "other")
    member = await new_member(browser, allowed)
    path = "/api/v1/audit/ui-events"
    event = {
        "id": "c4f7e86d-fb3b-4cb2-bc71-1c2e6912272c",
        "action": "viewResource",
        "outcome": "success",
        "occurredAt": "2026-01-01T12:00:00.000Z",
        "workspaceId": allowed,
    }
    async with client(browser, "member@example.com") as native:
        changed = await native.post(path, json={"accountId": owner, "events": [event]})
        assert changed.status_code == 409
        for _ in range(2):
            accepted = await native.post(
                path, json={"accountId": member, "events": [event]}
            )
            assert accepted.status_code == 200
            assert accepted.json()["data"]["accepted"] == [event["id"]]
        altered = await native.post(
            path,
            json={"accountId": member, "events": [{**event, "outcome": "failure"}]},
        )
        assert altered.status_code == 409
        other_event = {
            **event,
            "id": "c3f7e86d-fb3b-4cb2-bc71-1c2e6912272c",
            "workspaceId": foreign,
        }
        assert (
            await native.post(path, json={"accountId": member, "events": [other_event]})
        ).is_success
        raw = await native.post(
            path,
            json={"accountId": member, "events": [{**event, "value": "not allowed"}]},
        )
        assert raw.status_code == 400

    scoped = (
        await browser.get(
            f"/api/v1/workspaces/{allowed}/audit", params={"source": "ui"}
        )
    ).json()["data"]
    assert scoped["total"] == 1
    assert (scoped["items"][0]["actorId"], scoped["items"][0]["action"]) == (
        member,
        "ui.200.viewResource",
    )
    foreign_scope = (
        await browser.get(
            f"/api/v1/workspaces/{foreign}/audit", params={"source": "ui"}
        )
    ).json()["data"]
    assert foreign_scope["total"] == 0
    system = (await browser.get("/api/v1/admin/audit", params={"source": "ui"})).json()[
        "data"
    ]
    assert system["total"] == 2
    assert {row["workspaceId"] for row in system["items"]} == {None, allowed}

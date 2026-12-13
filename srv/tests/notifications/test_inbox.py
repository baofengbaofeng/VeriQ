"""Verify unread watermarks, recipients, replay, revocation, and due delivery with production notification endpoints.

Real MySQL transactions.
"""

import asyncio
from datetime import timedelta
from pathlib import Path
import runpy
from uuid import uuid4

import pytest
from django.db import IntegrityError

from employee_fixture import client, invite, login, setup, workspace
from srv.core.clock import now
from srv.notifications.models import InboxRow, NotificationRow
from srv.notifications.services.inbox_orm import deliver_due
from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction
from srv.workspaces.models import MemberRow

site = runpy.run_path(str(Path(__file__).parents[1] / "auth" / "conftest.py"))["site"]
_PATH = "/api/v1/notifications"


@pytest.fixture
async def inbox_store(site):
    """Create a real administrator, a workspace, and two employees without membership.

    Each employee uses an independent session to read its own inbox.
    """
    browser, db = site
    assert (await setup(browser)).status_code == 201
    assert (await login(browser)).status_code == 200
    owner = (await browser.get("/api/v1/account")).json()["data"]["id"]
    scope = await workspace(browser, "notification_inbox")
    for email in ("guest@example.com", "outsider@example.com"):
        response = await browser.post(
            "/api/v1/admin/users",
            json={
                "email": email,
                "displayName": email,
                "password": "Long password 123!",
                "systemAdmin": False,
            },
        )
        assert response.status_code == 201
    async with (
        client(browser, "guest@example.com") as guest,
        client(browser, "outsider@example.com") as outsider,
    ):
        yield browser, db, scope, owner, guest, outsider


async def test_inbox_rollback_scope_and_mark_all_watermark(inbox_store, monkeypatch):
    """Roll back the notification and invitation together.

    Verify that marking read up to the server-issued watermark preserves messages arriving later.
    """
    from srv.workspaces import workspace_drf

    browser, _, scope, _, guest, outsider = inbox_store
    publish = workspace_drf.publish_immediate_notification

    def publish_then_fail(*args, **kwargs):
        """Fail after this transaction has generated the notification.

        Check that the invitation, audience, and inbox sequence must roll back together.
        """
        publish(*args, **kwargs)
        raise IntegrityError("Synthetic notification write failure")

    with monkeypatch.context() as failure:
        failure.setattr(workspace_drf, "publish_immediate_notification", publish_then_fail)
        response = await browser.post(
            f"/api/v1/workspaces/{scope}/invitations",
            json={"email": "guest@example.com", "role": "VIEWER"},
        )
    assert response.status_code == 409
    assert (await guest.get(_PATH)).json()["data"]["items"] == []
    invitations = await browser.get(f"/api/v1/workspaces/{scope}/invitations")
    assert invitations.json()["data"]["total"] == 0

    for _ in range(2):
        await invite(browser, scope, "guest@example.com")
    snapshot = (await guest.get(_PATH, params={"size": 1})).json()["data"]
    assert len(snapshot["items"]) == 1 and snapshot["unreadCount"] == 2
    assert len((await guest.get(_PATH, params={"size": 1, "page": 2})).json()["data"]["items"]) == 1
    assert (await outsider.get(f"{_PATH}/{snapshot['items'][0]['id']}")).status_code == 404
    through = {"through": snapshot["readThrough"]}
    assert (await outsider.post(_PATH + "/read-all", json=through)).status_code == 400
    await invite(browser, scope, "guest@example.com")
    for updated in (2, 0):
        response = await guest.post(_PATH + "/read-all", json=through)
        assert response.json()["data"] == {"updated": updated}
    assert (await guest.get(_PATH)).json()["data"]["unreadCount"] == 1


async def test_notification_quick_accept_rechecks_recipient_and_is_idempotent(inbox_store):
    """Only the notification recipient can accept the invitation; repeated submission returns the original result.

    An existing member cannot consume another pending invitation.
    """
    browser, _, scope, _, guest, outsider = inbox_store
    for _ in range(2):
        await invite(browser, scope, "guest@example.com")
    item, duplicate = (await guest.get(_PATH)).json()["data"]["items"]
    assert item["invitationStatus"] == "PENDING" and "token" not in str(item).lower()
    target = f"{_PATH}/{item['id']}"
    assert (await outsider.post(target + "/accept", json={})).status_code == 404
    for _ in range(2):
        assert (await guest.post(target + "/accept", json={})).json()["data"] == {
            "workspaceId": scope
        }
    updated = (await guest.get(target)).json()["data"]
    assert updated["invitationStatus"] == "ACCEPTED" and updated["readAt"]
    other = f"{_PATH}/{duplicate['id']}"
    assert (await guest.get(other)).json()["data"]["invitationStatus"] == "UNAVAILABLE"
    assert (await guest.post(other + "/accept", json={})).json()["code"] == "MEMBER_EXISTS"


async def _make_replies(database, workspace, owner, *identifiers):
    """Create pending-delivery messages with real session ownership and completed turns.

    Confirm that the confirmation path and scanner nodes read the same database facts and recipient.
    """
    alias = orm_alias(database.settings)
    from srv.agent.models import AgentHistoryTurnRow, AgentSessionRow
    from srv.notifications.notification_write_orm import record_agent_reply

    session_id = str(uuid4())
    actor = f"USER:{owner}"
    reply = "答" * 135

    def create() -> None:
        """Write business rows and native notifications in the same installation transaction.

        Actual concurrent scans then recognize the committed replies, and the recipient employee's inbox
        results are checked.
        """
        AgentSessionRow.objects.using(alias).create(
            business_id=session_id,
            workspace_id=workspace,
            user_id=owner,
            title="Private conversation",
            created_at=now(),
            archived=False,
            title_locked=False,
            created_by=actor,
            updated_by=actor,
        )
        for identifier in identifiers:
            AgentHistoryTurnRow.objects.using(alias).create(
                business_id=identifier,
                session_id=session_id,
                request_id=str(uuid4()),
                status="COMPLETED",
                text="Private prompt",
                reply=reply,
                created_at=now(),
                provider_revision=0,
                has_provider_revision=False,
                has_provider_id=False,
                has_attempt_id=False,
                has_related_run_id=False,
                has_error_code=False,
                has_delegation_mode=False,
                has_workspace_capability=False,
                has_attachment_fingerprint=False,
                created_by=actor,
                updated_by=actor,
            )
            record_agent_reply(alias, actor, workspace, owner, session_id, identifier, reply)

    await run_orm_transaction(alias, create, lock_installation=True)
    return session_id


async def _bring_deliveries_due(database, owner):
    """Replace fixed waits with the current test account's notification due condition.

    Retain real delivery and reauthorization checks against the production database.
    """
    await (
        NotificationRow.objects.using(orm_alias(database.settings))
        .filter(user_id=owner)
        .aupdate(deliver_at=now())
    )


async def _poll_node(database):
    """Run one real due-delivery phase holding the installation lock on an independent database connection.

    Two nodes compete over the same inbox item.
    """
    alias = orm_alias(database.settings)
    await run_orm_transaction(
        alias,
        lambda: deliver_due(alias, database_utc(alias), "SYSTEM:TEST"),
        lock_installation=True,
    )


async def _seen(browser, scope, conversation, turn):
    """Confirm from the current employee session that the specified private turn has been displayed.

    Return the public acknowledgment result.
    """
    response = await browser.post(
        _PATH + "/agent-seen",
        json={"workspaceId": scope, "sessionId": conversation, "turnId": turn},
    )
    return response.json()["data"]


async def test_agent_seen_and_revoked_membership_across_deliverers(inbox_store):
    """Concurrent scans produce only one delivery.

    Display acknowledgment before delivery and revocation of workspace membership both affect the actual inbox.
    """
    browser, db, scope, owner, _, outsider = inbox_store
    early, late = str(uuid4()), str(uuid4())
    conversation = await _make_replies(db, scope, owner, early, late)
    assert await _seen(browser, scope, conversation, early) == {"acknowledged": True}
    assert (await browser.get(_PATH)).json()["data"]["unreadCount"] == 0
    await _bring_deliveries_due(db, owner)
    await asyncio.gather(_poll_node(db), _poll_node(db))
    items = (await browser.get(_PATH)).json()["data"]["items"]
    assert [(item["turnId"], item["preview"]) for item in items] == [(late, "答" * 120)]
    assert await _seen(outsider, scope, conversation, late) == {"acknowledged": False}
    assert await _seen(browser, scope, conversation, late) == {"acknowledged": True}
    assert (await browser.get(_PATH)).json()["data"]["unreadCount"] == 0
    await (
        MemberRow.objects.using(orm_alias(db.settings))
        .filter(workspace_id=scope, user_id=owner)
        .aupdate(status="DISABLED")
    )
    assert (await browser.get(_PATH)).json()["data"]["items"] == []


async def test_agent_due_delivery_rechecks_membership_before_version_change(inbox_store):
    """Background delivery uses membership at scan time.

    Revoking suppresses the reply, and restoring access does not redeliver stale messages.
    """
    browser, db, scope, owner, _, _ = inbox_store
    await _make_replies(db, scope, owner, str(uuid4()))
    await _bring_deliveries_due(db, owner)
    alias = orm_alias(db.settings)
    membership = MemberRow.objects.using(alias).filter(workspace_id=scope, user_id=owner)
    await membership.aupdate(status="DISABLED")
    await _poll_node(db)
    assert not await InboxRow.objects.using(alias).filter(user_id=owner).aexists()
    notice = await NotificationRow.objects.using(alias).aget(user_id=owner)
    assert notice.has_suppressed_at and not notice.has_sequence
    await membership.aupdate(status="ACTIVE")
    assert (await browser.get(_PATH)).json()["data"]["items"] == []


async def test_overview_tracks_delivery_order_across_creation_pages(inbox_store):
    """A delayed reply must cross the previous watermark even behind a newer creation."""
    browser, db, scope, owner, _, outsider = inbox_store
    alias = orm_alias(db.settings)
    opts = {"deliveryOrder": "true", "unread": "true", "size": 1}
    delayed, immediate = str(uuid4()), str(uuid4())
    await _make_replies(db, scope, owner, delayed, immediate)
    notices = NotificationRow.objects.using(alias).filter(user_id=owner)
    await notices.filter(event__subject_id=delayed).aupdate(
        created_at=now() - timedelta(minutes=1), deliver_at=now() + timedelta(minutes=1)
    )
    await notices.filter(event__subject_id=immediate).aupdate(deliver_at=now())
    initial = (await browser.get(_PATH, params=opts)).json()["data"]
    assert initial["deliveryThrough"] == "1"
    assert initial["items"][0]["turnId"] == immediate
    await _bring_deliveries_due(db, owner)
    for invalid in (
        "deliveryOrder=",
        "deliveryOrder=1",
        "deliveryOrder=true&deliveryOrder=true",
        "deliveryOrder=true&sort=time:desc",
    ):
        assert (await browser.get(f"{_PATH}?{invalid}")).status_code == 400
    regular = (await browser.get(_PATH, params={"size": 1})).json()["data"]
    assert regular["items"][0]["turnId"] == immediate
    assert "deliveryThrough" not in regular and "deliverySequence" not in regular["items"][0]
    for _ in range(2):
        current = (await browser.get(_PATH, params=opts)).json()["data"]
        assert current["deliveryThrough"] == "2" and current["unreadCount"] == 2
        assert current["items"][0]["turnId"] == delayed
        assert current["items"][0]["deliverySequence"] == "2"
    foreign = (await outsider.get(_PATH, params=opts)).json()["data"]
    assert foreign["items"] == [] and foreign["deliveryThrough"] == "0"
    response = await browser.post(_PATH + "/read-all", json={"through": initial["readThrough"]})
    assert response.json()["data"] == {"updated": 1}
    changed = (await browser.get(_PATH, params=opts)).json()["data"]
    assert changed["unreadCount"] == 1
    assert changed["deliveryRevision"] != current["deliveryRevision"]

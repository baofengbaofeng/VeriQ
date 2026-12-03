"""用生产通知接口和真实 MySQL 事务核对未读水位、接收人、重放、撤权及到期投递。"""

import asyncio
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
    """建立真实管理员、工作区和两位尚无成员身份的员工，每人使用独立会话读取自己的收件箱。"""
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
    """通知与邀请共同回滚，并验证按服务器已签发水位标记已读时保留后来到达的消息。"""
    from srv.workspaces import workspace_drf

    browser, _, scope, _, guest, outsider = inbox_store
    publish = workspace_drf.publish_immediate_notification

    def publish_then_fail(*args, **kwargs):
        """在本事务已生成通知后制造失败，检验邀请、受众、收件箱序号必须同时回滚。"""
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
    """只有通知收件人可以接受邀请，重复提交返回原结果，既有成员不能再消费另一条待处理邀请。"""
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
    """以真实的会话所有权和完成轮次建立待投递消息，确认路径和扫描节点读取的是同一数据库事实与收件人。"""
    alias = orm_alias(database.settings)
    from srv.agent.models import AgentHistoryTurnRow, AgentSessionRow
    from srv.notifications.notification_write_orm import record_agent_reply

    session_id = str(uuid4())
    actor = f"USER:{owner}"
    reply = "答" * 135

    def create() -> None:
        """将业务行和原生通知写入同一个安装事务，供实际并发扫描识别已提交的回复，并检查接收员工的收件箱结果。"""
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
    """用当前测试账号的通知到期条件代替固定等待，保留生产数据库的实际投递与重新授权检查。"""
    await NotificationRow.objects.using(orm_alias(database.settings)).filter(user_id=owner).aupdate(
        deliver_at=now()
    )


async def _poll_node(database):
    """以独立数据库连接执行一个持安装锁的真实到期投递阶段，用于两个节点竞争相同收件项。"""
    alias = orm_alias(database.settings)
    await run_orm_transaction(
        alias,
        lambda: deliver_due(alias, database_utc(alias), "SYSTEM:TEST"),
        lock_installation=True,
    )


async def _seen(browser, scope, conversation, turn):
    """从当前员工会话确认指定私有轮次已展示，返回公开确认结果。"""
    response = await browser.post(
        _PATH + "/agent-seen",
        json={"workspaceId": scope, "sessionId": conversation, "turnId": turn},
    )
    return response.json()["data"]


async def test_agent_seen_and_revoked_membership_across_deliverers(inbox_store):
    """并发扫描只产生一次投递，未投递前的展示确认和撤销工作区成员资格均影响实际收件箱。"""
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
    await MemberRow.objects.using(orm_alias(db.settings)).filter(
        workspace_id=scope, user_id=owner
    ).aupdate(status="DISABLED")
    assert (await browser.get(_PATH)).json()["data"]["items"] == []


async def test_agent_due_delivery_rechecks_membership_before_version_change(inbox_store):
    """后台投递以扫描时的成员资格为准，撤权后抑制回复，恢复访问也不会重新投递陈旧消息。"""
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

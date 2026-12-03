"""Recover from a real HTTP audit write failure and handle a committed SQL write whose receipt was lost."""

from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias
import asyncio

from django.db import OperationalError

from test_auth import login, setup
from test_workspace import workspace
from srv.operations.services import operation_audit
from srv.operations.services.audit_spool import OperationAuditSpool
from srv.config.settings import Settings


async def test_http_audit_recovery_promotes_pending_results_once(
    site, tmp_path, monkeypatch
):
    browser, db = site
    await setup(browser)
    await login(browser)
    employee = (await browser.get("/api/v1/account")).json()["data"]["id"]
    scope = await workspace(browser)
    settings = Settings(
        database_url=db.settings.database_url,
        public_url=str(browser.base_url),
        environment="development",
        master_key="a" * 64,
        signing_key="b" * 64,
        audit_spool_directory=str(tmp_path / "operation-audit"),
    )
    db.operation_audit_spool = OperationAuditSpool(settings)
    write = operation_audit._write
    installed: set[str] = set()
    ack_lost = False

    async def unavailable(connection, record):
        if ack_lost and record.request_id not in installed:
            await write(connection, record)
            installed.add(record.request_id)
        raise OperationalError("audit connection lost")

    monkeypatch.setattr(operation_audit, "_write", unavailable)
    endpoint = f"/api/v1/workspaces/{scope}"
    new = await browser.get(endpoint)
    ack_lost = True
    uncertain = await browser.get(endpoint)
    assert new.status_code == uncertain.status_code == 200
    first_id, second_id = (
        response.headers["X-Request-Id"] for response in (new, uncertain)
    )
    async with asyncio.timeout(3):
        while len(await asyncio.to_thread(db.operation_audit_spool.pending)) < 2:
            await asyncio.sleep(0.01)
    pending = {
        row.request_id: row.record()
        for row in await asyncio.to_thread(db.operation_audit_spool.pending)
    }
    events = AuditRow.objects.using(orm_alias(db.settings))
    assert not await events.filter(business_id=first_id).aexists()
    assert (await events.aget(business_id=second_id)).created_at == pending[
        second_id
    ].occurred_at

    monkeypatch.setattr(operation_audit, "_write", write)
    db.operation_audit_spool = OperationAuditSpool(settings)
    async with operation_audit.replaying_operation_audits(db):
        async with asyncio.timeout(5):
            while await asyncio.to_thread(db.operation_audit_spool.pending):
                await asyncio.sleep(0.01)

    listed = await browser.get(
        f"{endpoint}/audit", params={"q": "http.cookie.200.get.workspace"}
    )
    listed_events = listed.json()["data"]["items"]
    for identifier in (first_id, second_id):
        assert [row["actorId"] for row in listed_events if row["id"] == identifier] == [
            employee
        ]
    for identifier in (first_id, second_id):
        event = await events.aget(business_id=identifier)
        assert event.created_at == pending[identifier].occurred_at

"""从真实 HTTP 审计写入失败恢复，并处理 SQL 已提交但回执丢失。"""

import asyncio

from sqlalchemy.exc import OperationalError

from test_auth import login, setup
from test_workspace import workspace
from veriq_server.db import AuditLog
from veriq_server.services import operation_audit
from veriq_server.services.audit_spool import OperationAuditSpool
from veriq_server.settings import Settings


async def test_http_audit_recovery_promotes_pending_results_once(site, tmp_path, monkeypatch):
    browser, db = site
    await setup(browser)
    await login(browser)
    employee = (await browser.get("/api/v1/account")).json()["data"]["id"]
    scope = await workspace(browser)
    settings = Settings(
        database_url=db.engine.url.render_as_string(hide_password=False),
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
        raise OperationalError(None, None, RuntimeError("audit connection lost"))

    monkeypatch.setattr(operation_audit, "_write", unavailable)
    endpoint = f"/api/v1/workspaces/{scope}"
    new = await browser.get(endpoint)
    ack_lost = True
    uncertain = await browser.get(endpoint)
    assert new.status_code == uncertain.status_code == 200
    first_id, second_id = (response.headers["X-Request-Id"] for response in (new, uncertain))
    async with asyncio.timeout(3):
        while len(await asyncio.to_thread(db.operation_audit_spool.pending)) < 2:
            await asyncio.sleep(0.01)
    async with db.sessions() as session:
        assert await session.get(AuditLog, first_id) is None
        assert await session.get(AuditLog, second_id) is not None

    monkeypatch.setattr(operation_audit, "_write", write)
    db.operation_audit_spool = OperationAuditSpool(settings)
    async with operation_audit.replaying_operation_audits(db):
        async with asyncio.timeout(5):
            while await asyncio.to_thread(db.operation_audit_spool.pending):
                await asyncio.sleep(0.01)

    listed = await browser.get(f"{endpoint}/audit", params={"q": "http.cookie.200.get.workspace"})
    events = listed.json()["data"]["items"]
    for identifier in (first_id, second_id):
        assert [row["actorId"] for row in events if row["id"] == identifier] == [employee]

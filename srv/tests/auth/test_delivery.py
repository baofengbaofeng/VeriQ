"""Observe password-reset delivery on a loopback mail server, verifying existing.

Nonexistent accounts receive the same public response and logs protect credentials.
"""

from srv.accounts.models import ResetTokenRow
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias
import asyncio
from email import policy
from email.parser import BytesParser
import re
from unittest.mock import AsyncMock

import httpx
import pytest

from control_fixture import bind_loopback_sockets, listen_control
from srv.accounts.delivery import ResetDispatcher
from srv.config.settings import Settings
from test_auth import setup, login


@pytest.mark.parametrize(
    "quit_reply",
    [b"221 goodbye\r\n", b"451 SMTP-private-quit-marker\r\n"],
    ids=["clean-quit", "quit-rejected-after-data"],
)
async def test_local_smtp_delivery_and_private_failure(site, caplog, quit_reply):
    """Use real SMTP to verify that a password can be changed after receiving mail even if the quit reply fails.

    Then check the rejection branch revokes the token and logs are redacted.
    """
    c, db = site
    await setup(c)
    messages = []
    connections = []
    failed = False

    async def smtp(reader, writer):
        connections.append(True)
        if failed:
            writer.write(b"421 SMTP-secret-error-marker\r\n")
            await writer.drain()
            writer.close()
            await writer.wait_closed()
            return
        writer.write(b"220 local VeriQ test SMTP\r\n")
        await writer.drain()
        while line := await reader.readline():
            command = line.upper()
            if command.startswith((b"EHLO", b"HELO")):
                writer.write(b"250 local\r\n")
            elif command.startswith((b"MAIL FROM:", b"RCPT TO:", b"RSET")):
                writer.write(b"250 accepted\r\n")
            elif command.startswith(b"DATA"):
                writer.write(b"354 send message\r\n")
                await writer.drain()
                parts = []
                while (part := await reader.readline()) != b".\r\n":
                    assert part
                    parts.append(part[1:] if part.startswith(b"..") else part)
                messages.append(b"".join(parts))
                writer.write(b"250 stored\r\n")
            elif command.startswith(b"QUIT"):
                writer.write(quit_reply)
                await writer.drain()
                break
            else:
                writer.write(b"500 unsupported\r\n")
            await writer.drain()
        writer.close()
        await writer.wait_closed()

    smtp_listener = await asyncio.start_server(smtp, "127.0.0.1", 0)
    smtp_port = smtp_listener.sockets[0].getsockname()[1]
    test_sockets = bind_loopback_sockets(0, "127.0.0.1")
    test_origin = f"http://127.0.0.1:{test_sockets[0].getsockname()[1]}"
    config = Settings(
        database_url=db.settings.database_url,
        public_url=test_origin,
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        smtp_host="127.0.0.1",
        smtp_port=smtp_port,
        smtp_from="sender@example.com",
        smtp_security="none",
    )
    async with smtp_listener, listen_control(config, db, test_sockets) as application:
        dispatcher = application.components["reset_dispatcher"]
        async with httpx.AsyncClient(
            base_url=config.public_url,
            headers={"Origin": config.public_url},
            trust_env=False,
            timeout=30,
        ) as other:
            state = await other.get("/api/v1/setup")
            other.headers["X-CSRF-Token"] = state.json()["data"]["csrfToken"]
            unknown = await other.post(
                "/api/v1/auth/password-reset", json={"email": "unknown@example.com"}
            )
            await dispatcher.close()
            assert not connections and not messages
            known = await other.post(
                "/api/v1/auth/password-reset", json={"email": "admin@example.com"}
            )
            assert (
                known.status_code == unknown.status_code == 200
                and known.json()["data"] == unknown.json()["data"] == {}
            )
            await dispatcher.close()
            assert len(messages) == 1
            mail = BytesParser(policy=policy.default).parsebytes(messages[0])
            assert (
                mail["To"] == "admin@example.com"
                and mail["Subject"] == "Reset your VeriQ password"
            )
            url = re.search(r"http://[^\s]+", mail.get_content()).group()
            token = url.split("token=")[1]
            assert token not in caplog.text
            assert (
                await other.post(
                    "/api/v1/auth/password-reset/confirm",
                    json={"token": token, "newPassword": "Delivered password 123!"},
                )
            ).status_code == 200
            assert (
                await login(other, password="Delivered password 123!")
            ).status_code == 200
            failed = True
            response = await other.post(
                "/api/v1/auth/password-reset", json={"email": "admin@example.com"}
            )
            assert response.json()["data"] == {} and response.status_code == 200
            await dispatcher.close()
            alias = orm_alias(db.settings)
            assert not await ResetTokenRow.objects.using(alias).aexists()
            actions = (
                AuditRow.objects.using(alias)
                .filter(action__startswith="reset.")
                .values_list("action", flat=True)
                .order_by("action")
            )
            assert [action async for action in actions] == [
                "reset.delivered",
                "reset.delivery_failed",
                "reset.requested",
                "reset.requested",
            ]
            assert "mail.delivery_failed" in caplog.text
            assert "SMTP-private-quit-marker" not in caplog.text
            assert (
                "SMTP-secret-error-marker" not in caplog.text
                and token not in caplog.text
            )


async def test_delivered_link_survives_audit_rollback(site, caplog, monkeypatch):
    """Make audit commit fail after successful delivery.

    Verifying the link in the email can still complete the password change and operators can locate the request audit
    row from logs.
    """
    client, db = site
    await setup(client)
    config = Settings(
        database_url=db.settings.database_url,
        public_url=str(client.base_url).rstrip("/"),
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
    )
    delivery = AsyncMock()
    dispatcher = ResetDispatcher(config, delivery)

    from srv.operations import domain_audit_orm

    write = domain_audit_orm.record_domain_audit

    def fail_delivered_audit(alias, actor, action, *args, **kwargs):
        """Create a fault after writing the actual audit row so the real Django transaction rolls back."""
        audit_id = write(alias, actor, action, *args, **kwargs)
        if action == "reset.delivered":
            raise RuntimeError("private-database-error-marker")
        return audit_id

    monkeypatch.setattr(domain_audit_orm, "record_domain_audit", fail_delivered_audit)
    dispatcher.submit("admin@example.com")
    await dispatcher.close()

    delivery.send.assert_awaited_once()
    body = delivery.send.await_args.args[2]
    token = re.search(r"#token=(\S+)", body).group(1)
    confirmed = await client.post(
        "/api/v1/auth/password-reset/confirm",
        json={"token": token, "newPassword": "Delivered password 123!"},
    )
    assert confirmed.status_code == 200
    request = await AuditRow.objects.using(orm_alias(db.settings)).aget(
        action__startswith="reset."
    )
    assert request.action == "reset.requested"
    events = [
        record.veriq_fields
        for record in caplog.records
        if record.name == "veriq"
        and record.getMessage() == "mail.delivered_audit_failed"
    ]
    assert len(events) == 1 and events[0]["requestAuditId"] == request.business_id
    assert all(
        private not in caplog.text and private not in str(events)
        for private in ("private-database-error-marker", "admin@example.com", token)
    )

"""The reset endpoint performs bounded admission before creating a task, and cross-node cooldown reads a database token.

Tests connect to no external mail or production account.
"""

import asyncio
from datetime import timedelta

import pytest

from srv.accounts import delivery
from srv.accounts.models import ResetTokenRow
from srv.accounts.delivery import ResetDispatcher
from srv.core.clock import now
from srv.config.settings import Settings
from srv.persistence.django_orm import orm_alias
from test_auth import login, setup


async def test_reset_admission_bounds_tasks_before_scheduling(monkeypatch):
    """Even when downstream execution is blocked, the actual task count stays bounded.

    Only one in-flight task is allowed per canonical email; after completion releases it, the email can enter the queue
    again.
    """
    gate = asyncio.Event()

    async def blocked(_email):
        """Replace only the task's downstream wait, retaining real admission and completion callbacks.

        The release signal determines task completion order without relying on mail or database latency.
        """
        await gate.wait()

    dispatcher = ResetDispatcher(None, object())
    monkeypatch.setattr(dispatcher, "_run", blocked)
    try:
        for index in range(100):
            dispatcher.submit(f"user-{index}@example.invalid")
        assert len(dispatcher.pending) == 32
    finally:
        gate.set()
        await dispatcher.close()

    gate.clear()
    try:
        dispatcher.submit("same@example.invalid")
        dispatcher.submit("SAME@example.invalid")
        assert len(dispatcher.pending) == 1
    finally:
        gate.set()
        await dispatcher.close()


async def test_reset_source_limit_recovers_after_window(monkeypatch):
    """After the same source reaches its limit in a fixed window, no more tasks are created.

    Other sources can still enter; after the window, admission resumes without real waiting.
    """
    clock = [10.0]
    monkeypatch.setattr(delivery, "monotonic", lambda: clock[0], raising=False)
    delivered = []

    async def complete(email):
        """Collect execution results for synthetic emails that actually pass admission.

        Rejected requests do not reach this body; replace only downstream, not the rate-limit decision itself.
        """
        delivered.append(email)

    dispatcher = ResetDispatcher(None, object())
    monkeypatch.setattr(dispatcher, "_run", complete)
    for index in range(6):
        dispatcher.submit(f"one-{index}@example.invalid", source="192.0.2.1")
        await dispatcher.close()
    assert len(delivered) == 5
    dispatcher.submit("other@example.invalid", source="192.0.2.2")
    await dispatcher.close()
    assert len(delivered) == 6
    clock[0] += 60
    dispatcher.submit("retry@example.invalid", source="192.0.2.1")
    await dispatcher.close()
    assert delivered[-1] == "retry@example.invalid"


async def test_reset_disabled_delivery_has_no_tasks_or_work():
    """When no mail deliverer is configured, no background task is allocated for any email.

    Preserving the original uniform-response boundary and establishing no email or source history cache.
    """
    dispatcher = ResetDispatcher(None, None)
    for index in range(100):
        dispatcher.submit(f"user-{index}@example.invalid")
    assert not dispatcher.pending


async def test_reset_email_cooldown_is_shared_between_dispatchers(site):
    """Two independent deliverers share the real database; an unconsumed new token suppresses a second email.

    A new request after the window is still issued normally.
    """
    client, db = site
    await setup(client)
    messages = []

    class CapturedDelivery:
        """Replace only the outbound mail delivery interface and store synthetic mail in memory.

        Account lookup, installation lock, issuance, cooldown, and commit still run real production code.
        """

        async def send(self, recipient, _subject, body):
            """Collect mail generated for the dedicated account in memory and verify delivery count.

            Connect to no external mail service and write no one-time reset link to test logs.
            """
            messages.append((recipient, body))

    settings = Settings(
        database_url=db.settings.database_url,
        public_url="http://127.0.0.1:18889",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
    )
    first = ResetDispatcher(settings, CapturedDelivery())
    second = ResetDispatcher(settings, CapturedDelivery())
    first.submit("admin@example.com")
    await first.close()
    tokens = ResetTokenRow.objects.using(orm_alias(db.settings))
    original = (await tokens.aget()).token_hash
    second.submit("ADMIN@example.com")
    await second.close()
    assert len(messages) == 1
    assert (await tokens.aget()).token_hash == original
    await tokens.aupdate(issued_at=now() - timedelta(seconds=61))
    second.submit("admin@example.com")
    await second.close()
    assert len(messages) == 2
    assert (await tokens.aget()).token_hash != original


@pytest.mark.parametrize("expired", [False, True])
async def test_reset_expiry_uses_database_clock_not_api_clock(
    site, monkeypatch, expired
):
    """Issuance and confirmation share database UTC.

    An API host clock one year fast or slow does not change whether the token is actually accepted inside or outside the
    database validity period.
    """
    from srv.accounts import auth_drf

    client, db = site
    await setup(client)
    await login(client)
    user = (await client.get("/api/v1/account")).json()["data"]["id"]
    url = (await client.post(f"/api/v1/admin/users/{user}/reset-link", json={})).json()[
        "data"
    ]["url"]
    token = url.split("token=")[1]
    if expired:
        await ResetTokenRow.objects.using(orm_alias(db.settings)).all().aupdate(
            expires_at=now() - timedelta(seconds=1)
        )
    host_clock = now() + timedelta(days=-366 if expired else 366)
    monkeypatch.setattr(auth_drf, "now", lambda: host_clock)
    response = await client.post(
        "/api/v1/auth/password-reset/confirm",
        json={"token": token, "newPassword": "Changed password 123!"},
    )
    assert response.status_code == (400 if expired else 200)

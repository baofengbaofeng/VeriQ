"""Use real HTTP and transactions to prove self-revocation participates in the installation guard.

Clears the browser session only after a successful commit.
"""

import asyncio

import pytest
from django.db import IntegrityError, connections
from django.db.backends.utils import CursorWrapper

from control_fixture import hold_installation_lock
from srv.core.logging_context import current_trace
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias
from test_auth import login, setup


async def test_revoke_own_waits_for_installation_boundary(site, monkeypatch):
    """When another transaction holds the installation lock, self-revocation must queue and commit only after release.

    The old credential replayed is still rejected, and a successful response clears the browser session.
    """
    client, db = site
    await setup(client)
    await login(client)
    original = client.cookies.get("veriq_session")
    attempted = asyncio.Event()
    loop = asyncio.get_running_loop()
    execute = CursorWrapper.execute
    trace_id = "a" * 32

    def observe(cursor, statement, params=None):
        """Observe only the installation-row-lock query that the actual driver starts executing.

        A wait signal confirms the request entered the database guard instead of guessing scheduling order
        with fixed sleeps.
        """
        trace = current_trace()
        if (
            trace is not None
            and trace.trace_id == trace_id
            and "veriq_installation" in statement
            and "FOR UPDATE" in statement
        ):
            loop.call_soon_threadsafe(attempted.set)
        return execute(cursor, statement, params)

    monkeypatch.setattr(CursorWrapper, "execute", observe)
    async with hold_installation_lock(db):
        request = asyncio.create_task(
            client.post(
                "/api/v1/account/sessions/revoke",
                json={},
                headers={"X-Trace-Id": trace_id},
            )
        )
        waiting = asyncio.create_task(attempted.wait())
        try:
            async with asyncio.timeout(5):
                done, _ = await asyncio.wait(
                    {request, waiting}, return_when=asyncio.FIRST_COMPLETED
                )
            assert request not in done, "Revocation bypassed the installation lock"
        finally:
            waiting.cancel()
            await asyncio.gather(waiting, return_exceptions=True)
    response = await request
    assert response.status_code == 200
    assert 'veriq_session=""' in response.headers["set-cookie"]
    assert client.cookies.get("veriq_session") is None
    assert (
        await client.get(
            "/api/v1/auth/session", headers={"Cookie": f"veriq_session={original}"}
        )
    ).status_code == 401


@pytest.mark.parametrize("operation", ["password", "sessions/revoke"])
async def test_self_revocation_clears_cookie_only_after_commit(
    site, monkeypatch, operation
):
    """When an in-transaction failure is injected, keep the original session and Cookie.

    On successful commit, both entry points revoke the old session and clear the Cookie.
    """
    from srv.accounts import account_drf
    from srv.transport.native_control import native_state

    client, db = site
    await setup(client)
    await login(client)
    original = client.cookies.get("veriq_session")
    body = (
        {
            "currentPassword": "Long password 123!",
            "newPassword": "Changed password 123!",
        }
        if operation == "password"
        else {}
    )

    def reject_commit():
        """Reject the transaction at the actual commit stage.

        The test can distinguish clearing the Cookie early after audit from clearing it after commit.
        """
        raise IntegrityError("Synthetic commit failure")

    original_audit = account_drf._record_revocation

    def audit_then_reject(request, action, target):
        """Write the domain audit before rejecting the commit.

        Reject only the transaction commit on the Django connection used by this request.
        """
        original_audit(request, action, target)
        injection.setattr(
            connections[native_state(request).alias], "_commit", reject_commit
        )

    with monkeypatch.context() as injection:
        injection.setattr(account_drf, "_record_revocation", audit_then_reject)
        failed = await client.post(f"/api/v1/account/{operation}", json=body)
    assert failed.status_code == 409
    assert "set-cookie" not in failed.headers
    assert client.cookies.get("veriq_session") == original
    assert (await client.get("/api/v1/auth/session")).status_code == 200
    action = "password.changed" if operation == "password" else "sessions.revoked"
    written = AuditRow.objects.using(orm_alias(db.settings)).filter(action=action)
    assert not await written.aexists()
    successful = await client.post(f"/api/v1/account/{operation}", json=body)
    assert successful.status_code == 200
    assert 'veriq_session=""' in successful.headers["set-cookie"]
    assert client.cookies.get("veriq_session") is None
    assert (
        await client.get(
            "/api/v1/auth/session", headers={"Cookie": f"veriq_session={original}"}
        )
    ).status_code == 401
    assert (await written.aget()).has_actor_id


async def test_non_account_integrity_error_has_generic_private_response(
    site, monkeypatch
):
    """An integrity error outside account creation goes through the real error handler.

    Exposing only a generic conflict without account-specific meaning or underlying private text.
    """
    from srv.accounts import account_drf

    client, _ = site
    await setup(client)
    await login(client)

    def fail(*_args):
        """Inject a database integrity exception with a synthetic private marker inside the real business transaction.

        Verifying the public error mapping contains neither underlying text nor account-specific meaning.
        """
        raise IntegrityError("SYNTHETIC_DB_SECRET")

    monkeypatch.setattr(account_drf, "_record_revocation", fail)
    response = await client.post("/api/v1/account/sessions/revoke", json={})
    assert response.status_code == 409
    assert response.json()["code"] == "CONFLICT"
    assert response.json()["message"] == "Request conflicts with existing data"
    assert "SYNTHETIC" not in response.text
    assert (await client.get("/api/v1/auth/session")).status_code == 200

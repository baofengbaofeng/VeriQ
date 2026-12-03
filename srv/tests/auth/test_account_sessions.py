"""Verify display summaries, activity times, and permission scope with real login, account session listing.

Revoke routes; tests depend on no actual user or external service.
"""

from asyncio import gather
from datetime import datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from srv.accounts.auth.session_client import classify_session_client
from srv.accounts.employee_orm import create_employee_session, issue_employee_reset
from srv.accounts.models import (
    EmployeePasswordRow,
    EmployeeRow,
    GrantRow,
    ResetTokenRow,
    SessionRow,
)
from srv.core.clock import now, stamp
from srv.core.token_digest import digest
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from test_auth import login, setup

SESSIONS = "/api/v1/account/sessions"
CHROME_ON_MAC = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 example-extension"
)


@pytest.mark.parametrize(
    ("header", "expected"),
    [
        ("", (None, None)),
        ("unknown-client/1", ("OTHER", "OTHER")),
        (
            "Mozilla/5.0 (Windows NT 10.0) Chrome/130.0.0.0 Safari/537.36 Edg/130.0",
            ("EDGE", "WINDOWS"),
        ),
        (
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/605.1",
            ("SAFARI", "IOS"),
        ),
        (
            "Mozilla/5.0 (Linux; Android 14) Chrome/130.0.0.0 Safari/537.36",
            ("CHROME", "ANDROID"),
        ),
        (
            "Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0.0.0 Electron/45.0",
            ("ELECTRON", "LINUX"),
        ),
    ],
)
def test_session_client_hint_uses_specific_family(header, expected):
    """A browser compatibility marker must not override a more specific classification.

    An empty header keeps the unknown status, and all other input converges to a bounded display value.
    """
    assert classify_session_client(header) == expected


async def test_session_summary_and_activity_follow_authenticated_use(site):
    """The browser summary exposes only coarse classification, and activity updates keep the expiry time.

    Session probing and list reads do not mark the current session as recently used.
    """
    c, db = site
    assert (await setup(c)).status_code == 201
    c.headers["User-Agent"] = CHROME_ON_MAC
    assert (await login(c)).status_code == 200
    summary = (await c.get(SESSIONS)).json()["data"]["items"][0]
    assert summary["browser"] == "CHROME"
    assert summary["browserVersion"] == "130"
    assert summary["operatingSystem"] == "MACOS"
    assert summary["lastActiveAt"] == summary["createdAt"]
    assert set(summary) == {
        "id",
        "current",
        "createdAt",
        "expiresAt",
        "browser",
        "browserVersion",
        "operatingSystem",
        "lastActiveAt",
    }

    # Set the session to historical activity directly without real waiting; then observe server-recorded
    # changes and throttling boundaries through independent requests.
    previous = now() - timedelta(minutes=2)
    await SessionRow.objects.using(orm_alias(db.settings)).filter(
        business_id=summary["id"]
    ).aupdate(last_active_at=previous)
    assert (await c.get("/api/v1/auth/session")).status_code == 200
    listing = (await c.get(SESSIONS)).json()["data"]["items"][0]
    assert listing["lastActiveAt"] == stamp(previous)

    started = now()
    assert (await c.get("/api/v1/account")).status_code == 200
    for _ in range(30):
        listing = (await c.get(SESSIONS)).json()["data"]["items"][0]
        if listing["lastActiveAt"] != stamp(previous):
            break
    assert stamp(started) <= listing["lastActiveAt"] <= stamp(now())
    assert listing["expiresAt"] == summary["expiresAt"]
    assert (await c.get("/api/v1/account")).status_code == 200
    assert (await c.get(SESSIONS)).json()["data"]["items"] == [listing]


async def test_account_and_session_routes_use_native_drf(site):
    """Verify profile, pagination, self-rejection, and account-level revocation through real requests."""
    pytest.importorskip("MySQLdb")
    pytest.importorskip("rest_framework")

    client, _ = site
    assert (await setup(client)).status_code == 201
    client.headers["User-Agent"] = CHROME_ON_MAC
    assert (await login(client)).status_code == 200
    profile = (await client.get("/api/v1/account")).json()["data"]
    assert profile["email"] == "admin@example.com" and profile["systemAdmin"] is True
    summary = (await client.get(SESSIONS, params={"page": 1, "size": 1})).json()["data"]
    current = summary["items"][0]
    assert current["current"] and summary["total"] == 1
    assert current["browserVersion"] == "130"
    display_time = datetime.fromisoformat(current["createdAt"]) + timedelta(hours=8)
    filtered = await client.get(
        SESSIONS, params={"q": display_time.strftime("%Y-%m-%d %H:%M:%S")}
    )
    assert filtered.json()["data"]["total"] == 1
    client.headers.update(
        {
            "Sec-CH-UA-Full-Version-List": '"Google Chrome";v="130.0.6723.92"',
            "Sec-CH-UA-Platform": '"macOS"',
            "Sec-CH-UA-Platform-Version": '"15.1.2"',
        }
    )
    refined = await client.get(
        SESSIONS, params={"q": "Chrome 130.0.6723.92 / macOS 15.1.2"}
    )
    enriched = refined.json()["data"]["items"][0]
    assert enriched["browserVersion"] == "130.0.6723.92"
    assert enriched["operatingSystemVersion"] == "15.1.2"
    assert set(enriched) == set(current) | {"operatingSystemVersion"}
    blocked = await client.delete(f"{SESSIONS}/{current['id']}")
    assert (blocked.status_code, blocked.json()["code"]) == (
        409,
        "CANNOT_REVOKE_CURRENT_SESSION",
    )
    revoked = await client.post(f"{SESSIONS}/revoke", json={})
    assert (revoked.status_code, revoked.json()["data"]) == (200, {})
    assert "veriq_session" in revoked.headers["set-cookie"]
    assert (await client.get("/api/v1/account")).status_code == 401


async def test_native_password_change_revokes_sessions_tokens_and_grants_atomically(
    site, monkeypatch
):
    pytest.importorskip("MySQLdb")
    pytest.importorskip("rest_framework")
    from srv.accounts import account_drf

    client, db = site
    assert (await setup(client)).status_code == 201
    assert (await login(client)).status_code == 200
    session_id = (await client.get(SESSIONS)).json()["data"]["items"][0]["id"]
    grant_key = "b" * 64
    alias = orm_alias(db.settings)
    employees = EmployeePasswordRow.objects.using(alias)
    grants = GrantRow.objects.using(alias)
    employee = await employees.aget()
    user_id, original_hash = employee.business_id, employee.password_hash

    def seed_credentials():
        grants.create(
            key=grant_key,
            user_id=user_id,
            session_id=session_id,
            authenticated_at=now(),
            expires_at=now() + timedelta(hours=1),
            revoked=False,
            created_by=user_id,
            updated_by=user_id,
        )
        reset_token, _ = issue_employee_reset(alias, user_id, user_id, 20)
        return digest(reset_token)

    reset_hash = await run_orm_transaction(alias, seed_credentials)
    tokens = ResetTokenRow.objects.using(alias).filter(token_hash=reset_hash)
    sessions = SessionRow.objects.using(alias).filter(business_id=session_id)
    path = "/api/v1/account/password"
    replacement = "Another password 123!"
    body = {"currentPassword": "Long password 123!", "newPassword": replacement}
    rejected = await client.post(path, json={**body, "currentPassword": "wrong"})
    assert (rejected.status_code, rejected.json()["code"]) == (400, "INVALID_PASSWORD")
    assert "set-cookie" not in rejected.headers

    def fail_audit(*args, **kwargs):
        raise RuntimeError("Synthetic audit write failure")

    with monkeypatch.context() as failure:
        failure.setattr(account_drf, "_record_revocation", fail_audit)
        rolled_back = await client.post(path, json=body)
    assert rolled_back.status_code == 500 and "set-cookie" not in rolled_back.headers
    assert (await employees.aget(business_id=user_id)).password_hash == original_hash
    assert (await grants.aget(key=grant_key)).revoked is False
    assert await tokens.aexists()
    assert await sessions.aexists()

    changed = await client.post(path, json=body)
    assert (
        changed.status_code == 200 and "veriq_session" in changed.headers["set-cookie"]
    )
    saved = await employees.aget(business_id=user_id)
    assert saved.password_hash != original_hash
    directory_entry = await EmployeeRow.objects.using(alias).aget(business_id=user_id)
    assert directory_entry.has_oauth_revoked_before
    assert (await grants.aget(key=grant_key)).revoked is True
    assert not await tokens.aexists()
    assert not await sessions.aexists()
    audit = await AuditRow.objects.using(alias).aget(action="password.changed")
    assert (audit.actor_id, audit.target_id, audit.has_workspace_id) == (
        user_id,
        user_id,
        False,
    )
    assert (await login(client)).status_code == 401
    assert (await login(client, password=replacement)).status_code == 200


async def test_revoke_only_unexpired_other_sessions_owned_by_caller(site):
    """Log in current, other, and foreign account sessions respectively.

    Verify the real authentication result of a single invalidation, same-origin gating, and that a
    rejection produces no audit record.
    """
    c, db = site
    assert (await setup(c)).status_code == 201
    assert (await login(c)).status_code == 200
    current = (await c.get(SESSIONS)).json()["data"]["items"][0]["id"]
    foreign_email = "other-session@veriq.test"
    created = await c.post(
        "/api/v1/admin/users",
        json={
            "email": foreign_email,
            "displayName": "Other session owner",
            "password": "Long password 123!",
            "systemAdmin": False,
        },
    )
    assert created.status_code == 201

    origin = str(c.base_url).rstrip("/")
    async with (
        httpx.AsyncClient(base_url=origin, headers={"Origin": origin}) as other,
        httpx.AsyncClient(base_url=origin, headers={"Origin": origin}) as foreign,
    ):
        for client in (other, foreign):
            setup_response = await client.get("/api/v1/setup")
            client.headers["X-CSRF-Token"] = setup_response.json()["data"]["csrfToken"]
        assert (await login(other)).status_code == 200
        assert (await login(foreign, foreign_email)).status_code == 200
        target = next(
            row["id"]
            for row in (await c.get(SESSIONS)).json()["data"]["items"]
            if not row["current"]
        )
        foreign_id = (await foreign.get(SESSIONS)).json()["data"]["items"][0]["id"]
        alias = orm_alias(db.settings)
        owner = await EmployeeRow.objects.using(alias).aget(system_admin=True)
        expired = await run_orm_transaction(
            alias,
            lambda: create_employee_session(
                alias,
                employee_id=owner.business_id,
                token_hash=digest("synthetic-expired-session"),
                created=now() - timedelta(hours=1),
                expires=now() - timedelta(minutes=1),
                editor=owner.business_id,
                metadata={},
            ),
        )
        destination = f"{SESSIONS}/{target}"
        for headers in (
            {"X-CSRF-Token": ""},
            {"Origin": "https://foreign-origin.test"},
        ):
            assert (await c.delete(destination, headers=headers)).status_code == 403
        assert (await other.get("/api/v1/auth/session")).status_code == 200

        response = await c.delete(f"{SESSIONS}/{current.upper()}")
        assert (response.status_code, response.json()["code"]) == (
            409,
            "CANNOT_REVOKE_CURRENT_SESSION",
        )
        for unavailable in (expired.business_id, foreign_id, str(uuid4())):
            response = await c.delete(f"{SESSIONS}/{unavailable}")
            assert (response.status_code, response.json()["code"]) == (
                404,
                "SESSION_NOT_FOUND",
            )
        # When the same session is revoked concurrently twice, only one request deletes the record and succeeds;
        # the other keeps the no-valid-session result.
        first, second = await gather(c.delete(destination), c.delete(destination))
        successful, unavailable = sorted(
            (first, second), key=lambda response: response.status_code
        )
        assert successful.status_code == 200 and successful.json()["data"] == {}
        assert (unavailable.status_code, unavailable.json()["code"]) == (
            404,
            "SESSION_NOT_FOUND",
        )
        assert (await other.get("/api/v1/auth/session")).status_code == 401
        assert (await foreign.get("/api/v1/auth/session")).status_code == 200
        assert (await c.get("/api/v1/auth/session")).status_code == 200
        assert [
            row["id"] for row in (await c.get(SESSIONS)).json()["data"]["items"]
        ] == [current]

        audit = await AuditRow.objects.using(alias).aget(action="session.revoked")
        assert (audit.actor_id, audit.target_id, audit.has_workspace_id) == (
            owner.business_id,
            target,
            False,
        )

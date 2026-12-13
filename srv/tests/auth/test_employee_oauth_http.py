"""A dedicated MySQL and real loopback authorization service verify Cookie/OAuth behavior on the same routes.

Test instances and ports are isolated from other development tasks.
"""

import base64
import asyncio
import json
import runpy
import time
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs
from uuid import uuid4

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fake_upstream import json_response, listen_upstream
from test_auth import setup, login

from srv.accounts.auth.oauth_settings import EmployeeOAuthSettings
from srv.accounts.models import EmployeeRow, GrantRow
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias
from control_fixture import bind_loopback_sockets, listen_control
from srv.config.settings import Settings
from test_workspace import client, new_member, workspace


@pytest.fixture(name="oauth_deployment")
async def oauth_fixture():
    """The authorization service uses an independent random listener and real RSA signatures.

    The resource server must actually perform introspection to obtain the current authorization state.
    """
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key()))
    public.update(kid="fixture-one", alg="RS256", use="sig")
    state = SimpleNamespace(tokens={}, inactive=set(), calls=0, introspection_available=True)

    async def oauth(request):
        """Deliver the real JWKS or verify the introspection identity according to the method.

        Return whether the current token is still valid.
        """
        if (request.method, request.url.path) == ("GET", "/keys"):
            return json_response({"keys": [public]})
        if (request.method, request.url.path) != ("POST", "/introspect"):
            return httpx.Response(404)
        expected = "Basic " + base64.b64encode(b"veriq-resource:synthetic-only").decode()
        if request.headers.get("Authorization") != expected:
            return httpx.Response(401)
        if not state.introspection_available:
            return httpx.Response(503)
        state.calls += 1
        token = parse_qs(request.content.decode()).get("token", [""])[0]
        claims = state.tokens.get(token, {})
        return json_response({**claims, "active": bool(claims) and token not in state.inactive})

    def issue(**changes):
        claims = {
            "iss": origin,
            "aud": "veriq-api",
            "client_id": "veriq-desktop",
            "sub": "employee",
            "grant_id": str(uuid4()),
            "scope": "openid veriq:employee",
            "iat": int(time.time()),
            "auth_time": int(time.time()) - 2,
            "exp": int(time.time()) + 300,
            **changes,
        }
        token = jwt.encode(claims, key, algorithm="RS256", headers={"kid": "fixture-one"})
        state.tokens[token] = claims
        return token

    async with listen_upstream(oauth) as origin:
        state.configuration = EmployeeOAuthSettings(
            issuer=origin,
            audience="veriq-api",
            client_id="veriq-desktop",
            jwks_url=origin + "/keys",
            introspection_url=origin + "/introspect",
            introspection_client_id="veriq-resource",
            introspection_client_secret="synthetic-only",
            subjects={"employee": "11111111-1111-4111-8111-111111111111"},
        )

        state.issue = issue
        yield state


async def authorize(c, deployment):
    """Bootstrap an existing employee through a real Cookie.

    Then map the fixed upstream subject to an existing UUID without creating a second account or password record.
    """
    assert (await setup(c)).status_code == 201
    assert (await login(c)).status_code == 200
    user = (await c.get("/api/v1/account")).json()["data"]
    deployment.configuration.subjects["employee"] = user["id"]
    return deployment.issue(), user


async def test_native_oauth_grant_uses_published_django_rows(oauth_deployment, site):
    """Verify that the first reused grant and session belong to the same actual employee.

    They cannot continue to be used after revocation.
    """
    from srv.accounts.models import GrantRow, SessionRow
    from srv.persistence.django_orm import orm_alias

    c, db = site
    token, employee = await authorize(c, oauth_deployment)
    headers = {"Authorization": "Bearer " + token}
    first = await c.get("/api/v1/account", headers=headers)
    assert first.status_code == 200, first.text
    second = await c.get("/api/v1/auth/session", headers=headers)
    assert second.status_code == 200, second.text
    assert second.json()["data"]["user"]["id"] == employee["id"]
    assert second.json()["data"]["csrfToken"] == "not-applicable"
    alias = orm_alias(db.settings)
    grant = await GrantRow.objects.using(alias).aget(user_id=employee["id"])
    session = await SessionRow.objects.using(alias).aget(business_id=grant.session_id)
    assert session.user_id == employee["id"]
    assert grant.expires_at == session.expires_at == grant.authenticated_at + timedelta(days=90)
    browser = (
        await SessionRow.objects.using(alias)
        .exclude(business_id=grant.session_id)
        .aget(user_id=employee["id"])
    )
    assert browser.expires_at - browser.created_at == timedelta(days=14)
    # Refresh rotates the short-lived access token without extending the original grant.
    old = oauth_deployment.tokens[token]
    refreshed = oauth_deployment.issue(
        grant_id=old["grant_id"], auth_time=old["auth_time"], exp=old["exp"] + 60
    )
    rotated = await c.get("/api/v1/auth/session", headers={"Authorization": "Bearer " + refreshed})
    assert rotated.status_code == 200
    assert rotated.json()["data"]["expiresAt"] == second.json()["data"]["expiresAt"]
    expired = oauth_deployment.issue(auth_time=int(time.time()) - 91 * 86400)
    rejected = await c.get("/api/v1/account", headers={"Authorization": "Bearer " + expired})
    assert rejected.status_code == 401
    assert await GrantRow.objects.using(alias).acount() == 1
    assert await SessionRow.objects.using(alias).filter(user_id=employee["id"]).acount() == 2
    assert grant.created_by == session.created_by == "USER:" + employee["id"]
    logout = await c.post("/api/v1/auth/logout", headers=headers, json={})
    assert logout.status_code == 200, logout.text
    denied = await c.get("/api/v1/account", headers=headers)
    assert denied.json()["code"] == "OAUTH_REAUTHENTICATION_REQUIRED"


async def test_cookie_oauth_share_business_reads_writes_and_device_boundary(oauth_deployment, site):
    """Verify that OAuth and Cookie read the same account and business resources.

    Check the access boundary between employee credentials and device interfaces.
    """
    c, _ = site
    token, expected = await authorize(c, oauth_deployment)
    async with httpx.AsyncClient(
        base_url=str(c.base_url), headers={"Authorization": "Bearer " + token}
    ) as native:
        account = await native.get("/api/v1/account")
        assert account.status_code == 200, account.text
        assert account.json()["data"] == expected
        assert "set-cookie" not in account.headers
        created = await native.post(
            "/api/v1/workspaces", json={"key": "oauth", "name": "OAuth workspace"}
        )
        assert created.status_code == 201, created.text
        workspace_id = created.json()["data"]["id"]
        path = f"/api/v1/workspaces/{workspace_id}"
        assert (await native.get(path)).json()["data"] == (await c.get(path)).json()["data"]
        # The native employee uses the same authorized workspace and private temporary table; reads, writes, and
        # cleanup are all performed by the Bearer identity.
        collection = path + "/table-queries"
        created_table = await native.post(collection, json={"kind": "MESSAGE_TABLE", "rows": []})
        assert created_table.status_code == 201, created_table.text
        table = collection + "/" + created_table.json()["data"]["id"]
        page = await native.get(table, params={"revision": 1, "page": 2, "size": 1})
        assert page.status_code == 200 and page.json()["data"]["totalPages"] == 0
        closed = await native.delete(table)
        assert closed.status_code == 204 and "set-cookie" not in closed.headers
        for suffix in [
            "/agent/settings",
            "/execution-plans",
            "/service-accounts",
            "/runs",
        ]:
            response = await native.get(path + suffix)
            assert response.status_code == 200, response.text
        for path, method, body in [
            ("/api/v1/runtime/self", "GET", None),
            (
                "/api/v1/runtime/jobs/claim",
                "POST",
                {
                    "runnerId": str(uuid4()),
                    "clientRequestId": str(uuid4()),
                    "availableSlots": 1,
                    "capabilities": {
                        "engineVersion": "0.1.0",
                        "os": "linux",
                        "arch": "x64",
                        "browsers": ["chromium"],
                    },
                },
            ),
        ]:
            response = await native.request(method, path, json=body)
            assert response.status_code == 401, response.text
        denied = await c.get(
            "/api/v1/account",
            headers={"Authorization": "Bearer synthetic-device-token"},
        )
        assert denied.status_code == 401
        public = (await native.get("/api/v1/auth/oauth/config")).json()["data"]
        assert set(public) == {"issuer", "clientId", "audience", "scope"}
        session = await native.get("/api/v1/auth/session")
        assert session.status_code == 200 and "set-cookie" not in session.headers


async def test_local_revoke_preserves_grant_tombstone_and_rejects_refresh(oauth_deployment, site):
    """After revoking the local session, check that the database still records the revocation marker.

    Verify that a reissued upstream grant token cannot restore access.
    """
    c, db = site
    token, _ = await authorize(c, oauth_deployment)
    headers = {"Authorization": "Bearer " + token}
    assert (await c.get("/api/v1/account", headers=headers)).status_code == 200
    sessions = (await c.get("/api/v1/account/sessions")).json()["data"]["items"]
    native_session = next(row["id"] for row in sessions if row.get("browser") == "ELECTRON")
    assert (await c.delete(f"/api/v1/account/sessions/{native_session}")).status_code == 200
    old = oauth_deployment.tokens[token]
    refreshed = oauth_deployment.issue(
        grant_id=old["grant_id"], auth_time=old["auth_time"], exp=old["exp"] + 1
    )
    assert (
        await c.get("/api/v1/account", headers={"Authorization": "Bearer " + refreshed})
    ).status_code == 401
    grant = await GrantRow.objects.using(orm_alias(db.settings)).aget(session_id=native_session)
    assert grant.revoked is True


async def test_account_revoke_also_blocks_previously_unseen_grants(oauth_deployment, site):
    """Revoke employee authorization at the account level.

    Then request the same protected account endpoint with both an already-used and a previously unseen
    raw token.
    """
    c, _ = site
    token, _ = await authorize(c, oauth_deployment)
    unseen = oauth_deployment.issue()
    assert (
        await c.get("/api/v1/account", headers={"Authorization": "Bearer " + token})
    ).status_code == 200
    assert (await c.post("/api/v1/account/sessions/revoke", json={})).status_code == 200
    for value in [token, unseen]:
        response = await c.get("/api/v1/account", headers={"Authorization": "Bearer " + value})
        assert response.status_code == 401, response.text


async def test_upstream_revoke_and_account_disable_do_not_fall_back_to_cookie(
    oauth_deployment, site
):
    """First revoke the upstream token, then disable the local account.

    Each step verifies the expected rejection for explicit employee credentials and existing browser sessions.
    """
    c, db = site
    token, user = await authorize(c, oauth_deployment)
    assert (
        await c.get("/api/v1/account", headers={"Authorization": "Bearer " + token})
    ).status_code == 200
    oauth_deployment.inactive.add(token)
    assert (
        await c.get("/api/v1/account", headers={"Authorization": "Bearer " + token})
    ).status_code == 401
    assert (await c.get("/api/v1/account")).status_code == 200
    oauth_deployment.inactive.clear()
    await (
        EmployeeRow.objects.using(orm_alias(db.settings))
        .filter(business_id=user["id"])
        .aupdate(disabled=True)
    )
    assert (
        await c.get("/api/v1/account", headers={"Authorization": "Bearer " + token})
    ).status_code == 401
    assert (await c.get("/api/v1/account")).status_code == 401


async def test_oauth_obeys_current_membership_and_cross_workspace_denial(oauth_deployment, site):
    """The same ordinary employee reads an authorized space through Cookie and OAuth respectively, denies cross-space.

    Over-privileged writes, and a role change takes effect on the original token immediately.
    """
    c, _ = site
    await authorize(c, oauth_deployment)
    allowed = await workspace(c, "allowed")
    forbidden = await workspace(c, "forbidden")
    uid = await new_member(c, allowed)
    oauth_deployment.configuration.subjects["employee"] = uid
    token = oauth_deployment.issue()
    async with (
        client(c, "member@example.com") as browser,
        httpx.AsyncClient(
            base_url=str(c.base_url), headers={"Authorization": "Bearer " + token}
        ) as native,
    ):
        for transport in [browser, native]:
            assert (await transport.get(f"/api/v1/workspaces/{allowed}")).status_code == 200
            assert (await transport.get(f"/api/v1/workspaces/{forbidden}")).status_code == 403
            assert (
                await transport.patch(f"/api/v1/workspaces/{allowed}", json={"name": "Denied"})
            ).status_code == 403
        response = await c.put(
            f"/api/v1/workspaces/{allowed}/members/{uid}",
            json={"role": "ADMIN", "status": "ACTIVE"},
        )
        assert response.status_code == 200, response.text
        assert (
            await native.patch(f"/api/v1/workspaces/{allowed}", json={"name": "Allowed"})
        ).status_code == 200


async def test_revocation_reaches_independent_application_and_database_pool(
    oauth_deployment, site, monkeypatch
):
    """The second application derives an independent database pool from the actual test connection without relying on.

    An explicit environment path; accept first, then revoke across applications, and the old grant cannot be restored
    from local cache.
    """
    c, db = site
    token, _ = await authorize(c, oauth_deployment)
    with monkeypatch.context() as patch:
        patch.delenv("VERIQ_TEST_ENV_PATH", raising=False)
        settings = Settings(
            database_url=db.settings.database_url,
            public_url=str(c.base_url).rstrip("/"),
            master_key="a" * 64,
            signing_key="b" * 64,
            environment="development",
            employee_oauth=oauth_deployment.configuration,
        )
        peer_db = Database(settings)
        sockets = bind_loopback_sockets()
        origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
        try:
            async with (
                listen_control(settings, peer_db, sockets),
                httpx.AsyncClient(
                    base_url=origin,
                    headers={"Authorization": "Bearer " + token},
                    trust_env=False,
                ) as native,
            ):
                assert (await native.get("/api/v1/account")).status_code == 200
                assert (await c.post("/api/v1/account/sessions/revoke", json={})).status_code == 200
                old = oauth_deployment.tokens[token]
                refreshed = oauth_deployment.issue(
                    grant_id=old["grant_id"], auth_time=old["auth_time"]
                )
                for value in [token, refreshed]:
                    assert (
                        await native.get(
                            "/api/v1/account",
                            headers={"Authorization": "Bearer " + value},
                        )
                    ).status_code == 401
        finally:
            await peer_db.close()


async def test_idle_notification_stream_closes_after_upstream_revoke(oauth_deployment, site):
    """After the first delivery, revoke upstream authorization on a real notification stream.

    The connection must close even without new messages, and post-close monitoring must not keep accessing the
    authorization service.
    """
    c, _ = site
    token, _ = await authorize(c, oauth_deployment)
    async with httpx.AsyncClient(base_url=str(c.base_url), timeout=12) as native:
        async with native.stream(
            "POST",
            "/api/v1/notifications/stream",
            json={},
            headers={"Authorization": "Bearer " + token},
        ) as response:
            assert response.status_code == 200
            lines = response.aiter_lines()
            assert await anext(lines) == "event: inbox"
            oauth_deployment.inactive.add(token)
            async with asyncio.timeout(9):
                try:
                    async for _ in lines:
                        pass
                except httpx.RemoteProtocolError:
                    pass
    calls = oauth_deployment.calls
    await asyncio.sleep(5.2)
    assert oauth_deployment.calls == calls
    oauth_deployment.inactive.clear()
    async with httpx.AsyncClient(base_url=str(c.base_url), timeout=12) as native:
        async with native.stream(
            "POST",
            "/api/v1/notifications/stream",
            json={},
            headers={"Authorization": "Bearer " + token},
        ) as response:
            assert response.status_code == 200
            assert await anext(response.aiter_lines()) == "event: inbox"
        await asyncio.sleep(0.2)
        calls = oauth_deployment.calls
        await asyncio.sleep(5.2)
        assert oauth_deployment.calls == calls


async def test_native_host_and_installation_fixture_reach_real_resource_server(
    oauth_deployment, site, tmp_path, monkeypatch
):
    """The Node host interoperates with the installation-acceptance authorization fixture.

    An actual signed token must pass real resource-service authentication, and after logout the original token cannot
    keep reading the account.
    """
    c, db = site
    _, user = await authorize(c, oauth_deployment)
    await (
        EmployeeRow.objects.using(orm_alias(db.settings))
        .filter(business_id=user["id"])
        .aupdate(email="desktop-admin@example.com")
    )
    fixture = Path("tests/e2e/desktop/desktop_oauth.py").resolve()
    monkeypatch.syspath_prepend(str(fixture.parent))
    provider = runpy.run_path(str(fixture))["DesktopOAuth"](port=0)
    sockets = bind_loopback_sockets()
    origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
    settings = Settings(
        database_url=db.settings.database_url,
        public_url=origin,
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        employee_oauth=provider.settings,
    )
    module = Path("desktop/src/main/auth/oauth.ts").resolve().as_uri()
    script = tmp_path / "native-oauth.mjs"
    script.write_text(
        """
import assert from 'node:assert/strict';
import { NativeOAuth } from MODULE;
let saved;
const origin = process.argv[2];
const oauth = new NativeOAuth(origin, fetch, {
    read: async () => saved,
    write: async value => { saved = value; },
    clear: async () => { saved = undefined; },
}, async url => { await fetch(url); });
await oauth.login();
const token = await oauth.accessToken();
const read = () => fetch(origin + '/api/v1/auth/session', { headers: { Authorization: 'Bearer ' + token } });
const response = await read();
assert.equal(response.status, 200);
assert.equal(response.headers.get('set-cookie'), null);
assert.equal((await response.json()).data.user.email, 'desktop-admin@example.com');
await oauth.logout();
assert.equal((await read()).status, 401);
assert.equal(saved, undefined);
""".replace("MODULE", json.dumps(module)),
    )
    process = None
    try:
        await provider.start(orm_alias(settings), origin)
        async with listen_control(settings, db, sockets):
            process = await asyncio.create_subprocess_exec(
                "node",
                "--import",
                "tsx",
                str(script),
                origin,
                cwd=Path("desktop").resolve(),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=30)
            assert process.returncode == 0, (stdout + stderr).decode()
    finally:
        for bound in sockets:
            bound.close()
        if process is not None and process.returncode is None:
            process.kill()
            await process.wait()
        await provider.close()

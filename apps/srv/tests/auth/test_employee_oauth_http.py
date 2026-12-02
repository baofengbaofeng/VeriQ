"""专用 MySQL 与真实回环授权服务验证 Cookie/OAuth 同路由行为，测试实例和端口均与其他开发任务隔离。"""

import base64
import asyncio
import json
import runpy
import time
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs
from uuid import uuid4

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from sqlalchemy import select, update
from tornado.httpserver import HTTPServer
from tornado.netutil import bind_sockets
from tornado.web import Application, RequestHandler
from test_auth import setup, login

from veriq_server.auth.oauth_settings import EmployeeOAuthSettings
from veriq_server.db import OAuthGrant, User
from veriq_server.db import Database
from control_fixture import listen_control
from veriq_server.settings import Settings
from test_workspace import client, new_member, workspace


@pytest.fixture(name="oauth_deployment")
async def oauth_fixture():
    """授权服务使用独立随机监听与真实 RSA 签名，资源服务器必须实际发起 introspection 才能取得当前授权状态。"""
    sockets = bind_sockets(0, "127.0.0.1")
    origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key()))
    public.update(kid="fixture-one", alg="RS256", use="sig")
    state = SimpleNamespace(tokens={}, inactive=set(), calls=0, introspection_available=True)

    # Tornado 只对启用流式请求体的处理器调用 data_received，此处 GET 路由没有请求体。
    # pylint: disable-next=abstract-method
    class Keys(RequestHandler):
        """以本次用例生成的 RSA 公钥响应发现请求，让资源服务器实际验证传入令牌的签名及密钥标识。"""

        def get(self):
            """返回当前授权服务唯一发布的公钥及其算法，供资源服务器根据令牌中的密钥标识完成选择。"""
            self.write({"keys": [public]})

    # Tornado 未为此路由启用流式请求体，POST 处理器从已经读取完毕的 request.body 解析令牌。
    # pylint: disable-next=abstract-method
    class Introspect(RequestHandler):
        """模拟授权服务校验资源服务器身份并返回令牌状态，使测试能够检验撤销与服务不可用的行为。"""

        def post(self):
            """校验资源服务器的凭据与模拟服务状态，再从当前用例签发的令牌中查找声明并计算是否有效。"""
            expected = "Basic " + base64.b64encode(b"veriq-resource:synthetic-only").decode()
            if self.request.headers.get("Authorization") != expected:
                self.set_status(401)
                self.finish()
                return
            if not state.introspection_available:
                self.set_status(503)
                self.finish()
                return
            state.calls += 1
            token = parse_qs(self.request.body.decode()).get("token", [""])[0]
            claims = state.tokens.get(token, {})
            self.write({**claims, "active": bool(claims) and token not in state.inactive})

    server = HTTPServer(Application([(r"/keys", Keys), (r"/introspect", Introspect)]))
    server.add_sockets(sockets)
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

    state.issue = issue
    yield state
    server.stop()
    await server.close_all_connections()


async def authorize(c, deployment):
    """通过真实 Cookie 引导现有员工，再把固定上游 subject 映射到已存在 UUID，不创建第二份账号或密码资料。"""
    assert (await setup(c)).status_code == 201
    assert (await login(c)).status_code == 200
    user = (await c.get("/api/v1/account")).json()["data"]
    deployment.configuration.subjects["employee"] = user["id"]
    return deployment.issue(), user


async def test_native_oauth_grant_uses_published_django_rows(oauth_deployment, site, monkeypatch):
    """真实 OAuth 首次登记与授权重用在关闭 SQLAlchemy 登记时仍能访问原生账户。"""
    from veriq_server import native_control

    async def reject_old_store(*args, **kwargs):
        raise AssertionError("Native OAuth grant entered the old persistence layer")

    c, _ = site
    token, employee = await authorize(c, oauth_deployment)
    monkeypatch.setattr(native_control, "establish_employee", reject_old_store, raising=False)
    headers = {"Authorization": "Bearer " + token}
    first = await c.get("/api/v1/account", headers=headers)
    assert first.status_code == 200, first.text
    second = await c.get("/api/v1/auth/session", headers=headers)
    assert second.status_code == 200, second.text
    assert second.json()["data"]["user"]["id"] == employee["id"]
    assert second.json()["data"]["csrfToken"] == "not-applicable"
    logout = await c.post("/api/v1/auth/logout", headers=headers, json={})
    assert logout.status_code == 200, logout.text
    denied = await c.get("/api/v1/account", headers=headers)
    assert denied.json()["code"] == "OAUTH_REAUTHENTICATION_REQUIRED"


async def test_cookie_oauth_share_business_reads_writes_and_device_boundary(oauth_deployment, site):
    """核对 OAuth 和 Cookie 读取同一账号及业务资源，并验证员工凭据与设备接口之间的访问边界。"""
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
        # 原生员工使用同一受权工作区和私有临时表，读、写与回收均由 Bearer 身份完成。
        collection = path + "/table-queries"
        created_table = await native.post(collection, json={"kind": "MESSAGE_TABLE", "rows": []})
        assert created_table.status_code == 201, created_table.text
        table = collection + "/" + created_table.json()["data"]["id"]
        page = await native.get(table, params={"revision": 1, "page": 2, "size": 1})
        assert page.status_code == 200 and page.json()["data"]["totalPages"] == 0
        closed = await native.delete(table)
        assert closed.status_code == 204 and "set-cookie" not in closed.headers
        for suffix in ["/agent/settings", "/execution-plans", "/service-accounts", "/runs"]:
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
            "/api/v1/account", headers={"Authorization": "Bearer synthetic-device-token"}
        )
        assert denied.status_code == 401
        public = (await native.get("/api/v1/auth/oauth/config")).json()["data"]
        assert set(public) == {"issuer", "clientId", "audience", "scope"}
        session = await native.get("/api/v1/auth/session")
        assert session.status_code == 200 and "set-cookie" not in session.headers


async def test_local_revoke_preserves_grant_tombstone_and_rejects_refresh(oauth_deployment, site):
    """撤销本地会话后检查数据库仍记录撤销标记，并验证重新签发的同一上游授权令牌无法恢复访问。"""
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
    async with db.sessions() as session:
        grant = await session.scalar(
            select(OAuthGrant).where(OAuthGrant.session_id == native_session)
        )
        assert grant.revoked is True


async def test_account_revoke_also_blocks_previously_unseen_grants(oauth_deployment, site):
    """从账号层撤销员工授权，再用已使用和此前未见过的两份原始令牌分别请求同一受保护账号接口。"""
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
    """先撤销上游令牌，再禁用本地账号，两步分别验证显式员工凭据和已有浏览器会话收到预期拒绝。"""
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
    async with db.sessions.begin() as session:
        await session.execute(update(User).where(User.id == user["id"]).values(disabled=True))
    assert (
        await c.get("/api/v1/account", headers={"Authorization": "Bearer " + token})
    ).status_code == 401
    assert (await c.get("/api/v1/account")).status_code == 401


async def test_oauth_obeys_current_membership_and_cross_workspace_denial(oauth_deployment, site):
    """同一普通员工分别经 Cookie 和 OAuth 读取授权空间并拒绝跨空间与越权写入，角色变更立即作用于原令牌。"""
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
    """第二应用从实际测试连接派生独立数据库池，不依赖显式环境路径；先接纳再跨应用撤销，旧授权不能由本地缓存恢复。"""
    c, db = site
    token, _ = await authorize(c, oauth_deployment)
    with monkeypatch.context() as patch:
        patch.delenv("VERIQ_TEST_ENV_PATH", raising=False)
        settings = Settings(
            database_url=db.engine.url.render_as_string(hide_password=False),
            public_url=str(c.base_url).rstrip("/"),
            master_key="a" * 64,
            signing_key="b" * 64,
            environment="development",
            employee_oauth=oauth_deployment.configuration,
        )
        peer_db = Database(settings)
        sockets = bind_sockets(0, "127.0.0.1")
        origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
        try:
            async with (
                listen_control(settings, peer_db, sockets),
                httpx.AsyncClient(
                    base_url=origin, headers={"Authorization": "Bearer " + token}, trust_env=False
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
                            "/api/v1/account", headers={"Authorization": "Bearer " + value}
                        )
                    ).status_code == 401
        finally:
            await peer_db.close()


async def test_idle_notification_stream_closes_after_upstream_revoke(oauth_deployment, site):
    """真实通知流在首次投递后撤销上游授权，即使没有新消息也必须关闭连接，结束后的监控不再继续访问授权服务。"""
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
    oauth_deployment, site, tmp_path
):
    """Node 宿主与安装验收授权夹具互通，实际签名令牌必须经过真实资源服务鉴权，退出后原令牌不可继续读取账号。"""
    c, db = site
    _, user = await authorize(c, oauth_deployment)
    async with db.sessions.begin() as session:
        await session.execute(
            update(User).where(User.id == user["id"]).values(email="desktop-admin@example.com")
        )
    provider = runpy.run_path("tests/e2e/desktop_oauth.py")["DesktopOAuth"](port=0)
    sockets = bind_sockets(0, "127.0.0.1")
    origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
    provider.start(db, origin)
    settings = Settings(
        database_url=str(db.engine.url.render_as_string(hide_password=False)),
        public_url=origin,
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        employee_oauth=provider.settings,
    )
    module = Path("apps/desktop/src/main/oauth.ts").resolve().as_uri()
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
        async with listen_control(settings, db, sockets):
            process = await asyncio.create_subprocess_exec(
                "node",
                "--import",
                "tsx",
                str(script),
                origin,
                cwd=Path("apps/desktop").resolve(),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=30)
            assert process.returncode == 0, (stdout + stderr).decode()
    finally:
        if process is not None and process.returncode is None:
            process.kill()
            await process.wait()
        await provider.close()

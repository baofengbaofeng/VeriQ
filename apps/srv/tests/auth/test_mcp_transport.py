"""让真实授权服务和测试数据库共同验证 MCP 工作区发现、令牌生命周期及 HTTP 错误语义。"""

from importlib import import_module
import time
from urllib.parse import urlsplit

import httpx

import test_employee_oauth_http
from test_workspace import client, new_member
from veriq_server.settings import Settings

oauth_fixture = test_employee_oauth_http.oauth_fixture


async def test_workspace_discovery_uses_rest_memberships(oauth_deployment, site):
    """从同一测试账号分别调用 REST 和 MCP，核对活动成员、归档和分页语义，并覆盖令牌拒绝。"""
    c, db = site
    desktop_token, _ = await test_employee_oauth_http.authorize(c, oauth_deployment)
    ids = {}
    for key in ("alpha", "beta", "retired"):
        response = await c.post("/api/v1/workspaces", json={"key": key, "name": "Regression"})
        assert response.status_code == 201, response.text
        ids[key] = response.json()["data"]["id"]
    assert (await c.delete("/api/v1/workspaces/" + ids["retired"])).status_code == 200
    member_id = await new_member(c, ids["alpha"])
    oauth_deployment.configuration.subjects["member"] = member_id
    rest = await c.get("/api/v1/workspaces", params={"archived": "false", "size": 1})
    rest_item = rest.json()["data"]["items"][0]

    endpoint = "http://127.0.0.1:18891/mcp"
    oauth = oauth_deployment.configuration.model_dump()
    oauth.update(audience=endpoint, client_id="claude-fixture")
    settings = Settings(
        database_url=db.engine.url.render_as_string(hide_password=False),
        public_url=str(c.base_url),
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        mcp={"resource_url": endpoint, "oauth": oauth, "allowed_client_ids": ["codex-fixture"]},
    )
    app = import_module("veriq_server.mcp_api.http").create_mcp_app(settings, db)
    token = oauth_deployment.issue(aud=endpoint, client_id="codex-fixture")
    headers = {
        "Accept": "application/json, text/event-stream",
        "Authorization": f"Bearer {token}",
    }
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app)) as mcp:

            async def post(method, params=None, **override):
                return await mcp.post(
                    endpoint,
                    json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
                    headers={**headers, **override},
                )

            unauthorized = await post("tools/list", Authorization=f"Bearer {desktop_token}")
            assert unauthorized.status_code == 401
            assert "resource_metadata=" in unauthorized.headers["www-authenticate"]
            origin = urlsplit(endpoint)
            metadata_url = (
                f"{origin.scheme}://{origin.netloc}/.well-known/oauth-protected-resource/mcp"
            )
            assert (await mcp.get(metadata_url)).json()["resource"] == endpoint
            assert (await post("tools/list", Origin="https://other.example")).status_code == 403
            expired = oauth_deployment.issue(
                aud=endpoint, client_id="codex-fixture", exp=int(time.time()) - 1
            )
            assert (await post("tools/list", Authorization=f"Bearer {expired}")).status_code == 401
            wrong_client = oauth_deployment.issue(aud=endpoint)
            assert (
                await post("tools/list", Authorization=f"Bearer {wrong_client}")
            ).status_code == 401
            initial = await post(
                "initialize",
                {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": {"name": "fixture", "version": "1"},
                },
            )
            assert initial.json()["result"]["serverInfo"]["name"] == "VeriQ"
            listed = (await post("tools/list")).json()["result"]["tools"]
            assert sum(tool["name"] == "list_workspaces" for tool in listed) == 1
            args = {"archived": False, "size": 1}
            result = (
                await post(
                    "tools/call",
                    {"name": "list_workspaces", "arguments": args},
                )
            ).json()["result"]
            assert not result.get("isError"), result
            assert result["structuredContent"]["data"] == {
                "items": [
                    {key: rest_item[key] for key in ("id", "key", "name", "role", "archived")}
                ],
                "page": 1,
                "size": 1,
                "total": 2,
            }
            invalid = (
                await post(
                    "tools/call",
                    {"name": "list_workspaces", "arguments": {"size": 101}},
                )
            ).json()["result"]
            assert (
                invalid["isError"]
                and invalid["structuredContent"]["error"]["code"] == "INVALID_ARGUMENTS"
            )
            member_token = oauth_deployment.issue(
                aud=endpoint, client_id="claude-fixture", sub="member"
            )
            member_response = await post(
                "tools/call",
                {"name": "list_workspaces", "arguments": args},
                Authorization=f"Bearer {member_token}",
            )
            member_result = member_response.json()["result"]["structuredContent"]["data"]
            async with client(c, "member@example.com") as member:
                member_rest = (
                    await member.get("/api/v1/workspaces", params={"archived": "false", "size": 1})
                ).json()["data"]
            assert member_result["total"] == member_rest["total"] == 1
            assert member_result["items"][0]["id"] == ids["alpha"]
            assert member_result["items"][0]["role"] == "VIEWER"
            tool_call = {"name": "list_workspaces", "arguments": args}
            outside = await post("tools/call", {**tool_call, "arguments": {**args, "page": 3}})
            assert outside.json()["result"]["structuredContent"]["data"] == {
                "items": [],
                "page": 3,
                "size": 1,
                "total": 2,
            }
            unknown_field = await post(
                "tools/call", {**tool_call, "arguments": {**args, "role": "OWNER"}}
            )
            assert unknown_field.json()["result"]["structuredContent"]["error"]["code"] == (
                "INVALID_ARGUMENTS"
            )
            broken = await mcp.post(
                endpoint, content=b"{", headers={**headers, "Content-Type": "application/json"}
            )
            assert broken.status_code == 400
            assert broken.json()["error"]["code"] == -32700
            oauth_deployment.introspection_available = False
            assert (await post("tools/call", tool_call)).status_code == 503
            oauth_deployment.introspection_available = True
            oauth_deployment.inactive.add(token)
            assert (await post("tools/call", tool_call)).status_code == 401

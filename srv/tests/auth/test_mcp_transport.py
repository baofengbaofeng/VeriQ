"""Have a real authorization service and test database jointly verify MCP workspace discovery, token lifecycle.

HTTP error semantics.
"""

from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias
import asyncio
from contextlib import asynccontextmanager
from importlib import import_module
import time
from urllib.parse import urlsplit

import httpx
from control_fixture import bind_loopback_sockets
from uvicorn import Config, Server

import test_employee_oauth_http
from test_workspace import client, new_member
from srv.config.settings import Settings

oauth_fixture = test_employee_oauth_http.oauth_fixture


@asynccontextmanager
async def _serve_mcp(application, sockets):
    """Serve the same MCP SDK from a real loopback address using the production ASGI lifecycle."""
    server = Server(Config(application, access_log=False, log_config=None))
    task = asyncio.create_task(server.serve(sockets=sockets))
    try:
        async with asyncio.timeout(10):
            while not server.started:
                if task.done():
                    await task
                    raise RuntimeError("MCP test service failed to start")
                await asyncio.sleep(0.01)
        yield
    finally:
        server.should_exit = True
        await task


async def test_workspace_discovery_uses_rest_memberships(
    oauth_deployment, site, tmp_path
):
    """Call REST and MCP separately with the same test account, verifying active membership, archived.

    Pagination semantics, and covering token rejection.
    """
    c, db = site
    desktop_token, desktop_owner = await test_employee_oauth_http.authorize(
        c, oauth_deployment
    )
    ids = {}
    for key in ("alpha", "beta", "retired"):
        response = await c.post(
            "/api/v1/workspaces", json={"key": key, "name": "Regression"}
        )
        assert response.status_code == 201, response.text
        ids[key] = response.json()["data"]["id"]
    assert (await c.delete("/api/v1/workspaces/" + ids["retired"])).status_code == 200
    member_id = await new_member(c, ids["alpha"])
    oauth_deployment.configuration.subjects["member"] = member_id
    rest = await c.get("/api/v1/workspaces", params={"archived": "false", "size": 1})
    rest_item = rest.json()["data"]["items"][0]

    sockets = bind_loopback_sockets(0, "127.0.0.1")
    endpoint = f"http://127.0.0.1:{sockets[0].getsockname()[1]}/mcp"
    oauth = oauth_deployment.configuration.model_dump()
    oauth.update(audience=endpoint, client_id="claude-fixture")
    settings = Settings(
        database_url=db.settings.database_url,
        public_url=str(c.base_url),
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        audit_spool_directory=str(tmp_path / "audit-spool"),
        mcp={
            "resource_url": endpoint,
            "oauth": oauth,
            "allowed_client_ids": ["codex-fixture"],
        },
    )
    app = import_module("srv.mcp_api.http").create_mcp_app(settings, db)
    token = oauth_deployment.issue(aud=endpoint, client_id="codex-fixture")
    headers = {
        "Accept": "application/json, text/event-stream",
        "Authorization": f"Bearer {token}",
    }
    async with _serve_mcp(app, sockets):
        async with httpx.AsyncClient(trust_env=False) as mcp:

            async def post(method, params=None, **override):
                return await mcp.post(
                    endpoint,
                    json={
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": method,
                        "params": params or {},
                    },
                    headers={**headers, **override},
                )

            unauthorized = await post(
                "tools/list", Authorization=f"Bearer {desktop_token}"
            )
            assert unauthorized.status_code == 401
            assert "resource_metadata=" in unauthorized.headers["www-authenticate"]
            unauthorized_id = unauthorized.headers["x-request-id"]
            origin = urlsplit(endpoint)
            metadata_url = f"{origin.scheme}://{origin.netloc}/.well-known/oauth-protected-resource/mcp"
            assert (await mcp.get(metadata_url)).json()["resource"] == endpoint
            assert (
                await post("tools/list", Origin="https://other.example")
            ).status_code == 403
            expired = oauth_deployment.issue(
                aud=endpoint, client_id="codex-fixture", exp=int(time.time()) - 1
            )
            assert (
                await post("tools/list", Authorization=f"Bearer {expired}")
            ).status_code == 401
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
            audit = AuditRow.objects.using(orm_alias(db.settings))
            denied_event = await audit.aget(business_id=unauthorized_id)
            discovery = await audit.aget(action="mcp.200.call.list-tools")
            assert (denied_event.has_actor_id, denied_event.action) == (
                False,
                "mcp.401.call.transport",
            )
            assert discovery.actor_id == desktop_owner["id"]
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
                    {
                        key: rest_item[key]
                        for key in ("id", "key", "name", "role", "archived")
                    }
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
            member_content = member_response.json()["result"]["structuredContent"]
            member_result = member_content["data"]
            async with client(c, "member@example.com") as member:
                member_rest = (
                    await member.get(
                        "/api/v1/workspaces", params={"archived": "false", "size": 1}
                    )
                ).json()["data"]
            assert member_result["total"] == member_rest["total"] == 1
            assert member_result["items"][0]["id"] == ids["alpha"]
            assert member_result["items"][0]["role"] == "VIEWER"
            member_event = await audit.aget(business_id=member_content["requestId"])
            failed_event = await audit.aget(
                business_id=invalid["structuredContent"]["requestId"]
            )
            assert (
                member_event.actor_id,
                member_event.has_workspace_id,
                member_event.action,
            ) == (
                member_id,
                False,
                "mcp.200.call.listworkspaces",
            )
            assert failed_event.action == "mcp.400.call.listworkspaces"
            tool_call = {"name": "list_workspaces", "arguments": args}
            outside = await post(
                "tools/call", {**tool_call, "arguments": {**args, "page": 3}}
            )
            assert outside.json()["result"]["structuredContent"]["data"] == {
                "items": [],
                "page": 3,
                "size": 1,
                "total": 2,
            }
            unknown_field = await post(
                "tools/call", {**tool_call, "arguments": {**args, "role": "OWNER"}}
            )
            assert unknown_field.json()["result"]["structuredContent"]["error"][
                "code"
            ] == ("INVALID_ARGUMENTS")
            broken = await mcp.post(
                endpoint,
                content=b"{",
                headers={**headers, "Content-Type": "application/json"},
            )
            assert broken.status_code == 400
            assert broken.json()["error"]["code"] == -32700
            unsupported = await post(
                "resources/read", {"uri": "file:///private-marker"}
            )
            assert unsupported.status_code == 200
            assert unsupported.json()["error"]["code"] == -32601
            malformed = await audit.aget(business_id=broken.headers["x-request-id"])
            assert (malformed.actor_id, malformed.action) == (
                desktop_owner["id"],
                "mcp.400.call.transport",
            )
            protocol = await audit.aget(business_id=unsupported.headers["x-request-id"])
            assert (protocol.actor_id, protocol.action) == (
                desktop_owner["id"],
                "mcp.400.call.protocol",
            )
            scoped = []
            for workspace_id in (ids["alpha"], ids["beta"]):
                result = await post(
                    "tools/call",
                    {
                        "name": "search_resources",
                        "arguments": {
                            "workspaceId": workspace_id,
                            "q": "private-search-marker",
                        },
                    },
                    Authorization=f"Bearer {member_token}",
                )
                scoped.append(result.json()["result"]["structuredContent"])
            assert scoped[0]["data"]["total"] == 0
            assert scoped[1]["error"]["code"] == "WORKSPACE_FORBIDDEN"
            unknown = await post(
                "tools/call", {"name": "private-tool-marker", "arguments": {}}
            )
            unknown = unknown.json()["result"]["structuredContent"]
            assert unknown["error"]["code"] == "TOOL_NOT_FOUND"
            oauth_deployment.introspection_available = False
            unavailable = await post("tools/call", tool_call)
            assert unavailable.status_code == 503
            oauth_deployment.introspection_available = True
            retried = await post("tools/call", tool_call)
            retried = retried.json()["result"]["structuredContent"]
            assert retried["data"]["total"] == 2
            oauth_deployment.inactive.add(token)
            assert (await post("tools/call", tool_call)).status_code == 401
            checks = (
                (
                    scoped[0]["requestId"],
                    member_id,
                    ids["alpha"],
                    "mcp.200.call.listresources",
                ),
                (scoped[1]["requestId"], member_id, None, "mcp.403.call.listresources"),
                (
                    unknown["requestId"],
                    desktop_owner["id"],
                    None,
                    "mcp.404.call.unknown",
                ),
                (
                    unavailable.headers["x-request-id"],
                    None,
                    None,
                    "mcp.503.call.transport",
                ),
                (
                    retried["requestId"],
                    desktop_owner["id"],
                    None,
                    "mcp.200.call.listworkspaces",
                ),
            )
            for identifier, actor_id, workspace_id, action in checks:
                event = await audit.aget(business_id=identifier)
                assert (event.actor_id if event.has_actor_id else None) == actor_id
                assert (
                    event.workspace_id if event.has_workspace_id else None
                ) == workspace_id
                assert event.action == action and not event.has_target_id
            owner_audit = await c.get(
                f"/api/v1/workspaces/{ids['alpha']}/audit",
                params={"source": "mcp", "q": "listresources"},
            )
            events = owner_audit.json()["data"]
            assert events["total"] == 1
            assert events["items"][0]["id"] == scoped[0]["requestId"]
            assert "private-search-marker" not in owner_audit.text

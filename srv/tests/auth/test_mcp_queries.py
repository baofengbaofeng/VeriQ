"""Use real HTTP calls to compare model tools and platform resource endpoints, verifying filtering, pagination.

Workspace authorization for same-named resources.
"""

from uuid import uuid4

import httpx

import test_employee_oauth_http
from test_workspace import client, new_member, workspace

from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.resources.models import (
    ResourceDependencyRow,
    ResourceDraftRow,
    ResourceVersionRow,
)
from srv.core.clock import now
from srv.mcp_api.http import create_mcp_app
from srv.config.settings import Settings

oauth_fixture = test_employee_oauth_http.oauth_fixture


async def test_asset_queries_share_rest_filters(oauth_deployment, site):
    """Create same-named resources in two workspaces, then compare server-side filter and pagination results.

    Verify asset details are readable only within an authorized workspace.
    """
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
    chosen = await workspace(web, "assets")
    other = await workspace(web, "other")
    docs = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "2.0",
            "shape": "TABLE",
            "fields": {},
            "source": {"kind": "STATIC", "rows": []},
        },
    }
    ids = []
    for ws, key in ((chosen, "alpha"), (chosen, "beta"), (other, "alpha")):
        created = await web.post(
            f"/api/v1/workspaces/{ws}/resources",
            json={"kind": "DATASET", "name": "Orders", "key": key, "content": docs},
        )
        assert created.status_code == 201, created.text
        ids.append(created.json()["data"]["id"])
    first, second = str(uuid4()), str(uuid4())
    alias = orm_alias(db.settings)
    actor = f"USER:{owner['id']}"

    def seed_versions():
        """Preseed two published snapshots and one in-workspace dependency.

        MCP and the web UI read the same facts from the real database.
        """
        ResourceVersionRow.objects.using(alias).bulk_create(
            [
                ResourceVersionRow(
                    business_id=version_id,
                    resource_id=asset_id,
                    workspace_id=chosen,
                    kind="DATASET",
                    version_no=1,
                    draft_revision=1,
                    document_json=docs,
                    sha256="a" * 64,
                    source_hash="b" * 64,
                    engine_version="test",
                    receipt_id=str(uuid4()),
                    published_by=owner["id"],
                    published_at=now(),
                    created_by=actor,
                    updated_by=actor,
                )
                for version_id, asset_id in ((first, ids[0]), (second, ids[1]))
            ]
        )
        ResourceDependencyRow.objects.using(alias).create(
            workspace_id=chosen,
            version_id=second,
            dependency_version_id=first,
            created_by=actor,
            updated_by=actor,
        )

    await run_orm_transaction(alias, seed_versions)
    user_id = await new_member(web, chosen)
    oauth_deployment.configuration.subjects["member"] = user_id
    endpoint = "http://127.0.0.1:18891/mcp"
    oauth = oauth_deployment.configuration.model_dump()
    oauth.update(audience=endpoint, client_id="test-mcp")
    settings = Settings(
        database_url=db.settings.database_url,
        public_url=str(web.base_url),
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        mcp={"resource_url": endpoint, "oauth": oauth},
    )
    mcp_token = oauth_deployment.issue(aud=endpoint, client_id="test-mcp", sub="member")
    app = create_mcp_app(settings, db)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            headers={
                "Authorization": f"Bearer {mcp_token}",
                "Accept": "application/json, text/event-stream",
            },
        ) as mcp,
    ):

        async def call(name, **args):
            response = await mcp.post(
                endpoint,
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {"name": name, "arguments": args},
                },
            )
            assert response.status_code == 200, response.text
            return response.json()["result"]["structuredContent"]

        page = await call(
            "search_resources", workspaceId=chosen, kind="DATASET", q="orders", size=1
        )
        async with client(web, "member@example.com") as member:
            rest = await member.get(
                f"/api/v1/workspaces/{chosen}/resources",
                params={"kind": "DATASET", "q": "orders", "size": 1},
            )
        assert page["data"]["total"] == rest.json()["data"]["total"] == 2
        assert [row["id"] for row in page["data"]["items"]] == [ids[1]]
        assert rest.json()["data"]["items"][0]["id"] == ids[1]
        assert "content" not in page["data"]["items"][0]
        draft = await call("get_resource", workspaceId=chosen, resourceId=ids[0], view="DRAFT")
        assert draft["data"]["content"] == docs
        assert draft["data"]["revision"] == 1
        forbidden = await call("search_resources", workspaceId=other)
        assert forbidden["error"]["code"] == "WORKSPACE_FORBIDDEN"
        outside_resource = await call(
            "get_resource", workspaceId=chosen, resourceId=ids[2], view="DRAFT"
        )
        assert outside_resource["error"]["code"] == "RESOURCE_NOT_FOUND"

        versions = await call("list_resource_versions", workspaceId=chosen, resourceId=ids[0])
        assert [row["versionId"] for row in versions["data"]["items"]] == [first]
        assert "content" not in versions["data"]["items"][0]
        published = await call(
            "get_resource",
            workspaceId=chosen,
            resourceId=ids[0],
            view="VERSION",
            versionId=first,
        )
        assert published["data"]["content"] == docs
        assert published["data"]["versionId"] == first
        assert published["data"]["resourceId"] == ids[0]
        assert "id" not in published["data"]
        wrong_parent = await call(
            "get_resource",
            workspaceId=chosen,
            resourceId=ids[1],
            view="VERSION",
            versionId=first,
        )
        assert wrong_parent["error"]["code"] == "VERSION_NOT_FOUND"
        dependents = await call("list_resource_dependents", workspaceId=chosen, resourceId=ids[0])
        assert [row["id"] for row in dependents["data"]["items"]] == [ids[1]]
        document = {
            "kind": "DATASET",
            "document": {
                "schemaVersion": "1.0",
                "columns": {"value": "string"},
                "rows": [{"key": "one", "values": {"value": "a" * 66000}}],
            },
        }
        await (
            ResourceDraftRow.objects.using(alias)
            .filter(workspace_id=chosen, resource_id=ids[0])
            .aupdate(document_json=document)
        )
        large = await call("get_resource", workspaceId=chosen, resourceId=ids[0], view="DRAFT")
        assert large["data"]["contentStatus"] == "OMITTED_SIZE"
        assert "content" not in large["data"]
        assert "/resources/datasets/" + ids[0] in large["data"]["resourceUrl"]

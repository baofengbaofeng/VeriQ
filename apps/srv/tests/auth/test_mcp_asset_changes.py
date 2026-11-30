"""真实 MCP、MySQL 和 Web 会话覆盖资产审批与修订边界。"""

from uuid import uuid4

import pytest

from test_employee_oauth_http import authorize, oauth_deployment  # noqa: F401
from test_mcp_execution_queries import mcp_queries
from test_workspace import workspace

from veriq_server.mcp_api.configuration import approval_bindings, configured_tools


@pytest.fixture
def enable_mcp_review(monkeypatch, oauth_deployment):  # noqa: F811
    from veriq_server import app
    from veriq_server.settings import McpSettings

    endpoint = "http://127.0.0.1:18891/mcp"
    oauth = oauth_deployment.configuration.model_dump()
    oauth.update(audience=endpoint, client_id="test-mcp")
    profile = McpSettings(resource_url=endpoint, oauth=oauth)
    monkeypatch.setattr(
        app,
        "configured_approval_bindings",
        lambda settings: approval_bindings(
            configured_tools(settings.model_copy(update={"mcp": profile}))
        ),
    )


async def approve(web, workspace_id, operation_id):
    path = f"/api/v1/workspaces/{workspace_id}/mcp-operations/{operation_id}"
    review = await web.get(path)
    assert review.status_code == 200, review.text
    result = await web.post(
        path + "/decision",
        json={"decision": "APPROVE", "payloadHash": review.json()["data"]["payloadHash"]},
    )
    assert result.status_code == 200, result.text
    assert result.json()["data"]["status"] == "APPROVED"


@pytest.mark.usefixtures("enable_mcp_review")
async def test_reviewed_asset_changes_recheck_revision_and_metadata(oauth_deployment, site):  # noqa: F811
    web, db = site
    _, owner = await authorize(web, oauth_deployment)
    ws = await workspace(web, "mcp-assets")
    base = f"/api/v1/workspaces/{ws}/resources"
    doc = {
        "kind": "ELEMENT_CATALOG",
        "document": {
            "schemaVersion": "1.0",
            "elements": [{"key": "open", "locator": {"by": "veriqId", "value": "open"}}],
        },
    }
    async with mcp_queries(web, db, oauth_deployment, owner["id"]) as call:

        async def prepare(change, request_id=None):
            return await call(
                "prepare_resource_change",
                workspaceId=ws,
                clientRequestId=request_id or str(uuid4()),
                change=change,
            )

        async def commit(preview):
            return await call(
                "commit_operation", workspaceId=ws, operationId=preview["operationId"]
            )

        request_id = str(uuid4())
        create = dict(action="CREATE", kind=doc["kind"], key="orders", name="Orders", content=doc)
        response = await prepare(create, request_id)
        assert response.get("data"), response
        preview = response["data"]
        assert (await web.get(base)).json()["data"]["total"] == 0
        assert (await prepare(create, request_id))["data"] == preview
        await approve(web, ws, preview["operationId"])
        committed = (await commit(preview))["data"]
        assert (await commit(preview))["data"] == committed
        resource_id = committed["receipt"]["resourceId"]
        assert committed["receipt"]["revision"] == 1
        draft = (await web.get(f"{base}/{resource_id}/draft")).json()["data"]
        assert committed["receipt"]["documentHash"] == draft["documentHash"]

        change = {
            **doc,
            "document": {
                **doc["document"],
                "elements": [{"key": "save", "locator": {"by": "veriqId", "value": "save"}}],
            },
        }
        update = dict(action="UPDATE_DRAFT", resourceId=resource_id, revision=1, content=change)
        pending = (await prepare(update))["data"]
        await approve(web, ws, pending["operationId"])
        saved = await web.put(f"{base}/{resource_id}/draft", json={"revision": 1, "content": doc})
        assert saved.status_code == 200, saved.text
        assert (await commit(pending))["error"]["code"] == "STALE_REVISION"

        metadata = dict(
            action="UPDATE_METADATA",
            resourceId=resource_id,
            expectedStatus="DRAFT",
            expectedName="Orders",
            name="Reviewed",
        )
        pending = (await prepare(metadata))["data"]
        await approve(web, ws, pending["operationId"])
        assert (
            await web.patch(f"{base}/{resource_id}", json={"name": "Different"})
        ).status_code == 200
        assert (await commit(pending))["error"]["code"] == "RESOURCE_CHANGED"

        locked = await prepare(
            {
                **create,
                "kind": "FIXTURE",
                "content": {
                    "kind": "FIXTURE",
                    "document": {},
                },
            }
        )
        assert locked["error"]["code"] == "RESOURCE_EDITOR_REQUIRED"
        assert "workspaceId=" in locked["error"]["message"]

        def dataset(value):
            return {
                "kind": "DATASET",
                "document": {
                    "schemaVersion": "2.0",
                    "shape": "TABLE",
                    "fields": {"data": {"type": "object", "required": True, "nullable": False}},
                    "source": {
                        "kind": "STATIC",
                        "rows": [{"key": "row", "values": {"data": {"flag": value}}}],
                    },
                },
            }

        data = await web.post(
            base,
            json={
                "kind": "DATASET",
                "name": "Draft data",
                "key": "draft-data",
                "content": dataset(True),
            },
        )
        assert data.status_code == 201, data.text
        updated = await prepare(
            {
                "action": "UPDATE_DRAFT",
                "revision": 1,
                "resourceId": data.json()["data"]["id"],
                "content": dataset(1),
            }
        )
        assert [d["path"] for d in updated["data"]["diff"]] == ["/document/source"]
        await approve(web, ws, updated["data"]["operationId"])
        applied = (await commit(updated["data"]))["data"]["receipt"]
        saved = (await web.get(f"{base}/{applied['resourceId']}/draft")).json()["data"]
        value = saved["content"]["document"]["source"]["rows"][0]["values"]["data"]["flag"]
        assert type(value) is int and value == 1
        assert applied["revision"] == 2 and applied["documentHash"] == saved["documentHash"]

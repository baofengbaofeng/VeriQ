"""通过真实 MCP 调用准备资产变更并经 Web 审批，再从专用数据库验证修订检查、回执和数据类型。"""

from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias
from asyncio import gather
from uuid import uuid4

import pytest

import test_employee_oauth_http
from test_mcp_execution_queries import mcp_queries
from test_workspace import workspace

from srv.config import routes as app
from srv.mcp_api.configuration import approval_bindings, configured_tools
from srv.config.settings import McpSettings

oauth_fixture = test_employee_oauth_http.oauth_fixture


@pytest.fixture(name="enable_mcp_review")
def mcp_review_fixture(monkeypatch, oauth_deployment):
    """在站点创建前将合成 OAuth 配置绑定至审批目录，使浏览器与模型客户端引用同一组业务操作。"""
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
    """从浏览器会话读取待审批操作和冻结摘要，再凭相同摘要提交批准并核对服务器返回的操作状态。"""
    path = f"/api/v1/workspaces/{workspace_id}/mcp-operations/{operation_id}"
    review = await web.get(path)
    assert review.status_code == 200, review.text
    result = await web.post(
        path + "/decision",
        json={
            "decision": "APPROVE",
            "payloadHash": review.json()["data"]["payloadHash"],
        },
    )
    assert result.status_code == 200, result.text
    assert result.json()["data"]["status"] == "APPROVED"


@pytest.mark.usefixtures("enable_mcp_review")
async def test_asset_approval_rechecks_revision(oauth_deployment, site):
    """验证创建回执可重放，审批后的草稿修订或元数据变化会使提交失败，并核对整数草稿未变为布尔值。"""
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
    ws = await workspace(web, "mcp-assets")
    base = f"/api/v1/workspaces/{ws}/resources"
    doc = {
        "kind": "ELEMENT_CATALOG",
        "document": {
            "schemaVersion": "1.0",
            "elements": [
                {"key": "open", "locator": {"by": "veriqId", "value": "open"}}
            ],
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
        create = {
            "action": "CREATE",
            "kind": doc["kind"],
            "key": "orders",
            "name": "Orders",
            "content": doc,
        }
        response = await prepare(create, request_id)
        assert response.get("data"), response
        preview = response["data"]
        assert (await web.get(base)).json()["data"]["total"] == 0
        assert (await prepare(create, request_id))["data"] == preview
        await approve(web, ws, preview["operationId"])
        first, duplicate = await gather(commit(preview), commit(preview))
        assert first.get("data") and duplicate.get("data"), (first, duplicate)
        committed = first["data"]
        assert duplicate["data"] == (await commit(preview))["data"] == committed
        resource_id = committed["receipt"]["resourceId"]
        applied = AuditRow.objects.using(orm_alias(db.settings)).filter(
            action="mcp.operation_applied",
            target_id=preview["operationId"],
            actor_id=owner["id"],
            workspace_id=ws,
        )
        assert await applied.acount() == 1
        assert committed["receipt"]["revision"] == 1
        draft = (await web.get(f"{base}/{resource_id}/draft")).json()["data"]
        assert committed["receipt"]["documentHash"] == draft["documentHash"]

        change = {
            **doc,
            "document": {
                **doc["document"],
                "elements": [
                    {"key": "save", "locator": {"by": "veriqId", "value": "save"}}
                ],
            },
        }
        update = {
            "action": "UPDATE_DRAFT",
            "resourceId": resource_id,
            "revision": 1,
            "content": change,
        }
        pending = (await prepare(update))["data"]
        await approve(web, ws, pending["operationId"])
        saved = await web.put(
            f"{base}/{resource_id}/draft", json={"revision": 1, "content": doc}
        )
        assert saved.status_code == 200, saved.text
        assert (await commit(pending))["error"]["code"] == "STALE_REVISION"

        metadata = {
            "action": "UPDATE_METADATA",
            "resourceId": resource_id,
            "expectedStatus": "DRAFT",
            "expectedName": "Orders",
            "name": "Reviewed",
        }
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
                    "fields": {
                        "data": {"type": "object", "required": True, "nullable": False}
                    },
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
        value = saved["content"]["document"]["source"]["rows"][0]["values"]["data"][
            "flag"
        ]
        assert isinstance(value, int) and not isinstance(value, bool) and value == 1
        assert (
            applied["revision"] == 2
            and applied["documentHash"] == saved["documentHash"]
        )

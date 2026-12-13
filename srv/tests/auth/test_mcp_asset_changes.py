"""Prepare asset changes through real MCP calls and approve them in the web UI, then verify revision checks, receipts.

Data types from the dedicated database.
"""

from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias
from asyncio import gather
import base64
import json
from uuid import uuid4

import pytest

import test_employee_oauth_http
from test_mcp_execution_queries import mcp_queries
from test_workspace import workspace

from srv.config import routes as app
from srv.mcp_api.configuration import approval_bindings, configured_tools
from srv.mcp_api.models import McpReviewRow
from srv.config.settings import McpSettings
from srv.tests.resources.test_publish import published

oauth_fixture = test_employee_oauth_http.oauth_fixture


@pytest.fixture(name="enable_mcp_review")
def mcp_review_fixture(monkeypatch, oauth_deployment):
    """Bind the synthetic OAuth configuration to the approval catalog before site creation so the browser.

    Model client reference the same set of business operations.
    """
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
    """Read the pending operation and frozen digest from the browser session, then submit approval with the same digest.

    Verify the operation status returned by the server.
    """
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
async def test_mcp_dataset_number_fidelity(oauth_deployment, site):
    """Submit exact wire literals through the SDK and verify no rounded change enters review."""
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
    ws = await workspace(web, "dataset-precision")
    content = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "2.0",
            "shape": "TABLE",
            "fields": {"data": {"type": "object", "required": True, "nullable": False}},
            "source": {
                "kind": "STATIC",
                "rows": [{"key": "row", "values": {"data": {"amount": 0.1}}}],
            },
        },
    }
    dataset = {"kind": "DATASET", "key": "source", "name": "Source", "content": content}
    base = f"/api/v1/workspaces/{ws}/resources"
    saved = await web.post(base, json=dataset)
    assert saved.status_code == 201, saved.text
    rid = saved.json()["data"]["id"]
    reviews = McpReviewRow.objects.using(orm_alias(db.settings)).filter(workspace_id=ws)
    async with mcp_queries(web, db, oauth_deployment, owner["id"]) as call:
        for change in (
            {**dataset, "key": "new", "action": "CREATE"},
            {"action": "UPDATE_DRAFT", "resourceId": rid, "revision": 1, "content": content},
        ):
            for literal in ("1e-5000", "0.10000000000000001", "0.99999999999999999"):
                rejected = await call(
                    "prepare_resource_change",
                    workspaceId=ws,
                    clientRequestId=str(uuid4()),
                    change=change,
                    encode_message=lambda message, value=literal: json.dumps(message).replace(
                        '"amount": 0.1', '"amount": ' + value
                    ),
                )
                assert rejected["error"]["code"] == "INVALID_ARGUMENTS", rejected
        assert not await reviews.aexists()
        assert (await web.get(f"{base}/{rid}/draft")).json()["data"]["revision"] == 1

        def with_metadata(message):
            # Transport metadata is independent of the dataset's numeric contract.
            message["params"]["_meta"] = {"weight": "replace"}
            return json.dumps(message).replace('"replace"', "0.1234567890123456789")

        accepted = await call(
            "prepare_resource_change",
            encode_message=with_metadata,
            workspaceId=ws,
            clientRequestId=str(uuid4()),
            change={**dataset, "key": "new", "action": "CREATE"},
        )
        assert accepted.get("data"), accepted
        assert await reviews.acount() == 1


@pytest.mark.usefixtures("enable_mcp_review")
async def test_requirement_case_link_uses_web_approval(oauth_deployment, site):
    """Link a real published case only after the employee approves the exact source location."""
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
    ws = await workspace(web, "mcp-requirements")
    path = f"/api/v1/workspaces/{ws}/requirement-documents"
    imported = await web.post(
        path,
        json={
            "requestId": str(uuid4()),
            "key": "refund-policy",
            "file": {
                "name": "policy.md",
                "mediaType": "text/markdown",
                "dataBase64": base64.b64encode(b"# Refund eligibility\nSeven days").decode(),
            },
        },
    )
    assert imported.is_success, imported.text
    from srv.resources.services.requirement_parsing_worker import advance_requirement_parsing

    document = imported.json()["data"]["documentId"]
    assert await advance_requirement_parsing(db.settings)
    catalog = await published(
        web,
        db,
        ws,
        "elements",
        "ELEMENT_CATALOG",
        {
            "schemaVersion": "1.0",
            "elements": [{"key": "refund", "locator": {"by": "veriqId", "value": "refund"}}],
        },
    )
    case = await published(
        web,
        db,
        ws,
        "case",
        "CASE",
        {
            "schemaVersion": "1.0",
            "caseKey": "case",
            "title": "Refund eligibility",
            "kind": "READ",
            "roleKey": "reader",
            "catalogVersionId": catalog,
            "steps": [{"id": "open", "action": "goto", "path": "/"}],
        },
    )
    async with mcp_queries(web, db, oauth_deployment, owner["id"]) as call:
        source = await call("get_requirement_document", workspaceId=ws, documentId=document)
        assert source["data"]["source"]["lines"][1] == {"line": 2, "text": "Seven days"}
        prepared = await call(
            "prepare_requirement_case_link",
            workspaceId=ws,
            clientRequestId=str(uuid4()),
            documentId=document,
            caseVersionId=case,
            location={"line": 2},
        )
        assert prepared.get("data"), prepared
        operation = prepared["data"]["operationId"]
        assert (await web.get(f"{path}/{document}/case-links")).json()["data"]["total"] == 0
        await approve(web, ws, operation)
        applied = await call("commit_operation", workspaceId=ws, operationId=operation)
        assert applied.get("data"), applied
        receipt = applied["data"]["receipt"]
        assert receipt["status"] == "LINKED" and receipt["caseVersionId"] == case
        links = await call("list_requirement_case_links", workspaceId=ws, documentId=document)
        assert links["data"]["items"] == [receipt]


@pytest.mark.usefixtures("enable_mcp_review")
async def test_manual_assignment_uses_web_approval(oauth_deployment, site):
    """An approved assignment is visible to the same employee through both public entry points."""
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
    ws = await workspace(web, "mcp-manual-quality")
    path = f"/api/v1/workspaces/{ws}/manual-tests"
    async with mcp_queries(web, db, oauth_deployment, owner["id"]) as call:
        prepared = await call(
            "prepare_manual_assignment",
            workspaceId=ws,
            clientRequestId=str(uuid4()),
            change={
                "title": "Verify refund eligibility",
                "steps": [
                    {"instruction": "Open the order", "expected": "Refund action is visible"}
                ],
            },
        )
        assert prepared.get("data"), prepared
        operation = prepared["data"]["operationId"]
        assert (await web.get(path)).json()["data"]["total"] == 0
        await approve(web, ws, operation)
        applied = await call("commit_operation", workspaceId=ws, operationId=operation)
        assert applied.get("data"), applied
        receipt = applied["data"]["receipt"]
        execution = await call("get_manual_test", workspaceId=ws, executionId=receipt["id"])
        detail = await web.get(f"{path}/{receipt['id']}")
        assert detail.is_success, detail.text
        assert execution["data"] == detail.json()["data"]
        assert detail.json()["data"]["state"] == "PENDING"


@pytest.mark.usefixtures("enable_mcp_review")
async def test_asset_approval_rechecks_revision(oauth_deployment, site):
    """Verify that the create receipt can be replayed.

    That draft revision or metadata changes after approval make commit fail, and that an integer draft does not become a
    boolean.
    """
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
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
                "elements": [{"key": "save", "locator": {"by": "veriqId", "value": "save"}}],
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
        saved = await web.put(f"{base}/{resource_id}/draft", json={"revision": 1, "content": doc})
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
        assert isinstance(value, int) and not isinstance(value, bool) and value == 1
        assert applied["revision"] == 2 and applied["documentHash"] == saved["documentHash"]

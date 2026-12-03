"""Extend the model tool manifest with a temporary directory, approve through the web UI.

Verify two MCP instances read the same persisted receipt.
"""

import asyncio
import json
from uuid import uuid4

import pytest

from test_auth import login
import test_employee_oauth_http
from test_lease_mysql import auth, claim_body
from test_mcp_asset_changes import approve
from test_mcp_execution_queries import mcp_queries
from test_trigger import plan_assets
from test_workspace import workspace

from srv.config import routes as app
from srv.persistence.db import Database
from srv.mcp_api.catalog import manifest_entries
from srv.mcp_api.configuration import configured_approval_bindings
from srv.config.settings import McpSettings, Settings

oauth_fixture = test_employee_oauth_http.oauth_fixture


@pytest.fixture(name="manifest_candidate")
def _manifest_candidate(tmp_path, monkeypatch, oauth_deployment):
    """Extend the temporary tool manifest and make the HTTP site read the corresponding approval bindings.

    The original catalog remains available to verify tools are not exposed by default.
    """
    manifest = list(manifest_entries())
    manifest.extend(
        (
            {
                "name": "version_candidates",
                "description": "Find version choices",
                "operationId": "listResourceVersionOptions",
                "mode": "query",
                "inputs": ["workspaceId", "kind", "size"],
                "outputFields": ["items", "page", "size", "total"],
                "itemFields": ["id", "kind", "resourceName"],
            },
            {
                "name": "review_plan_rename",
                "description": "Review an execution plan update",
                "operationId": "updateExecutionPlan",
                "mode": "approval",
                "inputs": [
                    "workspaceId",
                    "action",
                    "planId",
                    "revision",
                    "plan",
                    "clientRequestId",
                ],
                "outputFields": [
                    "operationId",
                    "action",
                    "status",
                    "expiresAt",
                    "summary",
                    "diff",
                    "referenceIds",
                    "approvalUrl",
                ],
            },
        )
    )
    (tmp_path / "tools.json").write_text(json.dumps(manifest))
    endpoint = "http://127.0.0.1:18891/mcp"
    oauth = oauth_deployment.configuration.model_dump()
    oauth.update(audience=endpoint, client_id="test-mcp")
    profile = McpSettings(resource_url=endpoint, oauth=oauth, tool_manifest_dir=str(tmp_path))
    monkeypatch.setattr(
        app,
        "configured_approval_bindings",
        lambda settings: configured_approval_bindings(settings.model_copy(update={"mcp": profile})),
    )
    return str(tmp_path)


async def _assert_binding_unavailable(call, args):
    for action in ("get_operation", "commit_operation"):
        unavailable = await call(action, **args)
        assert unavailable.get("error", {}).get("code") == "OPERATION_BINDING_UNAVAILABLE"
        assert unavailable["error"]["retryable"] is True


@pytest.mark.usefixtures("manifest_candidate")
async def test_manifest_only_extension_and_two_instance_receipts(
    oauth_deployment,
    site,
    manifest_candidate,
):
    """Confirm extended tools are discoverable only in the specified directory, and verify approval commit, receipts.

    Plan revisions across two shared-database instances.
    """
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
    ws = await workspace(web, "catalog-extension")
    runtime, env, suite = await plan_assets(web, db, ws)
    base = f"/api/v1/workspaces/{ws}"
    plan = {
        "name": "Initial",
        "suiteVersionId": suite,
        "environmentVersionId": env,
        "roleKeys": ["reader"],
        "browsers": ["chromium"],
        "runtimeIds": [runtime["runnerId"]],
        "overlapPolicy": "QUEUE",
        "maxCaseRetries": 0,
        "variables": {},
    }
    created = await web.post(base + "/execution-plans", json=plan)
    assert created.status_code == 201, created.text
    plan_id = created.json()["data"]["id"]
    async with mcp_queries(web, db, oauth_deployment, owner["id"]) as absent:
        names = {tool["name"] for tool in await absent()}
        assert {"version_candidates", "review_plan_rename"}.isdisjoint(names)

    endpoint = "http://127.0.0.1:18891/mcp"
    token = oauth_deployment.issue(aud=endpoint, client_id="test-mcp", sub="member")
    config = Settings(
        database_url=db.settings.database_url,
        public_url=str(web.base_url),
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
    )
    other = Database(config)
    options = {"manifest_dir": manifest_candidate, "token": token}
    try:
        async with (
            mcp_queries(web, db, oauth_deployment, owner["id"], **options) as first,
            mcp_queries(web, other, oauth_deployment, owner["id"], **options) as second,
            mcp_queries(web, other, oauth_deployment, owner["id"], token=token) as old,
        ):
            assert {"version_candidates", "review_plan_rename"} <= {
                tool["name"] for tool in await first()
            }
            choices = (await first("version_candidates", workspaceId=ws, kind="SUITE"))["data"]
            assert choices["items"] == [{"id": suite, "kind": "SUITE", "resourceName": "suite"}]

            change = await first(
                "review_plan_rename",
                workspaceId=ws,
                action="UPDATE_PLAN",
                planId=plan_id,
                revision=1,
                plan={**plan, "name": "Reviewed via manifest"},
                clientRequestId=str(uuid4()),
            )
            reviewed = change["data"]
            args = {"workspaceId": ws, "operationId": reviewed["operationId"]}
            assert (await second("commit_operation", **args))["error"][
                "code"
            ] == "APPROVAL_REQUIRED"
            await approve(web, ws, reviewed["operationId"])
            await _assert_binding_unavailable(old, args)
            results = await asyncio.gather(
                first("commit_operation", **args), second("commit_operation", **args)
            )
            assert results[0]["data"] == results[1]["data"]
            assert results[0]["data"]["receipt"] == {
                "planId": plan_id,
                "revision": 2,
                "archived": False,
            }
            saved = await web.get(base + "/execution-plans/" + plan_id)
            assert saved.json()["data"]["name"] == "Reviewed via manifest"

            trigger = await first(
                "prepare_execution",
                workspaceId=ws,
                action="TRIGGER_PLAN",
                planId=plan_id,
                revision=2,
                clientRequestId=str(uuid4()),
            )
            await approve(web, ws, trigger["data"]["operationId"])
            run = await second(
                "commit_operation", workspaceId=ws, operationId=trigger["data"]["operationId"]
            )
            run_id = run["data"]["receipt"]["runId"]
            revoked = await web.post("/api/v1/account/sessions/revoke", json={})
            assert revoked.status_code == 200, revoked.text
            denied = await asyncio.gather(
                first("commit_operation", expected_status=401, **args),
                second("commit_operation", expected_status=401, **args),
            )
            assert denied[0]["error"] == denied[1]["error"] == "OAUTH_REAUTHENTICATION_REQUIRED"
        assert configured_approval_bindings(config) == {}
        await login(web)
        status = await web.get(base + f"/runs/{run_id}")
        assert status.json()["data"]["state"] == "QUEUED"
        claim = await web.post(
            "/api/v1/runtime/jobs/claim",
            headers=auth(runtime),
            json=claim_body(runtime),
        )
        assert claim.status_code == 200, claim.text
        assert claim.json()["data"]["jobKind"] == "TEST"
    finally:
        await other.close()

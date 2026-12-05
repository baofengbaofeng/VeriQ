"""Use the real approval flow and execution admission to change plans, start runs, and cancel.

Verify business results in REST.
"""

from uuid import uuid4

import pytest

import test_employee_oauth_http
import test_mcp_asset_changes
from test_mcp_execution_queries import mcp_queries
from test_trigger import plan_assets
from test_workspace import workspace

from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias

oauth_fixture = test_employee_oauth_http.oauth_fixture
mcp_review_fixture = test_mcp_asset_changes.mcp_review_fixture


@pytest.mark.usefixtures("enable_mcp_review")
async def test_reviewed_plan_and_run_actions(oauth_deployment, site):
    """After browser approval, commit execution operations, verifying old-revision conflict, variable visibility.

    Duplicate receipts, and plan trigger and cancellation results.
    """
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
    ws = await workspace(web, "mcp-execute")
    runtime, environment, suite = await plan_assets(web, db, ws)
    plan = {
        "name": "Review plan",
        "suiteVersionId": suite,
        "environmentVersionId": environment,
        "roleKeys": ["reader"],
        "browsers": ["chromium"],
        "runtimeIds": [runtime["runnerId"]],
        "overlapPolicy": "SKIP",
        "maxCaseRetries": 0,
    }
    base = f"/api/v1/workspaces/{ws}"
    async with mcp_queries(web, db, oauth_deployment, owner["id"]) as call:

        async def prepare(action, **args):
            return await call(
                "prepare_execution",
                workspaceId=ws,
                action=action,
                clientRequestId=str(uuid4()),
                **args,
            )

        async def approved(action, **args):
            response = await prepare(action, **args)
            assert response.get("data"), response
            operation_id = response["data"]["operationId"]
            await test_mcp_asset_changes.approve(web, ws, operation_id)
            return {"workspaceId": ws, "operationId": operation_id}

        create = await approved("CREATE_PLAN", plan=plan)
        assert (await web.get(base + "/execution-plans")).json()["data"]["total"] == 0
        result = (await call("commit_operation", **create))["data"]
        plan_id = result["receipt"]["planId"]
        assert result["receipt"]["revision"] == 1
        assert (await call("commit_operation", **create))["data"] == result

        rest_plan = base + "/execution-plans/" + plan_id
        saved = await web.put(
            rest_plan,
            json={
                **plan,
                "revision": 1,
                "variables": {"privateExisting": "existing-private-value"},
            },
        )
        assert saved.status_code == 200, saved.text
        target = {"planId": plan_id, "revision": 2}
        explicit = await prepare("UPDATE_PLAN", **target, plan={**plan, "variables": {}})
        assert explicit["data"]["diff"] == [
            {"path": "/unlistedVariableCount", "changeType": "SET", "before": 1, "after": 0}
        ]
        assert "privateExisting" not in str(explicit)
        old = await approved("TRIGGER_PLAN", **target)
        forbidden = await prepare(
            "UPDATE_PLAN", **target, plan={**plan, "variables": {"hidden": "value"}}
        )
        assert forbidden["error"]["code"] == "VARIABLE_NOT_ALLOWED"
        updated = await approved("UPDATE_PLAN", **target, plan={**plan, "name": "Second revision"})
        assert (await call("commit_operation", **updated))["data"]["receipt"]["revision"] == 3
        assert (await call("commit_operation", **old))["error"]["code"] == "PLAN_REVISION_CONFLICT"
        assert (await web.get(rest_plan)).json()["data"]["variables"] == {
            "privateExisting": "existing-private-value"
        }
        assert (await web.get(base + "/runs")).json()["data"]["total"] == 0

        target["revision"] = 3
        preview = await call("preview_execution_plan_matrix", workspaceId=ws, **target, size=1)
        assert "error" not in preview, preview
        rest = await web.get(rest_plan + "/matrix-preview", params={"revision": 3, "size": 1})
        assert rest.status_code == 200, rest.text
        assert preview["data"] == rest.json()["data"]
        assert preview["data"]["total"] == 1
        assert "privateExisting" not in str(preview)
        stale_preview = await call(
            "preview_execution_plan_matrix", workspaceId=ws, **{**target, "revision": 2}
        )
        assert stale_preview["error"]["code"] == "PLAN_REVISION_CONFLICT"
        assert (await web.get(base + "/runs")).json()["data"]["total"] == 0
        trigger = await approved("TRIGGER_PLAN", **target, buildSha="synthetic-build")
        first = (await call("commit_operation", **trigger))["data"]
        assert first["receipt"]["decision"] == "ENQUEUED"
        assert (await call("commit_operation", **trigger))["data"] == first
        entry = await AuditRow.objects.using(orm_alias(db.settings)).aget(
            business_id=trigger["operationId"]
        )
        assert entry.target_id == first["receipt"]["runId"]
        assert entry.workspace_id == ws
        skipped = await approved("TRIGGER_PLAN", **target)
        assert (await call("commit_operation", **skipped))["data"]["receipt"][
            "decision"
        ] == "SKIPPED"

        cancel = await approved(
            "CANCEL_RUN", runId=first["receipt"]["runId"], reason="Test complete"
        )
        cancelled = (await call("commit_operation", **cancel))["data"]["receipt"]
        assert cancelled["state"] in ("CANCEL_REQUESTED", "FINISHED")
        assert cancelled["reason"] == "Test complete"

        selection = {
            k: plan[k]
            for k in (
                "environmentVersionId",
                "suiteVersionId",
                "roleKeys",
                "runtimeIds",
                "browsers",
            )
        }
        debug = {k: v for k, v in selection.items() if k != "suiteVersionId"}
        disabled = await prepare(
            "RUN_ONCE", selection={**debug, "draftValidationJobId": str(uuid4())}
        )
        assert disabled["error"]["code"] == "DRAFT_DEBUG_DISABLED"
        once = await approved("RUN_ONCE", selection=selection)
        assert (await call("commit_operation", **once))["data"]["receipt"]["runId"]
        archive = await approved("ARCHIVE_PLAN", **target)
        assert (await call("commit_operation", **archive))["data"]["receipt"]["archived"] is True

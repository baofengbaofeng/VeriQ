"""Have a real Worker compile a draft submitted through MCP, and verify preview, approval publication.

Expired receipts from both the model and browser.
"""

import asyncio
import json
import os
import shutil
from pathlib import Path
from uuid import uuid4

import pytest

import test_employee_oauth_http
import test_mcp_asset_changes
from test_mcp_execution_queries import mcp_queries
from test_workspace import workspace

oauth_fixture = test_employee_oauth_http.oauth_fixture
mcp_review_fixture = test_mcp_asset_changes.mcp_review_fixture
CATALOG = {
    "kind": "ELEMENT_CATALOG",
    "document": {
        "schemaVersion": "1.0",
        "elements": [{"key": "save", "locator": {"by": "veriqId", "value": "save"}}],
    },
}


async def compiler_settings():
    """Prepare a real candidate engine and write the generated approval inventory into the current test instance's.

    Dedicated configuration so the MCP lifecycle can start a local Worker.
    """
    build = await asyncio.create_subprocess_exec(
        "node", "tests/e2e/browser/support/prepare-editor-agent.mjs"
    )
    assert await build.wait() == 0
    release = Path(".superpowers/cache/t11/release").resolve()
    test_env = json.loads(Path(os.environ["VERIQ_TEST_ENV_PATH"]).read_text(encoding="utf-8"))
    Path(test_env["approved_engine_inventory_path"]).write_bytes(
        (release / "inventory.json").read_bytes()
    )
    node, npm = shutil.which("node"), shutil.which("npm")
    assert node and npm
    return {
        "approved_engine_inventory_path": test_env["approved_engine_inventory_path"],
        "server_compiler_release_dir": str(release),
        "server_compiler_node_path": str(Path(node).resolve()),
        "server_compiler_npm_cli_path": str(Path(npm).resolve()),
        "server_compiler_tsx_path": str(
            Path("packages/contracts/node_modules/tsx/dist/loader.mjs").resolve()
        ),
        "server_compiler_workers": 2,
    }


@pytest.mark.usefixtures("enable_mcp_review")
async def test_validation_and_publish_reuse_worker_receipt(oauth_deployment, site):
    """Compare validation receipts returned by the Worker and the web UI.

    Verifying that MCP can publish only resources matching the draft revision and a valid validation job.
    """
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
    ws = await workspace(web, "compile-mcp")
    base = f"/api/v1/workspaces/{ws}/resources"
    created = await web.post(
        base,
        json={"kind": "ELEMENT_CATALOG", "key": "compile", "name": "Compile", "content": CATALOG},
    )
    assert created.status_code == 201, created.text
    rid = created.json()["data"]["id"]
    resource = {"workspaceId": ws, "resourceId": rid, "revision": 1}
    config = await compiler_settings()
    async with mcp_queries(
        web, db, oauth_deployment, owner["id"], compiler_settings=config
    ) as call:

        async def wait_for_validation(job_id):
            """Poll the specified job's terminal state and receipt only through formal MCP tools.

            This lets the test verify the service lifecycle's own claim and compilation flow.
            """
            state = "UNOBSERVED"
            try:
                async with asyncio.timeout(30):
                    while True:
                        result = await call("get_validation", workspaceId=ws, jobId=job_id)
                        assert result.get("data"), result
                        state = result["data"]["state"]
                        if state == "FINISHED":
                            return result["data"]
                        await asyncio.sleep(0.05)
            except TimeoutError as error:
                raise AssertionError(f"Validation job {job_id} remained {state}") from error

        result = await call("validate_resource", **resource)
        assert result.get("data"), result
        pending = result["data"]
        rest = await web.get(f"{base}/{rid}/validation-preview")
        assert pending["sourceHash"] == rest.json()["data"]["sourceHash"]
        assert pending["state"] == "QUEUED"

        async def prepare_publish(**overrides):
            return await call(
                "prepare_publish_resource",
                **{**resource, "validationJobId": pending["jobId"], **overrides},
                clientRequestId=str(uuid4()),
            )

        progress = await wait_for_validation(pending["jobId"])
        assert progress["outcome"] == "PASSED"
        assert progress["receipt"]["resourceId"] == rid
        assert progress["receipt"]["revision"] == 1
        publish = (await prepare_publish())["data"]
        await test_mcp_asset_changes.approve(web, ws, publish["operationId"])
        args = {"workspaceId": ws, "operationId": publish["operationId"]}
        version = (await call("commit_operation", **args))["data"]
        assert (await call("commit_operation", **args))["data"] == version
        assert version["receipt"]["resourceId"] == rid
        assert version["receipt"]["versionNo"] == 1
        assert (
            await web.put(f"{base}/{rid}/draft", json={"revision": 1, "content": CATALOG})
        ).status_code == 200
        assert (await prepare_publish(revision=2))["error"]["code"] == "INVALID_RECEIPT"

        def case_document(target):
            return {
                "kind": "CASE",
                "document": {
                    "schemaVersion": "1.0",
                    "caseKey": "validated-case",
                    "title": "Reviewed CASE",
                    "kind": "READ",
                    "roleKey": "reader",
                    "catalogVersionId": version["receipt"]["versionId"],
                    "steps": [{"id": "click", "action": "click", "target": target}],
                },
            }

        async def commit_asset(change):
            preview = await call(
                "prepare_resource_change",
                workspaceId=ws,
                clientRequestId=str(uuid4()),
                change=change,
            )
            assert preview.get("data"), preview
            op = preview["data"]["operationId"]
            await test_mcp_asset_changes.approve(web, ws, op)
            return (await call("commit_operation", workspaceId=ws, operationId=op))["data"][
                "receipt"
            ]

        other = await workspace(web, "foreign-compile")
        foreign = await call(
            "prepare_resource_change",
            workspaceId=other,
            clientRequestId=str(uuid4()),
            change={
                "action": "CREATE",
                "kind": "CASE",
                "key": "validated-case",
                "name": "Reviewed CASE",
                "content": case_document("save"),
            },
        )
        assert foreign["error"]["code"] == "AGENT_RESOURCE_REFERENCE_INVALID"
        case = await commit_asset(
            {
                "action": "CREATE",
                "kind": "CASE",
                "key": "validated-case",
                "name": "Reviewed CASE",
                "content": case_document("missing-element"),
            }
        )
        locator = {"workspaceId": ws, "resourceId": case["resourceId"], "revision": 1}
        job = (await call("validate_resource", **locator))["data"]
        failed = await wait_for_validation(job["jobId"])
        assert failed["outcome"] == "ERROR"
        assert failed["diagnostics"][0]["code"] == "UNKNOWN_ELEMENT"
        assert "message" not in failed["diagnostics"][0]
        refused = await call(
            "prepare_publish_resource",
            **locator,
            validationJobId=job["jobId"],
            clientRequestId=str(uuid4()),
        )
        assert refused["error"]["code"] == "VALIDATION_RECEIPT_UNAVAILABLE"

        updated = await commit_asset(
            {
                "action": "UPDATE_DRAFT",
                "resourceId": case["resourceId"],
                "revision": 1,
                "content": case_document("save"),
            }
        )
        assert updated["revision"] == 2
        locator["revision"] = 2
        fixed = (await call("validate_resource", **locator))["data"]
        assert (await wait_for_validation(fixed["jobId"]))["outcome"] == "PASSED"
        publish = await call(
            "prepare_publish_resource",
            **locator,
            validationJobId=fixed["jobId"],
            clientRequestId=str(uuid4()),
        )
        assert publish.get("data"), publish
        op = publish["data"]["operationId"]
        await test_mcp_asset_changes.approve(web, ws, op)
        exported = await call("commit_operation", workspaceId=ws, operationId=op)
        assert exported["data"]["receipt"]["versionNo"] == 1

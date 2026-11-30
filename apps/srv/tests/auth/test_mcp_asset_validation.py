"""真实 Worker 编译、审批发布和过期回执的 MCP 验收。"""

import asyncio
import json
import os
import shutil
from pathlib import Path
from uuid import uuid4

import pytest

from test_employee_oauth_http import authorize, oauth_deployment  # noqa: F401
from test_mcp_asset_changes import approve, enable_mcp_review  # noqa: F401
from test_mcp_execution_queries import mcp_queries
from test_workspace import workspace

from veriq_server.services.server_compilation import compile_next
from veriq_server.settings import Settings


CATALOG = {
    "kind": "ELEMENT_CATALOG",
    "document": {
        "schemaVersion": "1.0",
        "elements": [{"key": "save", "locator": {"by": "veriqId", "value": "save"}}],
    },
}


async def compile_job(db):
    release = Path(".superpowers/cache/t11/release").resolve()
    test_env = json.loads(Path(os.environ["VERIQ_TEST_ENV_PATH"]).read_text())
    Path(test_env["approved_engine_inventory_path"]).write_bytes((release / "inventory.json").read_bytes())
    node, npm = shutil.which("node"), shutil.which("npm")
    assert node and npm
    settings = Settings(
        database_url=db.engine.url.render_as_string(hide_password=False),
        public_url="http://127.0.0.1:18889",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        approved_engine_inventory_path=test_env["approved_engine_inventory_path"],
        server_compiler_release_dir=str(release),
        server_compiler_node_path=str(Path(node).resolve()),
        server_compiler_npm_cli_path=str(Path(npm).resolve()),
        server_compiler_tsx_path=str(
            Path("packages/contracts/node_modules/tsx/dist/loader.mjs").resolve()
        ),
    )
    assert await compile_next(db, settings)


@pytest.mark.usefixtures("enable_mcp_review")
async def test_validation_and_publish_reuse_worker_receipt(oauth_deployment, site):  # noqa: F811
    web, db = site
    _, owner = await authorize(web, oauth_deployment)
    ws = await workspace(web, "compile-mcp")
    base = f"/api/v1/workspaces/{ws}/resources"
    created = await web.post(
        base,
        json={"kind": "ELEMENT_CATALOG", "key": "compile", "name": "Compile", "content": CATALOG},
    )
    assert created.status_code == 201, created.text
    rid = created.json()["data"]["id"]
    resource = {"workspaceId": ws, "resourceId": rid, "revision": 1}
    async with mcp_queries(web, db, oauth_deployment, owner["id"]) as call:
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

        assert (await prepare_publish())["error"]["code"] == "VALIDATION_RECEIPT_UNAVAILABLE"
        build = await asyncio.create_subprocess_exec(
            "node", "apps/web/tests/prepare-editor-agent.mjs"
        )
        assert await build.wait() == 0
        await compile_job(db)
        progress = (await call("get_validation", workspaceId=ws, jobId=pending["jobId"]))["data"]
        assert progress["outcome"] == "PASSED"
        assert progress["receipt"]["resourceId"] == rid
        assert progress["receipt"]["revision"] == 1
        publish = (await prepare_publish())["data"]
        await approve(web, ws, publish["operationId"])
        args = {"workspaceId": ws, "operationId": publish["operationId"]}
        version = (await call("commit_operation", **args))["data"]
        assert (await call("commit_operation", **args))["data"] == version
        assert version["receipt"]["resourceId"] == rid
        assert version["receipt"]["versionNo"] == 1
        assert (
            await web.put(f"{base}/{rid}/draft", json={"revision": 1, "content": CATALOG})
        ).status_code == 200
        assert (await prepare_publish(revision=2))["error"]["code"] == "INVALID_RECEIPT"

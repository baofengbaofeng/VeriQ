"""Full integrated acceptance uses an actual service-account device, published suite, HTTP trigger.

Node Agent execution to read a business page, then an independent CI process polls and downloads safe JUnit; the test
keeps the development Chromium source and does not claim formal release-browser acceptance.
"""

import asyncio
import json
import os
import sys
from contextlib import suppress
from pathlib import Path
from uuid import uuid4
import httpx
from test_auth import setup, login
from test_workspace import workspace
from test_lease_mysql import CAPABILITIES
from test_agent_mysql import agent_once, server_compile_once
import test_agent_mysql
from srv.accounts.models import EmployeeRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction

business_service = test_agent_mysql.business_service


async def test_real_service_plan_agent_ci_is_independent_of_creator_login(site, tmp_path, business):
    """After the server compiles and publishes resources, trigger the suite with a restricted execution token.

    Disable the creator employee; the real device continues execution, credential delivery, and CI status reads still
    depend on the independent service principal, the raw report rejects the token, and safe JUnit contains no business
    secret.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    base = f"/api/v1/workspaces/{ws}"
    actor = (await c.get("/api/v1/account")).json()["data"]["id"]
    account = (await c.post(base + "/service-accounts", json={"name": "Independent CI"})).json()[
        "data"
    ]["id"]
    issued = await c.post(
        base + f"/service-accounts/{account}/tokens", json={"purpose": "RUNTIME_ENROLLMENT"}
    )
    assert issued.status_code == 201, issued.text
    enrollment = await c.post(
        "/api/v1/runtime/enrollments/service",
        json={"name": "Actual CI Agent", "capabilities": CAPABILITIES, "sharedWithWorkspace": True},
        headers={"Authorization": "Bearer " + issued.json()["data"]["token"]},
    )
    assert enrollment.status_code == 201, enrollment.text
    device = enrollment.json()["data"]
    runtime = base + f"/runtimes/{device['runnerId']}"
    trust = await c.put(
        runtime + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": True}
    )
    assert trust.status_code == 200, trust.text
    process = await asyncio.create_subprocess_exec(
        "node",
        "tests/e2e/browser/support/prepare-editor-agent.mjs",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await process.communicate()
    assert process.returncode == 0, stderr.decode()
    release = Path(".superpowers/cache/t11/release").resolve()
    env = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    inventory = Path(env["approved_engine_inventory_path"])
    previous = inventory.read_bytes() if inventory.exists() else None
    profile = tmp_path / "profile"
    profile.mkdir(mode=0o700)
    (profile / "device.json").write_text(
        json.dumps({"server": str(c.base_url).rstrip("/"), **device})
    )
    os.chmod(profile / "device.json", 0o600)

    async def publish(kind, key, document):
        resource = await c.post(
            base + "/resources",
            json={
                "kind": kind,
                "key": key,
                "name": key,
                "content": {"kind": kind, "document": document},
            },
        )
        assert resource.status_code == 201, resource.text
        path = base + "/resources/" + resource.json()["data"]["id"]
        preview = (await c.get(path + "/validation-preview")).json()["data"]
        queued = await c.post(
            path + "/validate",
            json={"revision": preview["revision"], "sourceHash": preview["sourceHash"]},
        )
        assert queued.status_code == 202, queued.text
        await server_compile_once(db, release)
        receipt = await c.get(base + "/jobs/" + queued.json()["data"]["id"] + "/validation-receipt")
        assert receipt.status_code == 200, receipt.text
        version = await c.post(
            path + "/publish",
            json={
                "revision": preview["revision"],
                "validationReceiptId": receipt.json()["data"]["id"],
            },
        )
        assert version.status_code == 201, version.text
        return version.json()["data"]["id"]

    try:
        inventory.write_bytes((release / "inventory.json").read_bytes())
        catalog = await publish(
            "ELEMENT_CATALOG",
            "catalog",
            {
                "schemaVersion": "1.0",
                "elements": [{"key": "name", "locator": {"by": "veriqId", "value": "name"}}],
            },
        )
        case = await publish(
            "CASE",
            "ci-case",
            {
                "schemaVersion": "1.0",
                "caseKey": "ci-case",
                "title": "CI real page",
                "kind": "READ",
                "roleKey": "reader",
                "catalogVersionId": catalog,
                "steps": [
                    {
                        "id": "open",
                        "action": "goto",
                        "path": "/",
                        "afterAssertions": [
                            {
                                "id": "ready",
                                "type": "ui",
                                "target": "name",
                                "operator": "textEquals",
                                "expected": "Ready",
                                "severity": "BLOCK",
                                "expectedSource": "REQ-ci-page",
                            }
                        ],
                    }
                ],
            },
        )
        suite = await publish(
            "SUITE", "suite", {"schemaVersion": "1.0", "cases": [{"versionId": case}]}
        )
        secret = (
            await c.post(
                base + "/credentials",
                json={
                    "secretRef": "reader",
                    "value": {"token": "synthetic-ci-business-secret"},
                    "allowedIdentityIds": ["reader"],
                },
            )
        ).json()["data"]
        adapter = (
            await c.post(
                base + "/auth-adapters",
                json={
                    "configuration": {
                        "kind": "HTTP_BEARER",
                        "identityPath": "/identity",
                        "identityPointer": "/id",
                    }
                },
            )
        ).json()["data"]
        target, _ = business
        environment = await publish(
            "ENVIRONMENT",
            "environment",
            {
                "schemaVersion": "1.0",
                "baseURL": target,
                "apiBaseURL": target,
                "allowedOrigins": [target],
                "locale": "en-US",
                "timezone": "UTC",
                "roles": [
                    {
                        "roleKey": "reader",
                        "authAdapterVersionId": adapter["versionId"],
                        "secretRef": "reader",
                        "secretVersionId": secret["versionId"],
                        "allowedIdentityIds": ["reader"],
                    }
                ],
            },
        )
        plan = await c.post(
            base + "/execution-plans",
            json={
                "name": "Actual CI suite",
                "suiteVersionId": suite,
                "environmentVersionId": environment,
                "roleKeys": ["reader"],
                "browsers": ["chromium"],
                "runtimeIds": [device["runnerId"]],
                "overlapPolicy": "QUEUE",
                "maxCaseRetries": 0,
                "variables": {},
            },
        )
        assert plan.status_code == 201, plan.text
        plan_id = plan.json()["data"]["id"]
        token = await c.post(
            base + f"/service-accounts/{account}/tokens",
            json={
                "purpose": "EXECUTION",
                "operations": ["trigger", "read", "cancel"],
                "planIds": [plan_id],
            },
        )
        assert token.status_code == 201, token.text
        bearer = token.json()["data"]["token"]
        key = str(uuid4())
        async with httpx.AsyncClient(base_url=str(c.base_url)) as external:
            headers = {"Authorization": "Bearer " + bearer, "Idempotency-Key": key}
            trigger = await external.post(
                base + f"/execution-plans/{plan_id}/trigger", json={}, headers=headers
            )
            assert trigger.status_code == 202, trigger.text
            run = trigger.json()["data"]
            alias = orm_alias(db.settings)

            def disable_creator():
                assert (
                    EmployeeRow.objects.using(alias).filter(business_id=actor).update(disabled=True)
                    == 1
                )

            await run_orm_transaction(alias, disable_creator, lock_installation=True)
            replay = await external.post(
                base + f"/execution-plans/{plan_id}/trigger", json={}, headers=headers
            )
            assert replay.status_code == 200, replay.text
            output = tmp_path / "junit.xml"
            ci = await asyncio.create_subprocess_exec(
                sys.executable,
                "scripts/veriq_ci.py",
                "--server",
                str(c.base_url).rstrip("/"),
                "--workspace",
                ws,
                "--plan",
                plan_id,
                "--key",
                key,
                "--timeout",
                "90",
                "--poll-interval",
                "0.2",
                "--junit",
                str(output),
                env={**os.environ, "VERIQ_CI_TOKEN": bearer},
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                await agent_once(profile, release)
                stdout, stderr = await asyncio.wait_for(ci.communicate(), 100)
            except BaseException:
                # An aborted Agent cannot finish the run that the CI client is polling. Reap the client and
                # drain its pipes before pytest closes the event loop, including on timeout or cancellation.
                if ci.returncode is None:
                    with suppress(ProcessLookupError):
                        ci.kill()
                await ci.communicate()
                raise
            status = await external.get(run["statusUrl"], headers=headers)
            assert status.json()["data"].get("outcome") == "PASSED", status.text
            assert ci.returncode == 0, stdout.decode() + stderr.decode()
            assert b'failures="0"' in output.read_bytes()
            assert b"synthetic-ci-business-secret" not in output.read_bytes()
            assert (
                await external.get(run["statusUrl"] + "/report", headers=headers)
            ).status_code == 401
            report = await external.get(run["statusUrl"] + "/ci-report", headers=headers)
            assert report.json()["data"]["statistics"]["caseCount"] == 1
            assert report.json()["data"]["gatePassed"] is True
    finally:
        if previous is None:
            inventory.unlink(missing_ok=True)
        else:
            inventory.write_bytes(previous)

"""Create trusted devices, environments, and execution plans through production HTTP.

After resources are published, provide business tests with the same valid execution inputs.
"""

from employee_fixture import login, setup, workspace
from srv.tests.resources.test_publish import published

CAPABILITIES = {"engineVersion": "0.1.0", "os": "linux", "arch": "x64", "browsers": ["chromium"]}


async def device(c, ws):
    enrollment = await c.post(
        "/api/v1/runtime/enrollments",
        json={"name": "Queue worker", "location": "CONNECTED_LOCAL", "capabilities": CAPABILITIES},
    )
    assert enrollment.status_code == 201, enrollment.text
    request = enrollment.json()["data"]
    approval = await c.post(
        f"/api/v1/runtime/enrollments/{request['id']}/approve",
        json={
            "userCode": request["userCode"],
            "workspaceId": ws,
            "private": True,
            "sharedWithUserIds": [],
        },
    )
    assert approval.status_code == 200, approval.text
    token = await c.post(
        "/api/v1/runtime/enrollments/poll", json={"deviceCode": request["deviceCode"]}
    )
    assert token.status_code == 200, token.text
    return token.json()["data"]


async def environment(
    c,
    db,
    ws,
    with_fixture=False,
    *,
    origin="https://business.test",
    identity_path="/me",
    token="synthetic-business-secret",
):
    base = f"/api/v1/workspaces/{ws}"
    secret = (
        await c.post(
            base + "/credentials",
            json={
                "secretRef": "business",
                "value": {"token": token},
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
                    "identityPath": identity_path,
                    "identityPointer": "/id",
                }
            },
        )
    ).json()["data"]
    doc = {
        "schemaVersion": "1.0",
        "baseURL": origin,
        "apiBaseURL": origin,
        "allowedOrigins": [origin],
        "locale": "en-US",
        "timezone": "UTC",
        "roles": [
            {
                "roleKey": "reader",
                "authAdapterVersionId": adapter["versionId"],
                "secretRef": "business",
                "secretVersionId": secret["versionId"],
                "allowedIdentityIds": ["reader"],
            }
        ],
    }
    if with_fixture:
        fixture_secret = (
            await c.post(
                base + "/credentials",
                json={
                    "secretRef": "fixture",
                    "value": {"token": "synthetic-fixture-secret"},
                    "allowedIdentityIds": ["fixture-service"],
                },
            )
        ).json()["data"]
        doc["fixtureBaseURL"] = "https://business.test"
        doc["fixtureIdentity"] = {
            "authAdapterVersionId": adapter["versionId"],
            "secretRef": "fixture",
            "secretVersionId": fixture_secret["versionId"],
            "allowedIdentityIds": ["fixture-service"],
        }
    return await published(c, db, ws, "env", "ENVIRONMENT", doc)


async def plan_assets(c, db, ws):
    """Prepare legitimate published versions and a registered test device in the existing workspace.

    Plan and browser tests share the same domain inputs.
    """
    runtime = await device(c, ws)
    env = await environment(c, db, ws)
    catalog = await published(
        c,
        db,
        ws,
        "catalog",
        "ELEMENT_CATALOG",
        {
            "schemaVersion": "1.0",
            "elements": [{"key": "name", "locator": {"by": "veriqId", "value": "name"}}],
        },
    )
    case = await published(
        c,
        db,
        ws,
        "case",
        "CASE",
        {
            "schemaVersion": "1.0",
            "caseKey": "case",
            "title": "Trigger case",
            "kind": "READ",
            "roleKey": "reader",
            "catalogVersionId": catalog,
            "steps": [{"id": "open", "action": "goto", "path": "/"}],
        },
    )
    suite = await published(
        c,
        db,
        ws,
        "suite",
        "SUITE",
        {
            "schemaVersion": "1.0",
            "cases": [{"versionId": case}],
        },
    )
    return runtime, env, suite


async def plan_fixture(site, policy="QUEUE"):
    """Build a minimal plan request with an identity environment, real published versions, and a device.

    A missing route or behavior then fails directly as an assertion, rather than fabricated resource
    identifiers triggering unrelated reference-validation errors.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    runtime, env, suite = await plan_assets(c, db, ws)
    response = await c.post(
        f"/api/v1/workspaces/{ws}/execution-plans",
        json={
            "name": "Scheduled smoke",
            "suiteVersionId": suite,
            "environmentVersionId": env,
            "roleKeys": ["reader"],
            "browsers": ["chromium"],
            "runtimeIds": [runtime["runnerId"]],
            "overlapPolicy": policy,
            "maxCaseRetries": 0,
            "variables": {},
        },
    )
    assert response.status_code == 201, response.text
    return c, db, ws, runtime, response.json()["data"]


async def compile_fixture(db, settings):
    """Install the approved release and local tools only in tests that verify a real compilation receipt.

    Permission or discovery tests can then run independently in a pure server environment.
    """
    from pathlib import Path
    import shutil

    from srv.execution.services.server_compilation import compile_next

    release = Path(".superpowers/cache/t11/release").resolve()
    node = shutil.which("node")
    npm = shutil.which("npm")
    assert node and npm and (release / "inventory.json").is_file()
    settings = settings.model_copy(
        update={
            "approved_engine_inventory_path": str(release / "inventory.json"),
            "server_compiler_release_dir": str(release),
            "server_compiler_node_path": str(Path(node).resolve()),
            "server_compiler_npm_cli_path": str(Path(npm).resolve()),
            "server_compiler_tsx_path": str(
                Path("packages/contracts/node_modules/tsx/dist/loader.mjs").resolve()
            ),
        }
    )
    return await compile_next(db, settings)

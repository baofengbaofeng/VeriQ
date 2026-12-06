"""The real recovery protocol uses the dedicated test database and existing service fixtures to verify ordinary login.

Account-permission contracts; the independent node process receives only test credentials created by this case.

The test creates a backup administrator through public endpoints and demotes the original account, then calls the web
test's actual recovery helper; it starts no browser and changes no production endpoint or database permission.
"""

import asyncio
import json
import pathlib

import httpx
from employee_fixture import client as independent_client

from srv.persistence import db
from srv.core import validation


async def _recover_by_node(options: dict[str, str]) -> None:
    """Run the web's real recovery helper through a bounded child process.

    Credentials pass only through the standard input pipe, and all failure output is limited to predefined fixed
    diagnostics.

    Timeouts and cancellation both enter the same reclamation path; the node process uses locked dependencies, starting
    no browser and reading no dedicated-test-database connection configuration.
    """
    # The fixed script imports only the repository's actual helper and reads authentication arguments from
    # standard input; exception text is not written to child output, preventing future low-level errors from
    # carrying credentials.
    script = """
import { restoreTestAdmin } from './tests/e2e/browser/support/restore-test-admin.ts';
let input = '';
for await (const chunk of process.stdin) input += chunk;
try {
    await restoreTestAdmin(JSON.parse(input));
    process.stdout.write('RECOVERY_OK');
} catch {
    process.stderr.write('RECOVERY_FAILED');
    process.exitCode = 1;
}
"""
    root = pathlib.Path(__file__).resolve().parents[3]
    process = await asyncio.create_subprocess_exec(
        "node",
        "--import",
        "./web/node_modules/tsx/dist/loader.mjs",
        "--input-type=module",
        "--eval",
        script,
        cwd=root,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        async with asyncio.timeout(25):
            stdout, stderr = await process.communicate(json.dumps(options).encode())
    finally:
        if process.returncode is None:
            process.kill()
            await asyncio.wait_for(process.wait(), timeout=5)
    if process.returncode != 0:
        assert stdout == b"" and stderr == b"RECOVERY_FAILED", "Unexpected recovery child failure"
    assert process.returncode == 0, "Recovery child failed"
    assert stdout == b"RECOVERY_OK" and stderr == b"", "Unexpected recovery child output"


async def test_web_recovery_uses_real_login_and_account_contract(
    site: tuple[httpx.AsyncClient, db.Database],
) -> None:
    """Recover a known target while the real logged-in user has no administrator field.

    Verify the original client session still belongs to the same account, avoiding synthetic responses that mislead the
    recovery result.

    Child-process arguments carry no authentication body; input passes only through a pipe. After a timeout or
    cancellation, terminate and reclaim the child process, and use only fixed English messages for failure diagnostics.
    """
    client = site[0]
    password = "Recovery fixture password 123!"
    owner_email = "recovery-owner@example.test"
    backup_email = "recovery-backup@example.test"
    setup = await client.post(
        "/api/v1/setup",
        json={
            "installationSecret": "operator-secret",
            "email": owner_email,
            "displayName": "Recovery owner",
            "password": password,
        },
    )
    assert setup.status_code == 201
    login = await client.post(
        "/api/v1/auth/login", json={"email": owner_email, "password": password}
    )
    assert login.status_code == 200
    session = login.json()["data"]
    validation.validate_api("SessionDTO", session)
    assert "systemAdmin" not in session["user"]
    assert session["user"]["disabled"] is False
    owner_id = session["user"]["id"]
    client.headers["X-CSRF-Token"] = session["csrfToken"]
    original_cookie = client.cookies.get("veriq_session")
    backup = await client.post(
        "/api/v1/admin/users",
        json={
            "email": backup_email,
            "displayName": "Recovery backup",
            "password": password,
            "systemAdmin": True,
        },
    )
    assert backup.status_code == 201
    assert backup.json()["data"]["systemAdmin"] is True
    async with independent_client(client, backup_email, password) as administrator:
        demotion = await administrator.patch(
            f"/api/v1/admin/users/{owner_id}", json={"systemAdmin": False}
        )
    assert demotion.status_code == 200
    assert demotion.json()["data"]["systemAdmin"] is False
    denied = await client.get("/api/v1/admin/users")
    assert denied.status_code == 403

    await _recover_by_node(
        {
            "origin": str(client.base_url).rstrip("/"),
            "targetId": owner_id,
            "targetEmail": owner_email,
            "backupEmail": backup_email,
            "backupPassword": password,
        }
    )
    account = await client.get("/api/v1/account")
    assert account.status_code == 200
    restored = account.json()["data"]
    validation.validate_api("AdminUserDTO", restored)
    assert restored["id"] == owner_id
    assert restored["email"] == owner_email
    assert restored["disabled"] is False
    assert restored["systemAdmin"] is True
    assert bool(client.cookies.get("veriq_session") == original_cookie)
    assert (await client.get("/api/v1/admin/users")).status_code == 200

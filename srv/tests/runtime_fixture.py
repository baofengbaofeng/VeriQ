"""Start physical execution through a real compiled release and the Runtime CLI.

Retain verification of the browser and of process-cleanup proofs.
"""

import asyncio
import json
import os
from pathlib import Path
import shutil


def guardian_diagnostics(profile):
    facts = []
    for path in sorted((profile / "agent/processes").glob("*.process.json"))[:20]:
        journal = json.loads(path.read_text())
        proof_path = path.with_name(path.name.replace(".process.json", ".drained.json"))
        proof = json.loads(proof_path.read_text()) if proof_path.exists() else {}
        error_path = proof_path.with_name(proof_path.name + ".error")
        error = json.loads(error_path.read_text()) if error_path.exists() else {}
        facts.append(
            {
                "attemptId": journal.get("attemptId"),
                "state": journal.get("state"),
                "workerPid": journal.get("pid"),
                "guardianPid": journal.get("guardianPid"),
                "hasProof": bool(proof),
                "proofState": proof.get("state"),
                "nonceMatches": bool(proof) and proof.get("nonce") == journal.get("nonce"),
                "identityMatches": bool(proof)
                and all(
                    proof.get(key) == journal.get(value)
                    for key, value in [
                        ("uid", "uid"),
                        ("workerPid", "pid"),
                        ("workerStartTime", "startTime"),
                        ("guardianPid", "guardianPid"),
                        ("guardianStartTime", "guardianStartTime"),
                    ]
                ),
                "failureCode": error.get("failureCode"),
                "errno": error.get("errno"),
                "failurePid": error.get("pid"),
                "observedUid": error.get("observedUid"),
            }
        )
    return facts


async def server_compile_once(db, release: Path) -> None:
    """Process one verification job with a real test release and an isolated database.

    Follow-up tests for execution cases start an actual connected device separately.
    """
    from srv.execution.services.server_compilation import compile_next
    from srv.config.settings import Settings

    test_env = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    node = shutil.which("node")
    npm = shutil.which("npm")
    assert node and npm, "Node 24 and npm are required by the compiler test fixture"
    settings = Settings(
        database_url=db.settings.database_url,
        public_url="http://127.0.0.1:18889",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        approved_engine_inventory_path=test_env["approved_engine_inventory_path"],
        server_compiler_release_dir=str(release.resolve()),
        server_compiler_node_path=str(Path(node).resolve()),
        server_compiler_npm_cli_path=str(Path(npm).resolve()),
        server_compiler_tsx_path=str(
            Path("packages/contracts/node_modules/tsx/dist/loader.mjs").resolve()
        ),
    )
    assert await compile_next(db, settings)


async def runtime_browser_executable() -> str:
    """Have the Python-launched physical case and frontend driver resolve the browser path through one test entry point.

    The real Runtime then performs the version check.
    """
    resolver = await asyncio.create_subprocess_exec(
        "node",
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        "import { chromiumForTest } from './tests/support/chromium.ts';"
        "process.stdout.write(chromiumForTest())",
        cwd="runtime",
        stdout=asyncio.subprocess.PIPE,
    )
    stdout, _ = await resolver.communicate()
    assert resolver.returncode == 0, "Unable to locate the Runtime test browser"
    return os.fsdecode(stdout)


async def agent_once(profile, release, *, expected_code=0, browser=None, expected_error=None):
    process = await asyncio.create_subprocess_exec(
        "node",
        "--import",
        "tsx",
        "src/cli.ts",
        "--config-dir",
        str(profile),
        "runtime",
        "start",
        "--release-dir",
        str(release),
        "--browser-executable",
        browser if browser is not None else await runtime_browser_executable(),
        "--once",
        cwd="runtime",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(), 100)
    except (TimeoutError, asyncio.CancelledError):
        if process.returncode is None:
            process.terminate()
        await asyncio.wait_for(process.communicate(), 40)
        raise
    assert process.returncode == expected_code, stderr.decode() + json.dumps(
        guardian_diagnostics(profile)
    )
    if expected_error is not None:
        assert expected_error in stderr.decode()
    return stdout.decode()

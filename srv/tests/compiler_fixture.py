"""Build an approved compiler release, digests, and version-probe program in the test working directory.

Device and Worker test cases share the resulting fixtures.
"""

from hashlib import sha256

from srv.config.settings import Settings
from srv.core.contracts import canonical_bytes

_ENGINE_IDENTITY = {
    "engineVersion": "0.1.0",
    "compilerVersion": "0.1.0",
    "runnerSdkVersion": "0.1.0",
    "dependencies": [
        {"name": "@veriq/runner-sdk", "version": "0.1.0", "integrity": "sha256-test-release"}
    ],
}


def descriptor(path, content):
    """Construct a test descriptor from the actual binary.

    After changing one file, independently verify whether its length and hash are still
    constrained by the compilation result.
    """
    return {"path": path, "sizeBytes": len(content), "sha256": sha256(content).hexdigest()}


def compiler_settings(tmp_path, version="0.1.0"):
    """Create a temporary release and tool directory that passes approved-inventory validation.

    Use a program that only answers version probes to inspect the idle-slot runtime state.
    """
    inventory = tmp_path / "inventory.json"
    fixed = ("package.json", "package-lock.json", "dependencies.json", "engine/compiler.tgz")
    files = []
    for name in fixed:
        path = tmp_path / name
        path.parent.mkdir(exist_ok=True, parents=True)
        data = (version + "/" + name).encode()
        path.write_bytes(data)
        files.append(descriptor(name, data))
    engine = {**_ENGINE_IDENTITY, "engineVersion": version, "files": files}
    inventory.write_bytes(canonical_bytes({"schemaVersion": "1.0", "engines": [engine]}))
    node = tmp_path / "node"
    node.write_text("#!/bin/sh\nprintf 'v24.0.0\\n'\n")
    node.chmod(0o700)
    npm = tmp_path / "npm-cli.js"
    npm.touch()
    tsx = tmp_path / "tsx/dist/loader.mjs"
    tsx.parent.mkdir(parents=True, exist_ok=True)
    tsx.touch()
    (tsx.parent.parent / "package.json").write_text('{"name":"tsx","version":"4.23.15"}')
    return Settings(
        database_url="mysql://unused@localhost/veriq_test",
        public_url="https://veriq.example",
        master_key="a" * 64,
        signing_key="b" * 64,
        approved_engine_inventory_path=str(inventory),
        server_compiler_release_dirs={version: str(tmp_path)},
        server_compiler_node_path=str(node),
        server_compiler_npm_cli_path=str(npm),
        server_compiler_tsx_path=str(tsx),
    )


def claim_in_worker(settings, ready):
    """Open an independent real database connection in a new process and register one Worker claim.

    Return the database resources held by the process before exiting.
    """
    import asyncio
    import os

    from django.db import connections

    from srv.execution.services.server_compilation import _claim
    from srv.persistence.db import Database
    from srv.persistence.django_orm import orm_alias, run_orm_connection

    async def run():
        database = Database(settings)
        alias = orm_alias(settings)
        try:
            await run_orm_connection(alias, lambda: connections[alias].ensure_connection())
            ready.send(os.getpid())
            return await _claim(database, settings)
        finally:
            ready.close()
            await database.close()

    return asyncio.run(run())

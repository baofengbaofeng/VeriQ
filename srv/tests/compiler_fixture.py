"""在测试工作目录构造已批准的编译器发行、摘要和版本探测程序，供设备及 Worker 用例共享。"""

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
    """按实际二进制构造测试描述符，修改一个文件后可以独立验证长度和散列是否仍受编译结果约束。"""
    return {"path": path, "sizeBytes": len(content), "sha256": sha256(content).hexdigest()}


def compiler_settings(tmp_path, version="0.1.0"):
    """建立可通过批准库存校验的临时发行与工具目录，用只回答版本探测的程序检验空闲槽的运行状态。"""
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
    """在新进程打开独立真实数据库连接并登记一次 Worker 领取，退出前归还进程持有的数据库资源。"""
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

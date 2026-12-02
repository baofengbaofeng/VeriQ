"""服务端编译结果必须对应冻结快照、实际文件和批准库存，测试覆盖内容寻址校验的可观察拒绝结果。"""

import asyncio
import json
import multiprocessing
import os
from concurrent.futures import ProcessPoolExecutor
from copy import deepcopy
from datetime import timedelta
from hashlib import sha256
from logging import INFO
from pathlib import Path
from threading import Event
from uuid import uuid4

import pytest
from pydantic import SecretStr
from sqlalchemy import func, select
from sqlalchemy.exc import OperationalError
from test_publish import CATALOG
from veriq_server.auth.authorization import WorkspaceScope
from veriq_server.contracts import canonical_bytes
from veriq_server.db import (
    Attempt,
    Base,
    CapacityPool,
    Database,
    Job,
    ValidationReceipt,
    Workspace,
    WorkspaceMember,
)
from veriq_server.recovery import require_quiescent
from veriq_server.service import Problem, initialize, lock_installation, now
from veriq_server.services.jobs import database_time
from veriq_server.services.resource import ResourceService
from veriq_server.services import resource as resource_service, server_compilation
from veriq_server.services.server_compilation import _claim, _finalize, verify_compiled_output
from veriq_server.settings import Settings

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


def _bundle(source, engine, files):
    """按冻结源码和实际文件字节生成测试用描述符，使用正式输出校验器检查文件清单后再断言围栏和回执。"""
    return {
        **{key: value for key, value in engine.items() if key != "files"},
        "schemaVersion": "1.0",
        "sourceHash": source["sourceHash"],
        "entrypoints": [],
        "validationOnly": True,
        "files": [
            descriptor(path, content)
            for path, content in files.items()
            if path != "engine/compiler.tgz"
        ],
    }


def test_compilation_output_binds_approved_files_and_frozen_source():
    """相同输入生成的元数据、源码和批准发行字节应完整接纳，任何可见文件内容变化都使核验失败。"""
    source = {"sourceHash": "a" * 64, "entryCaseVersionIds": [], "engineVersion": "0.1.0"}
    files = {
        "source/asset-snapshot.json": canonical_bytes(source),
        "metadata/expected-plans.json": canonical_bytes({"schemaVersion": "1.0", "cases": []}),
        "validation.ts": b"export const validationOnly = true;\n",
        "package.json": b"{}",
        "engine/compiler.tgz": b"compiler bytes",
    }
    approved = [descriptor(path, files[path]) for path in ("package.json", "engine/compiler.tgz")]
    engine = {
        **_ENGINE_IDENTITY,
        "files": approved,
    }
    bundle = _bundle(source, engine, files)
    verify_compiled_output(source, engine, canonical_bytes(bundle), files, connected=False)
    tampered = {**files, "validation.ts": b"export const validationOnly = true; "}
    with pytest.raises(Problem, match="file bytes"):
        verify_compiled_output(source, engine, canonical_bytes(bundle), tampered, connected=False)
    foreign = deepcopy(bundle)
    foreign["sourceHash"] = "b" * 64
    with pytest.raises(Problem, match="frozen source"):
        verify_compiled_output(source, engine, canonical_bytes(foreign), files, connected=False)


@pytest.fixture(name="queued_validation")
async def _queued_validation(site, tmp_path):
    """在独立工作区授予编辑权限并通过正式资源服务创建草稿，首个校验作业与预览返回的源码摘要绑定。"""
    _, db = site
    actor = await initialize(
        db,
        {
            "installationSecret": "operator-secret",
            "email": "@".join(("server-compiler", "example.invalid")),
            "displayName": "Administrator",
            "password": "Long password 123!",
        },
    )
    settings = _settings(tmp_path)
    async with db.sessions.begin() as session:
        await lock_installation(session)
        scope = await _workspace(session, actor, "compile")
        resource, job = await _enqueue(session, actor, settings, scope, "catalog")
    return db, actor, settings, scope, resource, job


async def _workspace(session, actor, key):
    """在真实数据库中建立由同一请求者管理的授权空间，使不同空间中的合法作业可分别参加两级配额竞争。"""
    scope = WorkspaceScope(str(uuid4()))
    session.add(
        Workspace(id=scope.workspace_id, key=key, name=key, archived=False, created_at=now())
    )
    await session.flush()
    session.add(
        WorkspaceMember(
            workspace_id=scope.workspace_id, user_id=actor.id, role="OWNER", status="ACTIVE"
        )
    )
    await session.flush()
    return scope


async def _enqueue(session, actor, settings, scope, key):
    """沿用正式资源服务写入可领取的独立资源、清单和冻结输入，返回作业标识用于核对实际调度次序。"""
    resources = ResourceService(session, actor, settings=settings)
    resource = await resources.create(
        scope, {"key": key, "name": key.title(), "kind": CATALOG["kind"], "content": CATALOG}
    )
    preview = await resources.preview(scope, resource["id"])
    job = await resources.validate(
        scope, resource["id"], preview["revision"], preview["sourceHash"]
    )
    return resource, job


async def test_live_node_gets_first_claim_and_old_reservations_recover(queued_validation):
    """独立连接的外部 Worker 跳过新提交的本地校验，接收节点领取后，过期预留仍可恢复。"""
    from veriq_server.services.local_compiler import LocalCompiler

    db, actor, settings, scope, _, existing = queued_validation
    local = LocalCompiler(settings)
    db.sessions.configure(info=local.session_info)
    async with db.sessions.begin() as session:
        await lock_installation(session)
        async with session.begin_nested():
            _, preferred = await _enqueue(session, actor, settings, scope, "local")
        assert not local.wakeups[0].is_set()
    assert local.wakeups[0].is_set()
    claim = await _claim(db, settings, node_id=local.node_id)
    assert claim is not None and claim.job_id == preferred["id"]
    await _finalize(db, settings, claim, None, {"errorCode": "TEST_FINISHED"})

    async with db.sessions.begin() as session:
        await lock_installation(session)
        recovery_scope = await _workspace(session, actor, "recovery")
        _, waiting = await _enqueue(session, actor, settings, recovery_scope, "waiting")
    peer = await _claim(db, settings)
    assert peer is not None and peer.job_id == existing["id"]
    assert await _claim(db, settings) is None
    async with db.sessions.begin() as session:
        job = await session.get(Job, waiting["id"])
        job.server_compile_preferred_until = await database_time(session) - timedelta(seconds=1)
    recovered = await _claim(db, settings)
    assert recovered is not None and recovered.job_id == waiting["id"]


async def test_embedded_workers_use_multiple_slots_and_return_claims_on_shutdown(
    queued_validation, monkeypatch
):
    """让两个本地槽同时领取不同空间的校验作业，关闭服务后检查两项在途任务回到队列并清除原有领取标识。"""
    db, actor, settings, _, _, first = queued_validation
    settings.server_compiler_workers = 2
    async with db.sessions.begin() as session:
        await lock_installation(session)
        second_scope = await _workspace(session, actor, "concurrent")
        _, second = await _enqueue(session, actor, settings, second_scope, "another")
    both_started = asyncio.Event()
    pending = asyncio.Event()
    started = 0

    async def running_compile(*_args, **_kwargs):
        """等两个领取都进入替代编译函数后发出并发见证，再让真实生命周期取消它们，避免依赖固定休眠。"""
        nonlocal started
        started += 1
        if started == 2:
            both_started.set()
        await pending.wait()

    monkeypatch.setattr(server_compilation, "compile_snapshot", running_compile)
    async with server_compilation.embedded_compilers(db, settings):
        await asyncio.wait_for(both_started.wait(), 5)
    async with db.sessions() as session:
        rows = (
            await session.scalars(select(Job).where(Job.id.in_([first["id"], second["id"]])))
        ).all()
        assert len(rows) == 2
        assert all(job.state == "QUEUED" and job.server_compilation_id is None for job in rows)


def _claim_in_worker(settings, ready):
    """新进程独立建立连接池并仅尝试领取一次，进程退出后未完成的领取必须仍被后续轮询计入。"""

    async def run():
        """在子进程的事件循环创建并释放连接池，只把领取结果传回父进程，避免继承连接影响会话独立性。"""
        db = Database(settings)
        try:
            async with db.engine.connect():
                ready.send(os.getpid())
            return await _claim(db, settings)
        finally:
            ready.close()
            await db.close()

    return asyncio.run(run())


async def test_workers_bypass_saturated_workspace_and_share_global_quota(queued_validation):
    """两个进程先领取两个不同空间的最早作业，第三空间等待全局容量；占满的设备池保持独立。"""
    db, actor, settings, scope, _, first = queued_validation
    settings.database_url = SecretStr(db.engine.url.render_as_string(hide_password=False))
    async with db.sessions.begin() as session:
        await lock_installation(session)
        _, blocked = await _enqueue(session, actor, settings, scope, "another")
        second_scope = await _workspace(session, actor, "second")
        _, second = await _enqueue(session, actor, settings, second_scope, "catalog")
        third_scope = await _workspace(session, actor, "third")
        _, third = await _enqueue(session, actor, settings, third_scope, "catalog")
        session.add(CapacityPool(key="00/global/browser", limit=4, used=4))
    # 子进程返回时断开所有连接。父进程新会话仍须读到已提交的预留，无法仅依赖进程内信号量。
    context = multiprocessing.get_context("spawn")
    receive, send = context.Pipe(duplex=False)
    with receive, send, ProcessPoolExecutor(max_workers=1, mp_context=context) as pool:
        async with db.sessions.begin() as barrier:
            await lock_installation(barrier)
            remote = asyncio.get_running_loop().run_in_executor(
                pool, _claim_in_worker, settings, send
            )
            assert await asyncio.to_thread(receive.poll, 30) and receive.recv() != os.getpid()
            local = asyncio.create_task(_claim(db, settings))
        claims = await asyncio.gather(remote, local)
    assert all(claim is not None for claim in claims)
    by_job = {claim.job_id: claim for claim in claims}
    assert set(by_job) == {first["id"], second["id"]}
    assert await _claim(db, settings) is None
    await _finalize(db, settings, by_job[second["id"]], None, {"errorCode": "COMPILATION_FAILED"})
    next_claim = await _claim(db, settings)
    assert next_claim is not None and next_claim.job_id == third["id"]
    await _finalize(db, settings, by_job[first["id"]], None, {"errorCode": "COMPILATION_FAILED"})
    sibling = await _claim(db, settings)
    assert sibling is not None and sibling.job_id == blocked["id"]
    async with db.sessions() as session:
        assert [(row.key, row.used) for row in await session.scalars(select(CapacityPool))] == [
            ("00/global/browser", 4)
        ]


async def test_inflight_legacy_fences_each_consume_capacity_until_expiry(queued_validation):
    """升级前同一空间可能已有两个有效围栏，必须逐项占用全局配额，并在首个过期后放行其他空间。"""
    db, actor, settings, scope, _, first = queued_validation
    async with db.sessions.begin() as session:
        await lock_installation(session)
        _, sibling = await _enqueue(session, actor, settings, scope, "second")
        other = await _workspace(session, actor, "next")
        _, waiting = await _enqueue(session, actor, settings, other, "catalog")
        clock = await database_time(session)
        for job_id in (first["id"], sibling["id"]):
            row = await session.get(Job, job_id)
            row.state = "RUNNING"
            row.server_compilation_id = str(uuid4())
            row.server_compile_expires_at = clock + timedelta(minutes=5)
    assert await _claim(db, settings) is None
    async with db.sessions.begin() as session:
        await lock_installation(session)
        expired = await session.get(Job, first["id"])
        expired.server_compile_expires_at = await database_time(session) - timedelta(seconds=1)
    admitted = await _claim(db, settings)
    assert admitted is not None and admitted.job_id == waiting["id"]


async def test_one_slot_survives_return_expiry_and_late_replays(queued_validation):
    """归还与过期接管换围栏；已归还或过期的进程不能再释放单槽，新作业只能在当前围栏完成后领取。"""
    db, actor, settings, _, _, first = queued_validation
    settings.compile_slots = 1
    async with db.sessions.begin() as session:
        await lock_installation(session)
        other_scope = await _workspace(session, actor, "other")
        _, waiting = await _enqueue(session, actor, settings, other_scope, "catalog")
    original = await _claim(db, settings)
    assert original is not None and original.job_id == first["id"]
    assert await _claim(db, settings) is None
    await server_compilation._return_claim(db, original)
    replacement = await _claim(db, settings)
    assert replacement is not None and replacement.job_id == first["id"]
    assert replacement.compilation_id != original.compilation_id
    await server_compilation._return_claim(db, original)
    await _finalize(db, settings, original, None, {"errorCode": "STALE_RESULT"})
    assert await _claim(db, settings) is None

    async with db.sessions.begin() as session:
        await lock_installation(session)
        row = await session.get(Job, first["id"])
        row.server_compile_expires_at = await database_time(session) - timedelta(seconds=1)
    takeover = await _claim(db, settings)
    assert takeover is not None and takeover.job_id == first["id"]
    assert takeover.compilation_id not in (original.compilation_id, replacement.compilation_id)
    await server_compilation._return_claim(db, replacement)
    await _finalize(db, settings, replacement, None, {"errorCode": "STALE_RESULT"})
    assert await _claim(db, settings) is None
    await _finalize(db, settings, takeover, None, {"errorCode": "COMPILATION_FAILED"})
    current = await _claim(db, settings)
    assert current is not None and current.job_id == waiting["id"]


@pytest.mark.asyncio
async def test_expired_server_compiler_cannot_finish_or_create_receipt(queued_validation):
    """分两次领取同一作业以验证过期围栏不能提交结果，随后撤销请求者权限并检查当前围栏也不能签发回执。"""
    db, actor, settings, scope, _, job = queued_validation
    first = await _claim(db, settings)
    assert first is not None and first.job_id == job["id"]
    assert await _claim(db, settings) is None
    async with db.engine.connect() as connection:
        with pytest.raises(ValueError, match="ACTIVE_STATE_REQUIRES_RECONCILIATION"):
            await require_quiescent(connection, Base.metadata)
    async with db.sessions.begin() as session:
        row = await session.get(Job, first.job_id)
        assert row is not None
        row.server_compile_expires_at = await database_time(session) - timedelta(seconds=1)
    async with db.engine.connect() as connection:
        await require_quiescent(connection, Base.metadata)
    await _finalize(db, settings, first, None, {"errorCode": "STALE_RESULT"})

    # 过期的领取不能抢先写 ERROR，新领取必须获取新身份并拒绝旧进程携带的所谓成功产物。
    second = await _claim(db, settings)
    assert second is not None and second.compilation_id != first.compilation_id
    await _finalize(db, settings, first, (b"stale bundle", {}), None)
    async with db.sessions.begin() as session:
        member = await session.get(WorkspaceMember, (scope.workspace_id, actor.id))
        assert member is not None
        member.role = "VIEWER"
    await _finalize(db, settings, second, (b"claimed before permission change", {}), None)
    async with db.sessions() as session:
        row = await session.get(Job, first.job_id)
        assert row is not None
        assert row.server_compilation_id == second.compilation_id
        assert row.server_compile_expires_at is None
        assert (row.state, row.outcome) == ("FINISHED", "ERROR")
        assert row.server_compile_result == {"errorCode": "REQUESTER_REVOKED"}
        assert await session.scalar(select(func.count()).select_from(Attempt)) == 0
        assert await session.scalar(select(func.count()).select_from(ValidationReceipt)) == 0


@pytest.mark.parametrize("new_first", [True, False])
async def test_disjoint_workers_issue_one_receipt_per_engine(
    queued_validation, tmp_path, monkeypatch, new_first
):
    """两个节点各自只具备一份批准发行，交换领取顺序后核对目录失效和重复提交都不会破坏回执的唯一性。"""
    db, actor, settings, scope, resource, job = queued_validation
    # 另一节点只具备新发行，轮询时不能消耗旧作业的围栏，加入新作业后它应当能够跨过不兼容的队首。
    next_version = "0.2.0"
    newer = tmp_path / "newer"
    newer.mkdir()
    newer_settings = _settings(newer, next_version)
    inventory_path = tmp_path / "inventory.json"
    inventory = json.loads(inventory_path.read_bytes())
    inventory["engines"] += json.loads((newer / "inventory.json").read_bytes())["engines"]
    inventory_path.write_bytes(canonical_bytes(inventory))
    newer_settings.approved_engine_inventory_path = str(inventory_path)
    assert await _claim(db, newer_settings) is None
    async with db.sessions.begin() as session:
        await lock_installation(session)
        row = await session.get(Job, job["id"])
        assert (row.state, row.server_compilation_id) == ("QUEUED", None)
        resources = ResourceService(
            session, actor, settings=newer_settings, engine_version=next_version
        )
        preview = await resources.preview(scope, resource["id"])
        new_job = await resources.validate(
            scope, resource["id"], preview["revision"], preview["sourceHash"]
        )
    # 保留登记的版本号与目录名并替换实际发行字节，恢复批准字节后同一任务应当重新具备领取条件。
    member = newer / "engine/compiler.tgz"
    approved_bytes = member.read_bytes()
    member.write_bytes(b"wrong release")
    assert await _claim(db, newer_settings) is None
    member.write_bytes(approved_bytes)

    async def release_lost(*args, **kwargs):
        raise server_compilation.ServerCompileError("ENGINE_RELEASE_UNAVAILABLE")

    with monkeypatch.context() as patch:
        patch.setattr(server_compilation, "compile_snapshot", release_lost)
        assert not await server_compilation.compile_next(db, newer_settings)
    async with db.sessions() as session:
        row = await session.get(Job, new_job["id"])
        assert (row.state, row.server_compile_expires_at, row.outcome) == ("QUEUED", None, None)

    workers = [(settings, tmp_path, job), (newer_settings, newer, new_job)]
    if new_first:
        workers.reverse()
    for worker, root, expected in workers:
        claim = await _claim(db, worker)
        assert claim is not None and claim.job_id == expected["id"]
        files = {
            entry["path"]: (root / entry["path"]).read_bytes() for entry in claim.engine["files"]
        }
        files.update(
            {
                "source/asset-snapshot.json": canonical_bytes(claim.snapshot),
                "metadata/expected-plans.json": canonical_bytes(
                    {"schemaVersion": "1.0", "cases": []}
                ),
                "validation.ts": b"export const validationOnly = true;",
            }
        )
        output = canonical_bytes(_bundle(claim.snapshot, claim.engine, files)), files
        verify_compiled_output(claim.snapshot, claim.engine, *output, connected=False)
        await _finalize(db, worker, claim, output, None)
        await _finalize(db, worker, claim, output, None)
        assert await _claim(db, worker) is None
    async with db.sessions() as session:
        receipts = list(await session.scalars(select(ValidationReceipt)))
        assert sorted((r.job_id, r.engine_version) for r in receipts) == sorted(
            [(job["id"], "0.1.0"), (new_job["id"], next_version)]
        )


def _settings(tmp_path, version="0.1.0"):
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
        database_url="mysql+asyncmy://unused@localhost/veriq_test",
        public_url="https://veriq.example",
        master_key="a" * 64,
        signing_key="b" * 64,
        approved_engine_inventory_path=str(inventory),
        server_compiler_release_dirs={version: str(tmp_path)},
        server_compiler_node_path=str(node),
        server_compiler_npm_cli_path=str(npm),
        server_compiler_tsx_path=str(tsx),
    )


@pytest.mark.asyncio
async def test_server_compile_loop_recovers_from_disconnected_database(tmp_path, monkeypatch):
    """模拟单次 MySQL 连接中断，引导常驻进程等待后继续领取，并确认同样故障使单次执行直接报告失败。"""
    stop = asyncio.Event()
    settings = _settings(tmp_path)
    db = Database(settings)
    calls = 0

    async def interrupted_claim(*_args, **_kwargs):
        """首次模拟数据库主动关闭连接，随后进入下一轮领取再发送停止信号，以确认是轮询恢复而不是退出。"""
        nonlocal calls
        calls += 1
        if calls == 1:
            raise OperationalError(None, None, RuntimeError(2006, "connection lost"))
        stop.set()
        return False

    monkeypatch.setattr(server_compilation, "compile_next", interrupted_claim)
    try:
        await asyncio.wait_for(server_compilation.serve_compiler(db, settings, stop, once=False), 5)
        assert calls == 2
        calls = 0
        stop.clear()
        with pytest.raises(OperationalError):
            await server_compilation.serve_compiler(db, settings, stop, once=True)
        assert calls == 1
    finally:
        await db.close()


async def test_compiler_observation_reports_queue_without_exposing_jobs_or_workspaces(
    queued_validation, site, caplog, monkeypatch
):
    """全局配额占满时，队列深度与最早等待仍可观测，公开 readiness 只携带本进程布尔能力。"""
    db, actor, settings, scope, _, first = queued_validation
    settings.compile_slots = 1
    admitted = await _claim(db, settings)
    assert admitted is not None and admitted.job_id == first["id"]
    async with db.sessions.begin() as session:
        await lock_installation(session)
        waiting_since = await database_time(session) - timedelta(seconds=65)
        with monkeypatch.context() as clock:
            clock.setattr(resource_service, "now", lambda: waiting_since)
            _, waiting = await _enqueue(session, actor, settings, scope, "waiting")

    client, _ = site
    assert "compiler" not in (await client.get("/health/ready")).json()["data"]["checks"]
    caplog.set_level(INFO, logger="veriq")
    async with server_compilation.embedded_compilers(db, settings):
        await _await_observation(caplog, lambda fields: fields.get("active") == 1)
        observation = _observations(caplog)[-1]
        assert observation["backlog"] == 1 and observation["oldest_wait_seconds"] >= 65
        assert observation["global_limit"] == 1 and observation["workers"] == 1
        assert observation["tools_ready"] and observation["releases_ready"]
        assert observation["workspace_limited"] == 1
        assert all(
            value not in str(observation)
            for value in (scope.workspace_id, first["id"], waiting["id"])
        )
        await _await_compiler_check(client, True)


async def test_idle_compiler_detects_broken_tool_and_recovers_without_new_validation(
    queued_validation, site, caplog, monkeypatch
):
    """作业输入损坏后应由编译器正常结案，空队列期间仍能检测本机工具与发行的故障，并在修复后恢复就绪。"""
    db, _, settings, _, _, job = queued_validation
    async with db.sessions.begin() as session:
        row = await session.get(Job, job["id"])
        row.manifest_hash = row.snapshot_hash
    client, _ = site
    monkeypatch.setattr(server_compilation, "_OBSERVE_INTERVAL", 0.25)
    caplog.set_level(INFO, logger="veriq")
    async with server_compilation.embedded_compilers(db, settings):
        await _await_observation(caplog, lambda fields: fields.get("backlog") == 0)
        async with db.sessions() as session:
            row = await session.get(Job, job["id"])
            assert row.server_compile_result["errorCode"] == "INVALID_COMPILED_SOURCE"
        await _await_compiler_check(client, True)
        tool = Path(settings.server_compiler_tsx_path)
        previous = tool.read_bytes()
        tool.unlink()
        await _await_observation(caplog, lambda fields: fields.get("tools_ready") is False)
        await _await_compiler_check(client, False)
        caplog.clear()
        tool.write_bytes(previous)
        await _await_observation(caplog, lambda fields: fields.get("tools_ready"))
        await _await_compiler_check(client, True)
        caplog.clear()
        release = Path(settings.server_compiler_release_dirs["0.1.0"]) / "engine/compiler.tgz"
        previous = release.read_bytes()
        release.write_bytes(b"damaged archive")
        await _await_observation(caplog, lambda fields: fields.get("releases_ready") is False)
        await _await_compiler_check(client, False)
        caplog.clear()
        release.write_bytes(previous)
        await _await_observation(caplog, lambda fields: fields.get("releases_ready"))
        await _await_compiler_check(client, True)


def _observations(caplog):
    """从同一进程的所有业务日志中选出编译器公开的结构化观测字段，避免把启动通知误判成一次健康采样。"""
    return [r.veriq_fields for r in caplog.records if r.msg == "compiler.health"]


async def _await_observation(caplog, predicate):
    """等待工作进程自行写出符合条件的观测事件，保留生产轮询生命周期以验证没有新任务时仍会刷新状态。"""
    async with asyncio.timeout(5):
        while not any(predicate(fields) for fields in _observations(caplog)):
            await asyncio.sleep(0.025)


async def _await_compiler_check(client, ready):
    """由真实 HTTP 响应判断编译能力何时转换，保留就绪缓存的正常行为以覆盖公开探针的实际读取路径。"""
    async with asyncio.timeout(5):
        while True:
            response = await client.get("/health/ready")
            if response.json()["data"]["checks"].get("compiler") == ready:
                if not ready:
                    assert response.status_code == 503
                return
            await asyncio.sleep(0.15)


async def test_tool_probe_survives_broken_link_and_rejects_wrong_node_major(tmp_path):
    """工具链接修复期间的环和不受支持的 Node 版本都应降级本次能力探测，后续修复可在同一进程检出。"""
    settings = _settings(tmp_path)
    node = Path(settings.server_compiler_node_path)
    node.unlink()
    node.symlink_to(node)
    assert not await server_compilation.compiler_tools_ready(settings)
    node.unlink()
    node.write_text("#!/bin/sh\nprintf 'v22.1.0\\n'\n")
    node.chmod(0o700)
    assert not await server_compilation.compiler_tools_ready(settings)
    node.write_text("#!/bin/sh\nprintf 'v24.0.3\\n'\n")
    assert await server_compilation.compiler_tools_ready(settings)


def test_rotating_release_link_does_not_terminate_idle_worker(tmp_path):
    """运维切换批准发行的目录链接时若出现暂时的环，领取和观测都应报告本机缺发行并能在修复后重探。"""
    settings = _settings(tmp_path)
    link = tmp_path / "current"
    link.symlink_to(link)
    settings.server_compiler_release_dirs["0.1.0"] = str(link)
    assert not server_compilation._local_engines(settings)
    link.unlink()
    link.symlink_to(tmp_path)
    assert "0.1.0" in server_compilation._local_engines(settings)


async def test_tool_permission_probe_leaves_service_event_loop_available(tmp_path, monkeypatch):
    """工具盘检查权限期间由事件循环释放阻塞的文件访问，验证慢挂载不会阻塞同一进程中的 HTTP 响应。"""
    settings = _settings(tmp_path)
    npm = Path(settings.server_compiler_npm_cli_path)
    loop = asyncio.get_running_loop()
    reading = asyncio.Event()
    release = Event()
    original = os.access

    def slow_access(path, mode, **kwargs):
        """模拟指定 npm 文件的慢权限读取，只有服务事件循环能够推进时才交还真实权限检查的结果。"""
        if path == npm and mode == os.R_OK:
            loop.call_soon_threadsafe(reading.set)
            if not release.wait(1):
                return False
        return original(path, mode, **kwargs)

    monkeypatch.setattr(os, "access", slow_access)
    probe = asyncio.create_task(server_compilation.compiler_tools_ready(settings))
    try:
        await asyncio.wait_for(reading.wait(), 3)
    finally:
        release.set()
    assert await probe

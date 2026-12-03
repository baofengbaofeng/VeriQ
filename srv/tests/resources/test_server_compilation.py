"""Server compilation results must correspond to the frozen snapshot, actual files, and approved inventory.

Tests cover observable rejection results of content-addressed validation.
"""

import asyncio
import json
import multiprocessing
import os
from concurrent.futures import ProcessPoolExecutor
from copy import deepcopy
from datetime import timedelta
from logging import INFO
from pathlib import Path
from threading import Event
from uuid import uuid4

import pytest
from django.db import OperationalError, connections
from django.db.models import F
from django.db.models.functions import Now
from compiler_fixture import (
    _ENGINE_IDENTITY,
    claim_in_worker,
    compiler_settings as _settings,
    descriptor,
)
from employee_fixture import login, workspace
from test_publish import CATALOG, create, queue
from srv.accounts.auth.role_policy import RolePolicy
from srv.core.contracts import canonical_bytes
from srv.config.installation import initialize
from srv.core.problem import Problem
from srv.execution.models import AttemptRow, CapacityPoolRow, JobRow
from srv.persistence.db import Database
from srv.persistence.django_orm import (
    database_utc,
    orm_alias,
    run_orm_connection,
    run_orm_transaction,
)
from srv.persistence.recovery import require_quiescent
from srv.resources.models import ResourceDraftRow, ValidationReceiptRow
from srv.resources.services.draft_commands_orm import create_resource_draft
from srv.resources.services.resource import SnapshotTarget
from srv.resources.services.validation_orm import (
    freeze_validation_draft,
    enqueue_resource_validation,
)
from srv.workspaces.models import MemberRow, WorkspaceRow
from srv.execution.services import server_compilation
from srv.execution.services.server_compilation import _claim, _finalize, verify_compiled_output


def _bundle(source, engine, files):
    """Generate test descriptors from the frozen source and actual file bytes.

    Check the file list with the formal output validator, and then assert the fence and receipt.
    """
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
    """Metadata, source, and approved release bytes generated from the same input must be accepted completely.

    Any visible file content change makes verification fail.
    """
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
    """Use the initialized site and native domain commands to register a real workspace, draft.

    First validation job for Workers to contend over.
    """
    _, db = site
    actor = await initialize(
        db.settings,
        {
            "installationSecret": "operator-secret",
            "email": "server-compiler@example.invalid",
            "displayName": "Administrator",
            "password": "Long password 123!",
        },
    )
    settings = _settings(tmp_path)
    alias = orm_alias(db.settings)

    def prepare():
        scope = _workspace(alias, actor, "compile")
        resource, job = _enqueue(alias, actor, settings, scope, "catalog")
        return scope, resource, job

    scope, resource, job = await run_orm_transaction(alias, prepare, lock_installation=True)
    return db, actor, settings, scope, resource, job


def _workspace(alias, actor, key):
    """Create an independent workspace and current owner relationship for the same employee.

    Test claims then pass through real resource and member authorization.
    """
    workspace_id = str(uuid4())
    stamped = f"USER:{actor}"
    WorkspaceRow.objects.using(alias).create(
        business_id=workspace_id,
        key=key,
        name=key,
        archived=False,
        role_policy=RolePolicy.load({}).storage(),
        created_at=database_utc(alias),
        created_by=stamped,
        updated_by=stamped,
    )
    MemberRow.objects.using(alias).create(
        workspace_id=workspace_id,
        user_id=actor,
        role="OWNER",
        status="ACTIVE",
        created_by=stamped,
        updated_by=stamped,
    )
    return workspace_id


def _enqueue(alias, actor, settings, workspace_id, key):
    """Use native draft and validation responsibilities to create frozen content, artifacts, and a job.

    Workers may not claim before the original installation-lock transaction commits.
    """
    resource, draft = create_resource_draft(
        alias,
        actor,
        workspace_id,
        {"key": key, "name": key.title(), "kind": CATALOG["kind"], "content": CATALOG},
        settings,
    )
    assert draft is not None
    job = _validate(alias, actor, settings, resource.business_id, draft)
    return {"id": resource.business_id}, job


def _validate(alias, actor, settings, resource_id, draft):
    """Bind the actual draft revision, supplied engine, and authorized employee through production freeze.

    Queue commands, returning the business identifier used by the interface.
    """
    target = SnapshotTarget(
        draft.workspace_id, resource_id, CATALOG["kind"], draft.revision, draft.document_json
    )
    snapshot = freeze_validation_draft(alias, settings, actor, target)
    job, created = enqueue_resource_validation(
        alias,
        actor,
        draft.workspace_id,
        resource_id,
        draft.revision,
        settings.validation_engine_version,
        snapshot,
        None,
    )
    assert created
    return {"id": job.business_id}


async def _expire_claim(alias, job_id):
    """Use the current database clock to simulate expiry of an occupied compilation fence.

    Keep the original compilation identity for the production Worker to decide takeover.
    """
    assert (
        await JobRow.objects.using(alias)
        .filter(business_id=job_id)
        .aupdate(
            server_compile_expires_at_value=Now() - timedelta(seconds=1),
        )
        == 1
    )


async def test_live_node_gets_first_claim_and_old_reservations_recover(
    queued_validation, site, monkeypatch
):
    """Setting local priority and post-commit wakeup through a real validation HTTP submission.

    After the waiter expires, another Worker can continue.
    """
    from srv.execution.services.local_compiler import LocalCompiler
    from srv.resources import resource_drf

    db, _, settings, scope, _, existing = queued_validation
    client, _ = site
    assert (await login(client, "server-compiler@example.invalid")).status_code == 200
    local = LocalCompiler(settings)
    db.local_compiler = local
    enqueue = resource_drf.enqueue_resource_validation

    def verify_in_transaction(*args, **kwargs):
        result = enqueue(*args, **kwargs)
        assert not local.wakeups[0].is_set()
        return result

    try:
        with monkeypatch.context() as observe:
            observe.setattr(resource_drf, "enqueue_resource_validation", verify_in_transaction)
            _, preferred = await queue(client, await create(client, scope, "local"))
        assert local.wakeups[0].is_set()
        claim = await _claim(db, settings, node_id=local.node_id)
        assert claim is not None and claim.job_id == preferred["id"]
        await _finalize(db, settings, claim, None, {"errorCode": "TEST_FINISHED"})
        recovery_scope = await workspace(client, "recovery")
        _, waiting = await queue(client, await create(client, recovery_scope, "waiting"))
        peer = await _claim(db, settings)
        assert peer is not None and peer.job_id == existing["id"]
        assert await _claim(db, settings) is None
        alias = orm_alias(db.settings)
        assert (
            await JobRow.objects.using(alias)
            .filter(business_id=waiting["id"])
            .aupdate(
                server_compile_preferred_until=Now() - timedelta(seconds=1),
            )
            == 1
        )
        recovered = await _claim(db, settings)
        assert recovered is not None and recovered.job_id == waiting["id"]
    finally:
        db.local_compiler = None


async def test_embedded_workers_use_multiple_slots_and_return_claims_on_shutdown(
    queued_validation, monkeypatch
):
    """Have two local slots claim validation jobs from different spaces simultaneously.

    After shutting down the service, verify both in-flight jobs return to the queue and their original
    claim identifiers are cleared.
    """
    db, actor, settings, _, _, first = queued_validation
    settings.server_compiler_workers = 2
    alias = orm_alias(db.settings)

    def queue_second():
        return _enqueue(alias, actor, settings, _workspace(alias, actor, "concurrent"), "another")

    _, second = await run_orm_transaction(alias, queue_second, lock_installation=True)
    both_started = asyncio.Event()
    pending = asyncio.Event()
    started = 0

    async def running_compile(*_args, **_kwargs):
        """Signal concurrent witnessing only after both claims enter the replacement compilation function.

        Then let the real lifecycle cancel them, avoiding dependence on fixed sleeps.
        """
        nonlocal started
        started += 1
        if started == 2:
            both_started.set()
        await pending.wait()

    monkeypatch.setattr(server_compilation, "compile_snapshot", running_compile)
    async with server_compilation.embedded_compilers(db, settings):
        await asyncio.wait_for(both_started.wait(), 5)
    jobs = JobRow.objects.using(alias).filter(business_id__in=[first["id"], second["id"]])
    rows = [job async for job in jobs]
    assert len(rows) == 2
    assert all(job.state == "QUEUED" and job.server_compilation_id is None for job in rows)


async def test_workers_bypass_saturated_workspace_and_share_global_quota(queued_validation):
    """Two processes first claim the earliest jobs from two different spaces, a third space waits for global capacity.

    A saturated device pool remains independent.
    """
    db, actor, settings, scope, _, first = queued_validation
    settings.database_url = db.settings.database_url
    alias = orm_alias(db.settings)

    def arrange():
        _, blocked = _enqueue(alias, actor, settings, scope, "another")
        _, second = _enqueue(alias, actor, settings, _workspace(alias, actor, "second"), "catalog")
        _, third = _enqueue(alias, actor, settings, _workspace(alias, actor, "third"), "catalog")
        CapacityPoolRow.objects.using(alias).create(key="00/global/browser", limit=4, used=4)
        return blocked, second, third

    blocked, second, third = await run_orm_transaction(alias, arrange, lock_installation=True)
    # A new process must still see the committed independent Worker occupancy after disconnecting; the
    # parent's installation lock ensures both claims contend concurrently.
    context = multiprocessing.get_context("spawn")
    receive, send = context.Pipe(duplex=False)
    barrier_held = asyncio.Event()
    allow_workers = Event()
    loop = asyncio.get_running_loop()

    def hold_installation():
        loop.call_soon_threadsafe(barrier_held.set)
        assert allow_workers.wait(35)

    with receive, send, ProcessPoolExecutor(max_workers=1, mp_context=context) as pool:
        barrier = asyncio.create_task(
            run_orm_transaction(alias, hold_installation, lock_installation=True)
        )
        try:
            await asyncio.wait_for(barrier_held.wait(), 5)
            remote = loop.run_in_executor(pool, claim_in_worker, settings, send)
            assert await asyncio.to_thread(receive.poll, 30) and receive.recv() != os.getpid()
            local = asyncio.create_task(_claim(db, settings))
        finally:
            allow_workers.set()
            await barrier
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
    pools = CapacityPoolRow.objects.using(alias).values_list("key", "used")
    assert [row async for row in pools] == [("00/global/browser", 4)]


async def test_inflight_legacy_fences_each_consume_capacity_until_expiry(queued_validation):
    """Before upgrade, one space may already have two valid fences; each must occupy global quota item by item.

    Other spaces are admitted after the first expires.
    """
    db, actor, settings, scope, _, first = queued_validation
    alias = orm_alias(db.settings)

    def arrange():
        _, sibling = _enqueue(alias, actor, settings, scope, "second")
        _, waiting = _enqueue(alias, actor, settings, _workspace(alias, actor, "next"), "catalog")
        expires = database_utc(alias) + timedelta(minutes=5)
        for job_id in (first["id"], sibling["id"]):
            assert (
                JobRow.objects.using(alias)
                .filter(business_id=job_id)
                .update(
                    state="RUNNING",
                    server_compilation_id_value=str(uuid4()),
                    has_server_compilation_id=True,
                    server_compile_expires_at_value=expires,
                    has_server_compile_expires_at=True,
                )
                == 1
            )
        return waiting

    waiting = await run_orm_transaction(alias, arrange, lock_installation=True)
    assert await _claim(db, settings) is None
    await _expire_claim(alias, first["id"])
    admitted = await _claim(db, settings)
    assert admitted is not None and admitted.job_id == waiting["id"]


async def test_one_slot_survives_return_expiry_and_late_replays(queued_validation):
    """Return and expired takeover change the fence.

    A process that returned or expired cannot release the single slot again, and a new job can be claimed only after the
    current fence completes.
    """
    db, actor, settings, _, _, first = queued_validation
    settings.compile_slots = 1
    alias = orm_alias(db.settings)

    def queue_other():
        return _enqueue(alias, actor, settings, _workspace(alias, actor, "other"), "catalog")

    _, waiting = await run_orm_transaction(alias, queue_other, lock_installation=True)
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

    await _expire_claim(alias, first["id"])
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
    """Claim the same job twice to verify an expired fence cannot submit results.

    Then revoke the requester's permission and check the current fence also cannot issue a receipt.
    """
    db, actor, settings, scope, _, job = queued_validation
    first = await _claim(db, settings)
    assert first is not None and first.job_id == job["id"]
    assert await _claim(db, settings) is None
    alias = orm_alias(db.settings)

    def assert_quiescent():
        require_quiescent(connections[alias])

    with pytest.raises(ValueError, match="ACTIVE_STATE_REQUIRES_RECONCILIATION"):
        await run_orm_connection(alias, assert_quiescent)
    await _expire_claim(alias, first.job_id)
    await run_orm_connection(alias, assert_quiescent)
    await _finalize(db, settings, first, None, {"errorCode": "STALE_RESULT"})

    # An expired claim cannot preemptively write ERROR; a new claim must obtain a new identity and reject
    # the supposed successful artifact carried by the old process.
    second = await _claim(db, settings)
    assert second is not None and second.compilation_id != first.compilation_id
    await _finalize(db, settings, first, (b"stale bundle", {}), None)
    assert (
        await MemberRow.objects.using(alias)
        .filter(workspace_id=scope, user_id=actor)
        .aupdate(role="VIEWER")
        == 1
    )
    await _finalize(db, settings, second, (b"claimed before permission change", {}), None)
    row = await JobRow.objects.using(alias).aget(business_id=first.job_id)
    assert row.server_compilation_id == second.compilation_id
    assert row.server_compile_expires_at is None
    assert (row.state, row.outcome) == ("FINISHED", "ERROR")
    assert row.server_compile_result == {"errorCode": "REQUESTER_REVOKED"}
    assert await AttemptRow.objects.using(alias).acount() == 0
    assert await ValidationReceiptRow.objects.using(alias).acount() == 0


@pytest.mark.parametrize("new_first", [True, False])
async def test_disjoint_workers_issue_one_receipt_per_engine(
    queued_validation, tmp_path, monkeypatch, new_first
):
    """Each of the two nodes has only one approved release; after swapping claim order.

    Verify that catalog invalidation and repeated submission do not break receipt uniqueness.
    """
    db, actor, settings, scope, resource, job = queued_validation
    # The other node has only the new release; polling must not consume the old job's fence, and after a new
    # job is added it should be able to pass the incompatible queue head.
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
    alias = orm_alias(db.settings)
    newer_settings.validation_engine_version = next_version

    def queue_new_version():
        row = JobRow.objects.using(alias).get(business_id=job["id"])
        assert (row.state, row.server_compilation_id) == ("QUEUED", None)
        draft = ResourceDraftRow.objects.using(alias).get(
            workspace_id=scope, resource_id=resource["id"]
        )
        return _validate(alias, actor, newer_settings, resource["id"], draft)

    new_job = await run_orm_transaction(alias, queue_new_version, lock_installation=True)
    # Keep the registered version number and directory name while replacing the actual release bytes; after
    # restoring approved bytes, the same task should become claimable again.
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
    row = await JobRow.objects.using(alias).aget(business_id=new_job["id"])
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
    receipts = ValidationReceiptRow.objects.using(alias).values_list("job_id", "engine_version")
    assert sorted([receipt async for receipt in receipts]) == sorted(
        [(job["id"], "0.1.0"), (new_job["id"], next_version)]
    )


@pytest.mark.asyncio
async def test_server_compile_loop_recovers_from_disconnected_database(tmp_path, monkeypatch):
    """Simulate a single MySQL connection interruption, causing the long-running process to wait.

    Then continue claiming, and confirm the same fault makes a single execution report failure directly.
    """
    stop = asyncio.Event()
    settings = _settings(tmp_path)
    db = Database(settings)
    calls = 0

    async def interrupted_claim(*_args, **_kwargs):
        """First simulate the database actively closing the connection.

        Then enter the next claim round before sending the stop signal, confirming it is polling recovery rather than
        exit.
        """
        nonlocal calls
        calls += 1
        if calls == 1:
            raise OperationalError(2006, "connection lost")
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
    queued_validation, site, caplog
):
    """When global quota is full, queue depth and the oldest wait are still observable.

    Public readiness carries only this process's boolean capabilities.
    """
    db, actor, settings, scope, _, first = queued_validation
    settings.compile_slots = 1
    admitted = await _claim(db, settings)
    assert admitted is not None and admitted.job_id == first["id"]
    alias = orm_alias(db.settings)

    def queue_waiting():
        _, waiting = _enqueue(alias, actor, settings, scope, "waiting")
        assert (
            JobRow.objects.using(alias)
            .filter(business_id=waiting["id"])
            .update(
                created_at=database_utc(alias) - timedelta(seconds=65),
            )
            == 1
        )
        return waiting

    waiting = await run_orm_transaction(alias, queue_waiting, lock_installation=True)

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
        assert all(value not in str(observation) for value in (scope, first["id"], waiting["id"]))
        await _await_compiler_check(client, True)


async def test_idle_compiler_detects_broken_tool_and_recovers_without_new_validation(
    queued_validation, site, caplog, monkeypatch
):
    """After job input is damaged, the compiler should close the case normally.

    During an empty queue it can still detect local tool and release faults and recover readiness after
    repair.
    """
    db, _, settings, _, _, job = queued_validation
    alias = orm_alias(db.settings)
    jobs = JobRow.objects.using(alias).filter(business_id=job["id"])
    assert await jobs.aupdate(manifest_hash=F("snapshot_hash")) == 1
    client, _ = site
    monkeypatch.setattr(server_compilation, "_OBSERVE_INTERVAL", 0.25)
    caplog.set_level(INFO, logger="veriq")
    async with server_compilation.embedded_compilers(db, settings):
        await _await_observation(caplog, lambda fields: fields.get("backlog") == 0)
        row = await jobs.aget()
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
    """Select the compiler's public structured observation fields from all business logs in the same process.

    Avoiding mistaking a startup notice for a health sample.
    """
    return [r.veriq_fields for r in caplog.records if r.msg == "compiler.health"]


async def _await_observation(caplog, predicate):
    """Wait for the worker process to write qualifying observation events itself.

    Retain the production polling lifecycle to verify state still refreshes without new jobs.
    """
    async with asyncio.timeout(5):
        while not any(predicate(fields) for fields in _observations(caplog)):
            await asyncio.sleep(0.025)


async def _await_compiler_check(client, ready):
    """Determine when compilation capability changes from the real HTTP response.

    Retain normal readiness-cache behavior to cover the public probe's actual read path.
    """
    async with asyncio.timeout(5):
        while True:
            response = await client.get("/health/ready")
            if response.json()["data"]["checks"].get("compiler") == ready:
                if not ready:
                    assert response.status_code == 503
                return
            await asyncio.sleep(0.15)


async def test_tool_probe_survives_broken_link_and_rejects_wrong_node_major(tmp_path):
    """A loop during tool-link repair and an unsupported Node version must both degrade this capability probe.

    A later repair can be detected in the same process.
    """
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
    """If a temporary loop appears while operations switches the approved-release directory link, claiming.

    Observation must both report a missing local release and re-probe after repair.
    """
    settings = _settings(tmp_path)
    link = tmp_path / "current"
    link.symlink_to(link)
    settings.server_compiler_release_dirs["0.1.0"] = str(link)
    assert not server_compilation._local_engines(settings)
    link.unlink()
    link.symlink_to(tmp_path)
    assert "0.1.0" in server_compilation._local_engines(settings)


async def test_tool_permission_probe_leaves_service_event_loop_available(tmp_path, monkeypatch):
    """Release blocking file access to the event loop while checking tool permissions.

    Verify a slow mount does not block HTTP responses in the same process.
    """
    settings = _settings(tmp_path)
    npm = Path(settings.server_compiler_npm_cli_path)
    loop = asyncio.get_running_loop()
    reading = asyncio.Event()
    release = Event()
    original = os.access

    def slow_access(path, mode, **kwargs):
        """Simulate a slow permission read for the specified npm file.

        Return the real permission-check result only when the service event loop can progress.
        """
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

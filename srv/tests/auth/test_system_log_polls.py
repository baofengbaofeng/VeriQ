"""Exercise independent poll holders, takeover, late results, cooldown and terminal cleanup."""

import asyncio
import json
import multiprocessing
from datetime import timedelta
from uuid import uuid4

import pytest
from django.db import DatabaseError
from execution_fixture import plan_fixture
from log_poll_fixture import observe_in_process

from srv.core.clock import now, stamp
from srv.execution.models import RunRow
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.quality import system_log_worker
from srv.quality.models import RunLogPollRow, RunSystemLogRow
from srv.quality.system_log_sources import SystemLogSource
from srv.quality.system_log_worker import _prune, observe_run


async def test_worker_fence_cooldown_and_takeover(site, tmp_path, monkeypatch):
    web, db, scope, _, plan = await plan_fixture(site)
    alias = orm_alias(db.settings)
    logfile = tmp_path.resolve() / "shared.jsonl"
    db.settings.quality_log_sources["logs"] = SystemLogSource(kind="LOCAL", address=str(logfile))
    root = f"/api/v1/workspaces/{scope}"
    configured = await web.put(
        root + "/quality/evidence-sources",
        json={
            "revision": 0,
            "sourceRepository": None,
            "knowledgeRepository": None,
            "logSourceKey": "logs",
        },
    )
    assert configured.status_code == 200, configured.text
    response = await web.post(
        root + f"/execution-plans/{plan['id']}/trigger",
        json={},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert response.status_code == 202, response.text
    run = response.json()["data"]["runId"]
    runs = RunRow.objects.using(alias).filter(workspace_id=scope, business_id=run)
    await runs.aupdate(state="RUNNING")
    polls = RunLogPollRow.objects.using(alias).filter(workspace_id=scope, run_id=run)
    logs = RunSystemLogRow.objects.using(alias).filter(workspace_id=scope, run_id=run)
    audits = AuditRow.objects.using(alias).filter(
        workspace_id=scope, target_id=run, action="run.system_logs.collected"
    )
    context = multiprocessing.get_context("spawn")
    children = []

    def event(message):
        logfile.write_text(
            json.dumps({"timestamp": stamp(now()), "veriqRunId": run, "message": message}) + "\n"
        )

    def node(name, *, before=True, after=True, renew=20):
        directory = tmp_path / name
        directory.mkdir()
        start, finish = context.Event(), context.Event()
        if before:
            start.set()
        if after:
            finish.set()
        process = context.Process(
            target=observe_in_process,
            args=(db.settings, scope, run, directory, start, finish, renew),
        )
        process.start()
        # Keep both named synchronization objects alive until spawned children unpickle them.
        children.append((process, start, finish))
        return process, finish

    async def barrier(process, flag):
        async with asyncio.timeout(30):
            while not (tmp_path / flag).exists():
                assert process.exitcode is None, process.exitcode
                await asyncio.sleep(0.02)

    async def joined(process):
        await asyncio.to_thread(process.join, 30)
        assert process.exitcode == 0

    try:
        event("healthy")
        a, release = node("a", after=False, renew=0.1)
        await barrier(a, "a/read")
        deadline = (await polls.aget()).lease_until
        async with asyncio.timeout(5):
            while (await polls.aget()).lease_until <= deadline:
                await asyncio.sleep(0.05)
        b, _ = node("b")
        await joined(b)
        assert not (tmp_path / "b/claimed").exists()
        release.set()
        await joined(a)
        assert await logs.acount() == await audits.acount() == 1

        # Kill a claimant before the external read. An active lease blocks a second reader.
        await polls.aupdate(next_due_at=now())
        dead, _ = node("dead", before=False)
        await barrier(dead, "dead/claimed")
        dead.kill()
        await asyncio.to_thread(dead.join, 10)
        await observe_run(alias, db.settings, scope, run)
        assert (await polls.aget()).lease_token
        assert not (tmp_path / "dead/read").exists()

        # A crash after reading also leaves only the lease. The successor may safely reread the source.
        await polls.aupdate(lease_until=now() - timedelta(seconds=1))
        event("crashed")
        crashed, _ = node("crashed", after=False)
        await barrier(crashed, "crashed/read")
        crashed.kill()
        await asyncio.to_thread(crashed.join, 10)
        assert not await logs.filter(message="crashed").aexists()

        # Freeze A after a real read, expire its MySQL deadline, then let B commit different bytes.
        await polls.aupdate(lease_until=now() - timedelta(seconds=1))
        event("late")
        late, finish = node("late", after=False, renew=120)
        await barrier(late, "late/read")
        await polls.aupdate(lease_until=now() - timedelta(seconds=1))
        event("successor")
        successor, _ = node("successor")
        await joined(successor)
        due = (await polls.aget()).next_due_at
        finish.set()
        await joined(late)
        assert (await polls.aget()).next_due_at == due
        assert {msg async for msg in logs.values_list("message", flat=True)} == {
            "healthy",
            "successor",
        }
        assert await audits.acount() == 2

        # An interrupted business commit rolls back its events, audit and release together.
        event("rolled back")
        await polls.aupdate(next_due_at=now())
        save = system_log_worker.save_collections

        def interrupted(*args, **kwargs):
            assert save(*args, **kwargs)["saved"] == 1
            raise DatabaseError("Synthetic database outage before commit")

        with monkeypatch.context() as patch:
            patch.setattr(system_log_worker, "save_collections", interrupted)
            with pytest.raises(DatabaseError):
                await observe_run(alias, db.settings, scope, run)
        assert await audits.acount() == 2 and not await logs.filter(message="rolled back").aexists()
        assert (await polls.aget()).has_lease
        await polls.aupdate(lease_until=now() - timedelta(seconds=1))

        # An unreadable source gets the same cooldown. Explicit employee collection still works.
        logfile.unlink()
        await polls.aupdate(next_due_at=now())
        await observe_run(alias, db.settings, scope, run)
        failed = await polls.aget()
        assert not failed.has_lease and failed.lease_token == "" and failed.next_due_at > now()
        event("manual")
        manual = await web.post(root + f"/runs/{run}/system-logs/collect", json={})
        assert manual.status_code == 200 and manual.json()["data"]["saved"] == 1
        await runs.aupdate(state="FINISHED")
        await run_orm_transaction(alias, lambda: _prune(alias, db.settings), lock_installation=True)
        assert not await polls.aexists()
        assert await logs.acount() == 3
    finally:
        for child, _, _ in children:
            if child.is_alive():
                child.kill()
            await asyncio.to_thread(child.join, 10)
            child.close()

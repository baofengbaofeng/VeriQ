"""Verify live configuration changes, renewal outages, and batch progress for background log collection."""

import asyncio
import json
import socket
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import timedelta
from uuid import uuid4

import pytest
from django.db import OperationalError, connections
from employee_fixture import client, new_member
from execution_fixture import plan_fixture

from httpx import AsyncClient

from srv.config.settings import Settings
from srv.core.clock import now, stamp
from srv.execution.models import RunRow
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.quality import system_logs, system_log_worker as worker
from srv.quality.models import RunLogPollRow, RunSystemLogRow
from srv.quality.system_log_worker import _BATCH


@dataclass
class PollEnvironment:
    """Create production HTTP inputs and inspect the worker on the same isolated installation."""

    web: AsyncClient
    settings: Settings
    alias: str
    workspace: str
    plan_id: str

    @property
    def root(self):
        """Use the workspace that owns the test execution plan and its log connections."""
        return f"/api/v1/workspaces/{self.workspace}"

    async def trigger(self):
        """Create a complete online execution and mark it active for automatic observation."""
        response = await self.web.post(
            self.root + f"/execution-plans/{self.plan_id}/trigger",
            headers={"Idempotency-Key": str(uuid4())},
            json={},
        )
        assert response.status_code == 202, response.text
        run = response.json()["data"]["runId"]
        rows = RunRow.objects.using(self.alias).filter(workspace_id=self.workspace, business_id=run)
        assert await rows.aupdate(state="RUNNING") == 1
        return run

    async def source(self, path):
        """Keep each source independently editable through its production workspace endpoint."""
        url = self.root + "/quality/evidence-connections"
        body = {
            "kind": "LOCAL",
            "enabled": True,
            "name": path.name,
            "settings": {"paths": [str(path)]},
        }
        response = await self.web.post(url, json=body)
        assert response.status_code == 201, response.text
        data = response.json()["data"]
        return url + "/" + data["id"], {**body, "revision": data["revision"]}

    async def observe(self, run):
        """Attempt one normal claim and collection under the real database lease."""
        await worker.observe_run(self.alias, self.settings, self.workspace, run)


@pytest.fixture(name="polling")
async def polling_fixture(site, tmp_path):
    """Each case gets a fresh workspace, execution plan, and approved local log root."""
    web, db, scope, _, plan = await plan_fixture(site)
    db.settings.quality_log_roots = [str(tmp_path.resolve())]
    return PollEnvironment(web, db.settings, orm_alias(db.settings), scope, plan["id"])


def _line(run, message):
    return json.dumps({"timestamp": stamp(now()), "veriqRunId": run, "message": message}) + "\n"


@asynccontextmanager
async def _after_source_reads(polling, run, monkeypatch, count):
    """Pause the worker after every actual source read, before it can store any returned events."""
    external = system_logs.collect_events
    all_read, resume = asyncio.Event(), asyncio.Event()
    completed = set()

    async def paused(settings, selection):
        records = await external(settings, selection)
        assert len(records) == 1
        completed.add(selection.source_key)
        if len(completed) == count:
            all_read.set()
        await resume.wait()
        return records

    monkeypatch.setattr(system_logs, "collect_events", paused)
    task = asyncio.create_task(polling.observe(run))
    try:
        await asyncio.wait_for(all_read.wait(), 10)
        yield
    finally:
        resume.set()
        await task


@pytest.mark.parametrize("change", ["disable", "archive"])
async def test_poll_rechecks_scope_after_reads(polling, tmp_path, monkeypatch, change):
    """A disabled source loses its pending results; archive also suppresses its healthy sibling."""
    run = await polling.trigger()
    paths = [tmp_path / "first.log", tmp_path / "second.log"]
    sources = []
    for path in paths:
        path.write_text(_line(run, path.name))
        sources.append(await polling.source(path))
    async with _after_source_reads(polling, run, monkeypatch, len(paths)):
        if change == "disable":
            url, body = sources[0]
            changed = await polling.web.put(url, json={**body, "enabled": False})
        else:
            changed = await polling.web.delete(polling.root)
        assert changed.status_code == 200, changed.text
    polls = await RunLogPollRow.objects.using(polling.alias).aget(
        workspace_id=polling.workspace, run_id=run
    )
    assert not polls.has_lease and polls.next_due_at > now()
    logs = RunSystemLogRow.objects.using(polling.alias).filter(
        workspace_id=polling.workspace, run_id=run
    )
    expected = ["second.log"] if change == "disable" else []
    assert [value async for value in logs.values_list("message", flat=True)] == expected
    audits = AuditRow.objects.using(polling.alias).filter(
        workspace_id=polling.workspace, target_id=run, action="run.system_logs.collected"
    )
    assert await audits.acount() == len(expected)


async def test_renewal_database_failure_cancels_outstanding_and_queued_reads(
    polling, tmp_path, monkeypatch
):
    """An unavailable database interrupts the four active reads before the queued fifth can start."""
    run = await polling.trigger()
    for index in range(5):
        await polling.source(tmp_path / f"{index}.log")
    started, stopped = set(), set()
    worker_alias = orm_alias(polling.settings, probe_timeout=1)
    monkeypatch.setattr(worker, "_RENEW_SECONDS", 0.05)
    with monkeypatch.context() as patch, socket.socket() as unavailable:
        # Reserve a loopback port without listening. Only the collector alias loses its MySQL connection.
        unavailable.bind(("127.0.0.1", 0))

        async def blocked(_settings, selection):
            started.add(selection.source_key)
            if len(started) == 4:
                patch.setitem(connections.databases[worker_alias], "HOST", "127.0.0.1")
                patch.setitem(
                    connections.databases[worker_alias], "PORT", unavailable.getsockname()[1]
                )
            try:
                await asyncio.Future()
            finally:
                stopped.add(selection.source_key)

        patch.setattr(system_logs, "collect_events", blocked)
        with pytest.raises(OperationalError) as outage:
            await asyncio.wait_for(
                worker.observe_run(worker_alias, polling.settings, polling.workspace, run), 10
            )
        assert outage.value.args[0] == 2003
    assert len(started) == 4 and stopped == started
    polls = RunLogPollRow.objects.using(polling.alias).filter(
        workspace_id=polling.workspace, run_id=run
    )
    original = await polls.aget()
    assert original.has_lease and original.lease_token
    assert not await RunSystemLogRow.objects.using(polling.alias).filter(run_id=run).aexists()
    assert (
        not await AuditRow.objects.using(polling.alias)
        .filter(target_id=run, action="run.system_logs.collected")
        .aexists()
    )

    # Once the database returns, only an expired lease permits recovery of the interrupted round.
    for index in range(5):
        (tmp_path / f"{index}.log").write_text(_line(run, f"Recovered {index}"))
    await polling.observe(run)
    assert (await polls.aget()).lease_token == original.lease_token
    await polls.aupdate(lease_until=now() - timedelta(seconds=1))
    await polling.observe(run)
    assert not (await polls.aget()).has_lease
    assert await RunSystemLogRow.objects.using(polling.alias).filter(run_id=run).acount() == 5


async def test_scan_observes_runs_beyond_one_batch(polling, tmp_path, monkeypatch):
    """All active runs are observed across page boundaries before the scan returns to the first one."""
    logfile = tmp_path / "shared.log"
    await polling.source(logfile)
    runs = [await polling.trigger() for _ in range(_BATCH + 1)]
    logfile.write_text("".join(_line(run, "Observed") for run in runs))
    real_observe = worker.observe_run
    finished = asyncio.Event()
    seen = []

    async def observe(*args):
        await real_observe(*args)
        seen.append(args[-1])
        if len(seen) == len(runs):
            finished.set()
            await asyncio.Future()

    monkeypatch.setattr(worker, "_POLL_SECONDS", 0.05)
    monkeypatch.setattr(worker, "observe_run", observe)
    task = asyncio.create_task(worker.serve_system_log_worker(polling.settings))
    try:
        await asyncio.wait_for(finished.wait(), 20)
        assert seen == runs
        events = RunSystemLogRow.objects.using(polling.alias).filter(workspace_id=polling.workspace)
        assert {run async for run in events.values_list("run_id", flat=True)} == set(runs)
        assert await events.acount() == len(runs)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_superseded_renewal_preserves_successor(polling, tmp_path, monkeypatch):
    run = await polling.trigger()
    path = tmp_path / "service.log"
    path.write_text(_line(run, "delayed"))
    await polling.source(path)
    polls = RunLogPollRow.objects.using(polling.alias).filter(
        workspace_id=polling.workspace, run_id=run
    )
    waiting = asyncio.Event()

    async def blocked(*args):
        waiting.set()
        await asyncio.Future()

    def take_over():
        polls.update(lease_until=now() - timedelta(seconds=1))
        assert worker._claim(polling.alias, polling.settings, polling.workspace, run)
        return polls.get()

    monkeypatch.setattr(system_logs, "collect_events", blocked)
    monkeypatch.setattr(worker, "_RENEW_SECONDS", 0.1)
    async with asyncio.TaskGroup() as group:
        original = group.create_task(polling.observe(run))
        await asyncio.wait_for(waiting.wait(), 10)
        successor = await run_orm_transaction(polling.alias, take_over, lock_installation=True)
        await asyncio.wait_for(original, 10)
    current = await polls.aget()
    assert current.has_lease and current.lease_token == successor.lease_token
    assert current.lease_until == successor.lease_until
    assert not await RunSystemLogRow.objects.using(polling.alias).filter(run_id=run).aexists()


async def test_manual_collection_during_worker_lease_rechecks_employee(
    polling, tmp_path, monkeypatch
):
    run = await polling.trigger()
    path = tmp_path / "service.log"
    path.write_text(_line(run, "shared event"))
    await polling.source(path)
    await new_member(polling.web, polling.workspace, role="ADMIN")
    url = polling.root + f"/runs/{run}/system-logs/collect"
    policy_url = polling.root + "/role-policy"
    completed = [asyncio.Event(), asyncio.Event()]
    release = [asyncio.Event(), asyncio.Event()]
    reader = system_logs.collect_events
    reads = 0

    async def paused(*args):
        nonlocal reads
        index = reads
        reads += 1
        events = await reader(*args)
        if index < len(completed):
            completed[index].set()
            await release[index].wait()
        return events

    monkeypatch.setattr(system_logs, "collect_events", paused)
    async with client(polling.web, "member@example.com") as employee, asyncio.TaskGroup() as group:
        group.create_task(polling.observe(run))
        await asyncio.wait_for(completed[0].wait(), 10)
        manual = group.create_task(employee.post(url, json={}))
        await asyncio.wait_for(completed[1].wait(), 10)
        policy = (await polling.web.get(policy_url)).json()["data"]
        policy["roles"]["ADMIN"].remove("execute")
        changed = await polling.web.put(
            policy_url, json={"version": policy["version"], "roles": policy["roles"]}
        )
        assert changed.status_code == 200, changed.text
        release[1].set()
        assert (await manual).status_code == 403
        logs = RunSystemLogRow.objects.using(polling.alias).filter(run_id=run)
        audits = AuditRow.objects.using(polling.alias).filter(
            target_id=run, action="run.system_logs.collected"
        )
        assert await logs.acount() == await audits.acount() == 0
        allowed = await polling.web.post(url, json={})
        assert allowed.status_code == 200 and allowed.json()["data"]["saved"] == 1
        release[0].set()
    assert reads == 3 and await logs.acount() == await audits.acount() == 1

"""Check replay, isolation, and background stop boundaries of test tracking.

Use real employee sessions and an independent database, and verify that run conclusions always come from the
test execution service.
"""

import asyncio
import json
import os
import sys
from types import SimpleNamespace
from uuid import uuid4

import pytest
from emulator import emulator
from test_agent_sessions import _create
from test_conversational_agent import conversation
from execution_fixture import plan_fixture
from employee_fixture import client, new_member, workspace

from srv.persistence.django_orm import orm_alias, run_orm_transaction


def _root(turns):
    return turns.removesuffix("/turns") + "/tasks"


@pytest.mark.parametrize("mode", ["AUTO", "MAIN", "SUBAGENT"])
async def test_turn_confirmation_delegates_without_holding_the_conversation(site, mode):
    """After one confirmation new turns can still be sent.

    Repeated confirmation creates no extra run or background task, and the background preference still
    follows the first reviewed request.
    """
    c, _, ws, _, plan = await plan_fixture(site)
    async with emulator() as model:
        turns, _, _ = await conversation(c, ws, model)
        model.output = {
            "reply": "Run smoke",
            "proposal": {
                "type": "TRIGGER_PLAN",
                "planId": plan["id"],
                "planRevision": 1,
            },
        }
        reply = await c.post(
            turns,
            json={
                "requestId": str(uuid4()),
                "text": "Run smoke",
                "delegationMode": mode,
            },
        )
        assert reply.is_success, reply.text
        turn_id = reply.json()["data"]["id"]
        assert reply.json()["data"]["delegationMode"] == mode
        override = await c.post(
            turns,
            json={
                "requestId": str(uuid4()),
                "text": "confirm run",
                "expectedProposalId": turn_id,
                "delegationMode": "MAIN",
            },
        )
        assert override.status_code == 400
        confirmed = await c.post(f"{turns}/{turn_id}/confirm")
        assert confirmed.is_success, confirmed.text
        run = confirmed.json()["data"]["receipt"]["runId"]
        assert (await c.post(f"{turns}/{turn_id}/confirm")).json()["data"] == confirmed.json()[
            "data"
        ]
        tasks = (await c.get(_root(turns))).json()["data"]["items"]
        if mode == "MAIN":
            assert tasks == []
        else:
            assert len(tasks) == 1
            assert tasks[0]["runId"] == run
            assert tasks[0]["mode"] == ("AUTO" if mode == "AUTO" else "MANUAL")
        model.output = {"reply": "The next plan can reuse your environment."}
        next_reply = await c.post(
            turns, json={"requestId": str(uuid4()), "text": "Discuss the next plan"}
        )
        assert next_reply.is_success and next_reply.json()["data"]["status"] == "COMPLETED"


async def test_manual_follow_replays_and_stop_leaves_run_intact(site, monkeypatch):
    """Replaying the same request creates only one tracking task.

    Other sessions and workspaces cannot read it, and stopping tracking does not cancel the real run.
    """
    from srv.agent import agent_task_drf
    from srv.agent.models import AgentTaskRow
    from srv.operations.models import AuditRow
    from srv.agent.services.agent_tasks import advance_tasks

    c, db, ws, _, plan = await plan_fixture(site)
    created = await c.post(
        f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}/trigger",
        headers={"Idempotency-Key": str(uuid4())},
        json={},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["data"]["runId"]
    session = await _create(c, ws, "Follow smoke")
    route = f"/api/v1/workspaces/{ws}/agent/sessions/{session['id']}/tasks"
    req = {"requestId": str(uuid4()), "runId": run_id}
    followed, repeated = await asyncio.gather(c.post(route, json=req), c.post(route, json=req))
    assert followed.is_success, followed.text
    task = followed.json()["data"]
    assert task["mode"] == "MANUAL"
    assert repeated.status_code == 200 and repeated.json()["data"] == task
    changed = await c.post(route, json={**req, "analyze": True})
    assert changed.status_code == 409 and changed.json()["code"] == "IDEMPOTENCY_CONFLICT"
    parallel = await c.post(route, json={**req, "requestId": str(uuid4())})
    assert parallel.status_code == 409
    assert parallel.json()["code"] == "AGENT_TASK_ALREADY_FOLLOWING"
    alias = orm_alias(db.settings)
    tasks = AgentTaskRow.objects.using(alias)
    row = await run_orm_transaction(alias, lambda: tasks.get(business_id=task["id"]))
    assert row.request_id == "request:" + req["requestId"]
    assert row.has_next_check_at and row.state == "QUEUED"
    other = await _create(c, ws, "Other session")
    other_tasks = f"{route.split('/sessions/')[0]}/sessions/{other['id']}/tasks"
    assert (await c.post(f"{other_tasks}/{task['id']}/stop")).status_code == 404
    async with client(c, "admin@example.com") as same_owner:
        assert (await same_owner.get(route)).json()["data"]["items"] == [task]
        query = {"page": 1, "size": 1, "runId": run_id}
        assert (await same_owner.get(route, params=query)).json()["data"]["items"] == [task]
        assert (await same_owner.get(route, params={**query, "runId": str(uuid4())})).json()[
            "data"
        ]["total"] == 0
        assert (await same_owner.get(other_tasks, params=query)).json()["data"]["total"] == 0
        assert (await same_owner.get(route, params={"runId": "invalid"})).status_code == 400
    foreign_workspace = await workspace(c, key="foreign-follow")
    assert (await c.get(route.replace(ws, foreign_workspace))).status_code == 404
    await new_member(c, ws, role="VIEWER")
    async with client(c, "member@example.com") as another_employee:
        assert (await another_employee.get(route)).status_code == 404
    assert await advance_tasks(db) == 1
    followed = await c.get(route)
    assert followed.json()["data"]["items"][0]["state"] == "FOLLOWING"
    run_route = f"/api/v1/workspaces/{ws}/runs/{run_id}/report"
    before = (await c.get(run_route)).json()["data"]["run"]["state"]
    bad_body = await c.post(f"{route}/{task['id']}/stop", json={})
    assert bad_body.status_code == 400

    def fail_audit(*args, **kwargs):
        raise RuntimeError("synthetic domain audit failure")

    with monkeypatch.context() as patch:
        patch.setattr(agent_task_drf, "record_workspace_audit", fail_audit)
        failed = await c.post(f"{route}/{task['id']}/stop")
    assert failed.status_code == 500
    assert (await c.get(route)).json()["data"]["items"][0]["state"] == "FOLLOWING"
    end = await c.post(f"{route}/{task['id']}/stop")
    assert end.json()["data"]["state"] == "STOPPED"
    assert (await c.post(f"{route}/{task['id']}/stop")).json()["data"] == end.json()["data"]
    assert (await c.get(run_route)).json()["data"]["run"]["state"] == before
    stopped, events = await run_orm_transaction(
        alias,
        lambda: (
            tasks.get(business_id=task["id"]),
            list(
                AuditRow.objects.using(alias).filter(
                    target_id=task["id"],
                    action__in=["agent.task_created", "agent.task_stopped"],
                )
            ),
        ),
    )
    assert stopped.state == "STOPPED" and not stopped.has_next_check_at
    assert sorted(event.action for event in events) == ["agent.task_created", "agent.task_stopped"]
    assert all(event.workspace_id == ws and event.actor_id for event in events)


async def test_background_worker_reads_real_cancelled_outcome_after_restart(site):
    """A real cancellation travels from the run service into the database.

    A reacquired background tracking task can complete only from that persisted state, and the existing run
    receipt and task identifier stay consistent.
    """
    from srv.agent.models import AgentTaskRow
    from srv.core.clock import now
    from srv.agent.services.agent_tasks import advance_tasks

    c, db, ws, _, plan = await plan_fixture(site)
    async with emulator() as model:
        turns, _, _ = await conversation(c, ws, model)
        model.output = {
            "reply": "Run smoke",
            "proposal": {
                "type": "TRIGGER_PLAN",
                "planId": plan["id"],
                "planRevision": 1,
                "delegateRun": True,
            },
        }
        proposed = await c.post(
            turns, json={"requestId": str(uuid4()), "text": "Run and track smoke"}
        )
        assert proposed.is_success, proposed.text
        confirmed = await c.post(f"{turns}/{proposed.json()['data']['id']}/confirm")
        assert confirmed.is_success, confirmed.text
    run_id = confirmed.json()["data"]["receipt"]["runId"]
    tasks = _root(turns)
    assert (await c.get(tasks)).json()["data"]["items"][0]["state"] == "QUEUED"
    worker = SimpleNamespace(settings=db.settings)
    assert sorted(await asyncio.gather(advance_tasks(worker), advance_tasks(worker))) == [0, 1]
    task = (await c.get(tasks)).json()["data"]["items"][0]
    assert task["state"] == "FOLLOWING"
    cancelled = await c.post(
        f"/api/v1/workspaces/{ws}/runs/{run_id}/cancel", json={"reason": "Stop the smoke test"}
    )
    assert cancelled.is_success, cancelled.text
    alias = orm_alias(db.settings)
    tasks_q = AgentTaskRow.objects.using(alias)
    await run_orm_transaction(
        alias,
        lambda: tasks_q.filter(business_id=task["id"]).update(next_check_at=now()),
        lock_installation=True,
    )
    assert await advance_tasks(db) == 1
    assert (await c.get(tasks)).json()["data"]["items"] == [
        {**task, "state": "COMPLETED", "outcome": "CANCELLED"},
    ]
    assert await advance_tasks(db) == 0
    audit = await c.get(f"/api/v1/workspaces/{ws}/audit", params={"q": "agent.task_worker"})
    assert audit.is_success, audit.text
    events = audit.json()["data"]["items"]
    assert {(event["action"], event["targetId"]) for event in events} == {
        ("agent.task_worker_following", task["id"]),
        ("agent.task_worker_completed", task["id"]),
    }
    pending = await c.post(
        tasks, json={"requestId": str(uuid4()), "runId": run_id, "analyze": True}
    )
    assert pending.is_success, pending.text
    orphan_id = pending.json()["data"]["id"]
    await run_orm_transaction(
        alias,
        lambda: tasks_q.filter(business_id=orphan_id).update(
            state="ANALYZING",
            next_check_at=now(),
            has_next_check_at=True,
        ),
        lock_installation=True,
    )
    assert await advance_tasks(db) == 1
    after = (await c.get(tasks)).json()["data"]["items"]
    assert next(item for item in after if item["id"] == orphan_id)["state"] == "FOLLOWING"


async def test_cli_and_delegated_worker_are_queryable_after_process_restart(site, tmp_path):
    """Read background tasks with an independent CLI process.

    Recheck run settlement and audit replay, readable only under the corresponding subject and verified query
    scope.
    """
    from srv.config.cli import secure_write
    from srv.operations.services.operation_audit import replay_operation_audit_batch
    from srv.agent.models import AgentSessionRow, AgentTaskRow
    from srv.operations.models import AuditRow
    from srv.core.clock import now
    from srv.agent.services.agent_tasks import advance_tasks

    c, db, ws, _, plan = await plan_fixture(site)
    configuration = tmp_path / "operator.json"
    rotated = (tmp_path / "private-rotation-marker.json").resolve()
    secure_write(
        configuration,
        json.dumps(
            {
                "database_url": db.settings.database_url.get_secret_value(),
                "public_url": str(c.base_url),
                "master_key": "a" * 64,
                "signing_key": "b" * 64,
                "environment": "development",
                "audit_spool_directory": str(tmp_path / "audit-spool"),
            }
        ),
    )
    environment = {key: value for key, value in os.environ.items() if not key.startswith("VERIQ_")}

    async def run_cli(*args, expected=0):
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            "srv.config.cli",
            "--config",
            str(configuration),
            *args,
            env=environment,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            async with asyncio.timeout(90):
                output, errors = await process.communicate()
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        assert process.returncode == expected, (args, errors.decode())
        assert rotated.name.encode() not in output + errors

    rotate = ("rotate-master-key", "--output", str(rotated), "--new-key-id")
    await run_cli(*rotate, "primary", expected=1)
    assert not rotated.exists()
    await run_cli(*rotate, "audit-test-key")
    assert rotated.is_file()

    created = await c.post(
        f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}/trigger",
        headers={"Idempotency-Key": str(uuid4())},
        json={},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["data"]["runId"]
    owned = await _create(c, ws, "Process followup")
    tasks = f"/api/v1/workspaces/{ws}/agent/sessions/{owned['id']}/tasks"
    followed = await c.post(tasks, json={"requestId": str(uuid4()), "runId": run_id})
    assert followed.is_success, followed.text
    task = followed.json()["data"]
    assert task["state"] == "QUEUED"
    await run_cli("agent-worker", "--once")
    assert (await c.get(tasks)).json()["data"]["items"] == [{**task, "state": "FOLLOWING"}]
    cancelled = await c.post(
        f"/api/v1/workspaces/{ws}/runs/{run_id}/cancel", json={"reason": "private-cancel-marker"}
    )
    assert cancelled.is_success, cancelled.text
    alias = orm_alias(db.settings)

    def make_follow_due():
        AgentTaskRow.objects.using(alias).filter(business_id=task["id"]).update(next_check_at=now())
        return AgentSessionRow.objects.using(alias).get(business_id=owned["id"]).user_id

    owner_id = await run_orm_transaction(alias, make_follow_due, lock_installation=True)
    await run_cli("agent-worker", "--once")
    assert await advance_tasks(db) == 0
    assert (await c.get(tasks)).json()["data"]["items"] == [
        {**task, "state": "COMPLETED", "outcome": "CANCELLED"},
    ]

    # Production serve starts local queue replay; this fixture starts ASGI directly and runs the same
    # persistence batch explicitly.
    assert await replay_operation_audit_batch(db) == 2
    assert await replay_operation_audit_batch(db) == 0
    operations = await c.get("/api/v1/admin/audit", params={"source": "cli"})
    assert operations.is_success, operations.text
    entries = operations.json()["data"]["items"]
    assert [(row["action"], row["outcome"]) for row in entries] == [
        ("cli.400.run.rotate-master-key", "failure"),
        ("cli.200.run.rotate-master-key", "success"),
        ("cli.200.run.agent-worker", "success"),
        ("cli.200.run.agent-worker", "success"),
    ]
    assert len({row["id"] for row in entries}) == 4
    assert all(row["actorId"] is None and row["workspaceId"] is None for row in entries)

    audit = await c.get(f"/api/v1/workspaces/{ws}/audit", params={"q": "agent.task_worker"})
    assert audit.is_success, audit.text
    events = audit.json()["data"]["items"]
    assert [event["action"] for event in events] == [
        "agent.task_worker_following",
        "agent.task_worker_completed",
    ]
    assert all(
        (event["actorId"], event["workspaceId"], event["targetId"], event["outcome"])
        == (owner_id, ws, task["id"], "success")
        for event in events
    )
    assert "private-cancel-marker" not in audit.text and rotated.name not in operations.text
    recorded = await run_orm_transaction(
        alias,
        lambda: dict(
            AuditRow.objects.using(alias)
            .filter(
                business_id__in=[entry["id"] for entry in (*entries, *events)],
            )
            .values_list("business_id", "created_by")
        ),
    )
    for entry in (*entries, *events):
        assert recorded[entry["id"]] == (
            "SYSTEM:AGENT_TASK_WORKER"
            if entry["source"] == "domain"
            else "SYSTEM:CLI_" + entry["action"].rsplit(".", 1)[1].upper().replace("-", "_")
        )


@pytest.mark.parametrize(("mode", "expected"), [("AUTO", []), ("SUBAGENT", ["MANUAL"])])
async def test_explicit_mode_can_override_the_model_delegate_decision(site, mode, expected):
    """The model choice applies only to automatic mode.

    When the employee explicitly selects a background task, the real run tracking receipt is still kept, and
    results continue under that task's ownership.
    """
    c, _, ws, _, plan = await plan_fixture(site)
    async with emulator() as model:
        turns, _, _ = await conversation(c, ws, model)
        model.output = {
            "reply": "Run smoke",
            "proposal": {
                "type": "TRIGGER_PLAN",
                "planId": plan["id"],
                "planRevision": 1,
                "delegateRun": False,
            },
        }
        response = await c.post(
            turns,
            json={
                "requestId": str(uuid4()),
                "text": "Launch smoke",
                "delegationMode": mode,
            },
        )
        assert response.is_success, response.text
        confirmed = await c.post(f"{turns}/{response.json()['data']['id']}/confirm")
        assert confirmed.is_success, confirmed.text
        assert [
            task["mode"] for task in (await c.get(_root(turns))).json()["data"]["items"]
        ] == expected


async def test_reviewed_proposal_without_delegation_choice_does_not_acquire_followup(site):
    """A stored proposal lacks the reviewed delegation choice.

    Continuing to confirm still creates the business run without changing the already reviewed approval
    content.
    """
    from srv.agent.models import AgentHistoryTurnRow

    c, db, ws, _, plan = await plan_fixture(site)
    async with emulator() as model:
        turns, _, _ = await conversation(c, ws, model)
        model.output = {
            "reply": "Run smoke",
            "proposal": {"type": "TRIGGER_PLAN", "planId": plan["id"], "planRevision": 1},
        }
        response = await c.post(turns, json={"requestId": str(uuid4()), "text": "Run smoke"})
        assert response.is_success, response.text
        turn_id = response.json()["data"]["id"]
    alias = orm_alias(db.settings)
    await run_orm_transaction(
        alias,
        lambda: (
            AgentHistoryTurnRow.objects.using(alias)
            .filter(business_id=turn_id)
            .update(
                delegation_mode="",
                has_delegation_mode=False,
            )
        ),
        lock_installation=True,
    )
    confirmed = await c.post(f"{turns}/{turn_id}/confirm")
    assert confirmed.is_success, confirmed.text
    assert "runId" in confirmed.json()["data"]["receipt"]
    assert (await c.get(_root(turns))).json()["data"]["items"] == []


async def test_revoked_viewer_cannot_continue_following_running_test(site):
    """After a viewer's membership is disabled, the next claim stops that private tracking.

    The original run continues to be read and managed by employees who still hold permission.
    """
    from srv.agent.models import AgentTaskRow
    from srv.agent.services.agent_tasks import advance_tasks

    owner, db, ws, _, plan = await plan_fixture(site)
    role = {"role": "VIEWER", "status": "DISABLED"}
    user_id = await new_member(owner, ws)
    started = await owner.post(
        f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}/trigger",
        headers={"Idempotency-Key": str(uuid4())},
        json={},
    )
    assert started.status_code == 202, started.text
    run_id = started.json()["data"]["runId"]
    async with client(owner, "member@example.com") as member:
        session = await _create(member, ws, "Follow smoke")
        tasks = f"/api/v1/workspaces/{ws}/agent/sessions/{session['id']}/tasks"
        posted = await member.post(tasks, json={"requestId": str(uuid4()), "runId": run_id})
        assert posted.is_success, posted.text
        task_id = posted.json()["data"]["id"]
        revoked = await owner.put(f"/api/v1/workspaces/{ws}/members/{user_id}", json=role)
        assert revoked.is_success, revoked.text
        assert (await member.get(tasks)).status_code == 403
        assert await advance_tasks(db) == 1
    alias = orm_alias(db.settings)
    failed = await run_orm_transaction(
        alias, lambda: AgentTaskRow.objects.using(alias).get(business_id=task_id)
    )
    assert (failed.state, failed.error_code) == ("FAILED", "AGENT_TASK_UNAVAILABLE")
    audit = await owner.get(
        f"/api/v1/workspaces/{ws}/audit", params={"source": "domain", "outcome": "failure"}
    )
    assert audit.is_success, audit.text
    assert [
        (event["actorId"], event["workspaceId"], event["targetId"], event["action"])
        for event in audit.json()["data"]["items"]
    ] == [(user_id, ws, task_id, "agent.task_worker_failed")]
    report = await owner.get(f"/api/v1/workspaces/{ws}/runs/{run_id}/report")
    assert report.json()["data"]["run"]["state"] == "QUEUED"

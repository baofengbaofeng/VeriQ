"""Check the evidence scope, budget settlement, and visibility after stop and revocation.

Use real runs, the database, and the provider protocol for background analysis.
"""

import asyncio
import json
from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from emulator import emulator
from employee_fixture import client, new_member
from test_conversational_agent import conversation
from execution_fixture import plan_fixture

from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction
from srv.core.problem import Problem
from srv.agent.services.agent_task_analysis import analyze_task
from srv.agent.services.agent_tasks import advance_tasks
from srv.config.settings import Settings


async def _claimed(site, model, *, claim=True):
    """Create a session and execution through authenticated endpoints and cancel the run.

    Then simulate a claim already committed by the scheduler, keeping the real receipt and provider
    configuration.
    """
    c, db, ws, _, plan = await plan_fixture(site)
    turns, _, config = await conversation(c, ws, model)
    task_id, run = await _follow_cancelled(c, ws, plan, turns)
    if claim:
        from srv.agent.models import AgentTaskRow

        alias = orm_alias(db.settings)

        def claim_task():
            AgentTaskRow.objects.using(alias).filter(business_id=task_id).update(
                state="ANALYZING",
                next_check_at=database_utc(alias) + timedelta(minutes=5),
                has_next_check_at=True,
            )

        await run_orm_transaction(alias, claim_task, lock_installation=True)
    return db, _worker_settings(db, c, model), task_id, run, config["apiKey"]


async def _analysis_state(db, task_id):
    """Check the task and its single billing row in one read transaction.

    Read the authoritative run outcome at the same time, keeping state consistent with the original execution
    identifier.
    """
    from srv.agent.models import AgentTaskRow
    from srv.ai.models import AiGenerationRow
    from srv.execution.models import RunRow

    alias = orm_alias(db.settings)

    def read():
        task = AgentTaskRow.objects.using(alias).get(business_id=task_id)
        usage = list(AiGenerationRow.objects.using(alias).all())
        run = RunRow.objects.using(alias).get(business_id=task.run_id)
        return task, usage, run

    return await run_orm_transaction(alias, read)


def _expire_report(alias, run_id):
    """Add an expiry marker to the exact case of the target run.

    Preserve the original provenance so the current retention period can be checked against the already
    settled advice.
    """
    from srv.execution.models import CaseExecutionRow

    case = CaseExecutionRow.objects.using(alias).get(run_id=run_id)
    case.provenance = {**case.provenance, "metadataExpiredAt": database_utc(alias).isoformat()}
    case.save(using=alias, update_fields=["provenance"])


async def _follow_cancelled(c, ws, plan, turns):
    """Track the employee-selected execution through the normal endpoint and record the cancellation reason.

    Preserve business identity and permission for later model and cost checks.
    """
    base = f"/api/v1/workspaces/{ws}"
    fired = await c.post(
        f"{base}/execution-plans/{plan['id']}/trigger",
        headers={"Idempotency-Key": str(uuid4())},
        json={},
    )
    assert fired.is_success, fired.text
    run = fired.json()["data"]["runId"]
    tasks = turns.removesuffix("/turns") + "/tasks"
    result = await c.post(tasks, json={"requestId": str(uuid4()), "runId": run, "analyze": True})
    assert result.is_success, result.text
    task_id = result.json()["data"]["id"]
    cancelled = await c.post(f"{base}/runs/{run}/cancel", json={"reason": "Cancelled by employee"})
    assert cancelled.is_success, cancelled.text
    return task_id, run


def _worker_settings(db, c, model):
    """Inject the same database and key configuration as the test site into the standalone worker.

    The deployment egress list allows only this test's loopback model service.
    """
    return Settings.model_validate(
        {
            "database_url": db.settings.database_url,
            "public_url": str(c.base_url).rstrip("/"),
            "master_key": "a" * 64,
            "signing_key": "b" * 64,
            "environment": "development",
            "ai_allowed_base_urls": [model.base_url],
        }
    )


@pytest.mark.parametrize(
    "change",
    [
        "none",
        "stop",
        "revoke",
        "endpoint",
        "revision",
        "expired",
        "retention",
        "ai_retention",
        "invalid",
    ],
)
async def test_paid_analysis_respects_authority_after_call_and_settles_usage(site, change):
    """Stop the real model request at the loopback endpoint.

    Check the reservation and permission changes in another transaction, then verify the late reply's
    visibility and known cost.
    """
    async with emulator() as model:
        db, settings, task_id, run_id, key = await _claimed(site, model)
        model.output = {
            "basis": f"Based on report {key}",
            "suggestions": ["Review case coverage."],
        }
        if change == "invalid":
            model.output["outcome"] = "PASSED"
        model.wait = True
        model.release.clear()
        worker = asyncio.create_task(analyze_task(db, settings, task_id))
        try:
            await asyncio.wait_for(model.started.wait(), timeout=10)
            await _change_during_call(site[0], db, settings, task_id, change)
            await analyze_task(db, settings, task_id)
        finally:
            model.release.set()
            await worker
        await analyze_task(db, settings, task_id)
        _assert_report_request(model.calls, run_id, key)
        task, usages, run = await _analysis_state(db, task_id)
        (usage,) = usages
        assert task.has_analysis_attempt_id and usage.business_id == task.analysis_attempt_id
        assert usage.has_cost_micros and usage.cost_micros == 160
        assert usage.data["inputTokens"] == 80 and usage.data["outputTokens"] == 40
        assert run.business_id == run_id and run.outcome == "CANCELLED"
        assert not task.has_next_check_at
        if change == "none":
            assert usage.status == "SUCCEEDED"
            assert task.analysis == {
                "basis": "Based on report [REDACTED]",
                "suggestions": ["Review case coverage."],
            }
            assert task.state == "COMPLETED" and task.error_code is None
            history = f"/api/v1/workspaces/{usage.workspace_id}/ai/generations"
            c, _ = site
            listed = await c.get(history, params={"period": "24H", "q": "failure_analysis"})
            assert listed.status_code == 200, listed.text
            (row,) = listed.json()["data"]["items"]
            assert row["taskId"] == task_id and row["purpose"] == "FAILURE_ANALYSIS"
            assert "context" not in row and "output" not in row and "actorId" not in row
            assert (await c.get(f"{history}/{usage.business_id}")).status_code == 404
            own_usage = (await c.get(f"{history}/usage", params={"period": "24H"})).json()["data"]
            assert sum(point["inputTokens"] for point in own_usage["points"]) == 80
            await new_member(c, usage.workspace_id)
            async with client(c, "member@example.com") as viewer:
                other = await viewer.get(history)
                assert other.status_code == 200 and other.json()["data"]["items"] == []
                other_usage = await viewer.get(f"{history}/usage", params={"period": "24H"})
                assert other_usage.status_code == 200
                assert not any(
                    point["inputTokens"] for point in other_usage.json()["data"]["points"]
                )
        else:
            assert task.analysis is None
            assert task.state == ("STOPPED" if change == "stop" else "COMPLETED")
            if change != "stop":
                assert task.error_code


async def _change_during_call(client, db, settings, task_id, change):
    """Change real permissions, retention markers, or task state while the provider waits.

    Settlement then verifies results against the original reservation in the database.
    """
    from django.db.models import F

    from srv.accounts.models import EmployeeRow
    from srv.agent.models import AgentSessionRow, AgentTaskRow
    from srv.ai.models import AiGenerationRow, AiProviderRow

    alias = orm_alias(db.settings)
    tasks = AgentTaskRow.objects.using(alias)
    usages = AiGenerationRow.objects.using(alias)

    def change_state():
        task = tasks.get(business_id=task_id)
        usage = usages.get(business_id=task.analysis_attempt_id)
        assert usage.status == "RUNNING" and not usage.has_cost_micros
        assert usage.purpose == "CONVERSATION"
        if change == "expired":
            tasks.filter(business_id=task_id).update(
                next_check_at=database_utc(alias) - timedelta(seconds=1)
            )
        if change == "revision":
            AiProviderRow.objects.using(alias).filter(business_id=usage.provider_id).update(
                revision=F("revision") + 1
            )
        if change == "revoke":
            employee = AgentSessionRow.objects.using(alias).get(business_id=task.session_id)
            EmployeeRow.objects.using(alias).filter(business_id=employee.user_id).update(
                disabled=True
            )
        if change == "ai_retention":
            usages.filter(business_id=usage.business_id).update(
                data={
                    "metadataExpiredAt": database_utc(alias).isoformat(),
                    "providerRevision": usage.data["providerRevision"],
                }
            )
        if change == "retention":
            _expire_report(alias, task.run_id)
        if change == "endpoint":
            settings.ai_allowed_base_urls.clear()
        return task, usage

    task, usage = await run_orm_transaction(alias, change_state, lock_installation=True)
    if change == "stop":
        root = f"/api/v1/workspaces/{usage.workspace_id}/agent/sessions"
        route = f"{root}/{task.session_id}/tasks"
        stopped = await client.post(f"{route}/{task_id}/stop")
        assert stopped.is_success, stopped.text
        pending = await run_orm_transaction(
            alias, lambda: usages.get(business_id=usage.business_id)
        )
        assert pending.status == "FAILED" and not pending.has_cost_micros


def _assert_report_request(calls, run_id, key):
    """Check the exact run identifier and diagnosis projection in the HTTP request the model actually receives.

    Exclude raw artifacts, keys, and any tool capability.
    """
    assert len(calls) == 1
    body = calls[0]["body"]
    assert "tools" not in body
    context = json.loads(body["messages"][1]["content"])["context"]
    assert context["runId"] == run_id and context["outcome"] == "CANCELLED"
    assert "diagnosis" in context and "artifacts" not in context and key not in json.dumps(context)


@pytest.mark.parametrize("when", ["before_reserve", "after_reserve"])
async def test_revoked_endpoint_before_dispatch_leaves_no_charge_or_analysis(
    site, monkeypatch, when
):
    """Revoke the real model address before the call starts.

    Still obtain the terminal state from the authoritative run, but do not reserve cost, send evidence, or
    save the generated conclusion.
    """
    async with emulator() as model:
        db, settings, task_id, run_id, _ = await _claimed(site, model)
        if when == "before_reserve":
            settings.ai_allowed_base_urls.clear()
        else:
            from srv.agent.services import task_analysis_orm

            reserve = task_analysis_orm.reserve_model_usage

            def revoke_after_reserve(*args, **kwargs):
                usage = reserve(*args, **kwargs)
                settings.ai_allowed_base_urls.clear()
                return usage

            monkeypatch.setattr(task_analysis_orm, "reserve_model_usage", revoke_after_reserve)
        await analyze_task(db, settings, task_id)
        assert not model.calls
        task, usages, run = await _analysis_state(db, task_id)
        assert task.state == "COMPLETED" and task.error_code == "AI_ENDPOINT_FORBIDDEN"
        assert task.analysis is None
        if when == "before_reserve":
            assert not task.has_analysis_attempt_id and usages == []
        else:
            (usage,) = usages
            assert usage.business_id == task.analysis_attempt_id
            assert usage.status == "FAILED" and usage.has_cost_micros and usage.cost_micros == 0
        assert run.business_id == run_id and run.outcome == "CANCELLED"


@pytest.mark.parametrize("malformed", [False, True])
async def test_finished_task_does_not_repeat_unknown_provider_charge(site, malformed):
    """When the provider received the request but cannot return usage, keep that budget.

    A work message that arrives again cannot produce a second request or a new conclusion.
    """
    async with emulator() as model:
        db, settings, task_id, run_id, _ = await _claimed(site, model, claim=False)
        if malformed:
            model.malformed_openai_choices = True
        else:
            model.status = 503
        assert await advance_tasks(db, settings) == 1
        await analyze_task(db, settings, task_id)
        assert len(model.calls) == 1
        task, usages, run = await _analysis_state(db, task_id)
        (usage,) = usages
        assert task.state == "COMPLETED" and task.error_code == "AI_PROVIDER_ERROR"
        assert task.analysis is None and usage.business_id == task.analysis_attempt_id
        assert usage.status == "FAILED" and not usage.has_cost_micros and usage.reserved_micros > 0
        assert run.business_id == run_id and run.outcome == "CANCELLED"


async def test_report_projection_holds_no_installation_lock_and_runs_once(site, monkeypatch):
    """Acquire the installation row lock in an independent transaction during the real report projection.

    Check that authorization and retention checks before the model returns do not rebuild the full report.
    """
    async with emulator() as model:
        db, settings, task_id, _, _ = await _claimed(site, model)
        model.output = {"basis": "Cancelled by the employee", "suggestions": []}
        from srv.reports.services.run_report_orm import RunReport

        reads = []
        loop = asyncio.get_running_loop()
        read = RunReport.full

        from srv.operations.models import InstallationRow

        alias = orm_alias(db.settings)

        async def assert_lock_available():
            assert await run_orm_transaction(
                alias,
                lambda: (
                    InstallationRow.objects.using(alias)
                    .select_for_update(skip_locked=True)
                    .get(singleton_key=1)
                ),
            )

        def observed(report, *args, **kwargs):
            asyncio.run_coroutine_threadsafe(assert_lock_available(), loop).result(timeout=5)
            reads.append(report.run.business_id)
            return read(report, *args, **kwargs)

        monkeypatch.setattr(RunReport, "full", observed)
        await analyze_task(SimpleNamespace(settings=db.settings), settings, task_id)
        task, _, _ = await _analysis_state(db, task_id)
        assert reads == [task.run_id] and task.analysis == model.output


async def test_completed_advice_hides_after_authoritative_report_expires(site):
    """An employee views settled analysis in the same session.

    After the formal report metadata retention expires, the real run result remains visible but the model
    suggestion can no longer be read.
    """
    async with emulator() as model:
        db, settings, task_id, run_id, _ = await _claimed(site, model)
        model.output = {"basis": "Employee cancellation", "suggestions": []}
        await analyze_task(db, settings, task_id)
        task, usages, _ = await _analysis_state(db, task_id)
        (usage,) = usages
        route = f"/api/v1/workspaces/{usage.workspace_id}/agent/sessions/{task.session_id}/tasks"
        first = await site[0].get(route)
        assert first.is_success, first.text
        assert first.json()["data"]["items"][0]["analysis"] == model.output
        alias = orm_alias(db.settings)
        await run_orm_transaction(
            alias, lambda: _expire_report(alias, run_id), lock_installation=True
        )
        second = await site[0].get(route)
        assert second.is_success, second.text
        row = second.json()["data"]["items"][0]
        assert (
            "analysis" not in row and row["state"] == "COMPLETED" and row["outcome"] == "CANCELLED"
        )
        assert len(model.calls) == 1


@pytest.mark.parametrize(
    "change", ["expired", "previous_claim", "during_projection", "during_failure"]
)
async def test_unreserved_worker_cannot_charge_or_complete_a_replaced_claim(
    site, monkeypatch, change
):
    """Before a persistent reservation, a work instance that timed out or was replaced can only give up.

    Even if the old projection fails, it cannot overwrite the new task's deadline or state.
    """
    async with emulator() as model:
        db, settings, task_id, _, _ = await _claimed(site, model)
        from srv.agent.models import AgentTaskRow

        alias = orm_alias(db.settings)
        tasks = AgentTaskRow.objects.using(alias).filter(business_id=task_id)

        def set_deadline():
            expected = tasks.get().next_check_at
            if change == "expired":
                expected = database_utc(alias) - timedelta(seconds=1)
                tasks.update(next_check_at=expected)
            elif change == "previous_claim":
                tasks.update(next_check_at=expected + timedelta(minutes=1))
            return expected

        expected = await run_orm_transaction(alias, set_deadline, lock_installation=True)
        if change.startswith("during_"):
            from srv.reports.services.run_report_orm import RunReport

            loop = asyncio.get_running_loop()
            project = RunReport.full

            async def replace_claim():
                await run_orm_transaction(
                    alias,
                    lambda: tasks.update(next_check_at=expected + timedelta(minutes=1)),
                    lock_installation=True,
                )

            def replace_during_read(report, *args, **kwargs):
                asyncio.run_coroutine_threadsafe(replace_claim(), loop).result(timeout=5)
                if change == "during_failure":
                    raise Problem(410, "REPORT_EXPIRED", "Old projection expired")
                return project(report, *args, **kwargs)

            monkeypatch.setattr(RunReport, "full", replace_during_read)
        await analyze_task(db, settings, task_id, expected_deadline=expected)
        assert not model.calls
        task, usages, _ = await _analysis_state(db, task_id)
        assert (
            task.state == "ANALYZING"
            and not task.has_analysis_attempt_id
            and task.error_code is None
        )
        assert task.has_next_check_at and task.next_check_at == (
            expected if change == "expired" else expected + timedelta(minutes=1)
        )
        assert usages == []

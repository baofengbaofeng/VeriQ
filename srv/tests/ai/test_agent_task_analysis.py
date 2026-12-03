"""使用真实运行、数据库和供应商协议检查后台分析的证据范围、预算结算以及停止和撤权后的可见性。"""

import asyncio
import json
from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from emulator import emulator
from test_conversational_agent import conversation
from execution_fixture import plan_fixture

from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction
from srv.core.problem import Problem
from srv.agent.services.agent_task_analysis import analyze_task
from srv.agent.services.agent_tasks import advance_tasks
from srv.config.settings import Settings


async def _claimed(site, model, *, claim=True):
    """从已认证接口创建会话和执行并取消运行，再模拟调度器已经提交的领取，保留真实回执和供应商配置。"""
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
    """在一个读事务中核对任务及其唯一计费行，同时读取权威运行结论，保持状态与原始执行编号一致。"""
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
    """为目标运行的确切用例添加到期标记，保留原有溯源内容以检查当前保留期能否遮蔽已结算建议。"""
    from srv.execution.models import CaseExecutionRow

    case = CaseExecutionRow.objects.using(alias).get(run_id=run_id)
    case.provenance = {**case.provenance, "metadataExpiredAt": database_utc(alias).isoformat()}
    case.save(using=alias, update_fields=["provenance"])


async def _follow_cancelled(c, ws, plan, turns):
    """通过正常接口跟踪员工选定的执行并记录取消原因，保留业务身份与权限供后续模型及费用检查使用。"""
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
    """给独立工作器注入与测试站点相同的数据库和密钥配置，部署出口清单仅允许本例的回环模型服务。"""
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
    """让真实模型请求停在回环端点，在另一事务中检查预留和权限变更，再验证迟到回复的可见性与已知费用。"""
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
        else:
            assert task.analysis is None
            assert task.state == ("STOPPED" if change == "stop" else "COMPLETED")
            if change != "stop":
                assert task.error_code


async def _change_during_call(client, db, settings, task_id, change):
    """在供应商等待期间变更真实权限、保留标记或任务状态，结算时再依据数据库中的原始预留核验结果。"""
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
    """按模型实际收到的 HTTP 请求检查精确运行标识和诊断投影，同时排除原始制品、密钥及任何工具能力。"""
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
    """在调用开始前收回真实模型地址时仍从权威运行取得终态，但不能预留费用、发送证据或保存生成的结论。"""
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
    """供应商已经收到请求但无法返回用量时保留该笔预算，重新到达的工作消息不能生成第二条请求或新的结论。"""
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
    """在真实报告投影期间通过独立事务取得安装行锁，检查模型返回前的授权和保留检查不会重复构建完整报告。"""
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
                lambda: InstallationRow.objects.using(alias)
                .select_for_update(skip_locked=True)
                .get(singleton_key=1),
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
    """员工在同一会话查看已结算分析，正式报告元数据留存到期后仍可看到真实运行结果而无法再次读取模型建议。"""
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
    """持久预留之前，已超时或被新领取取代的工作实例只能放弃；即使旧投影失败，也不能覆盖新任务的期限或状态。"""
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

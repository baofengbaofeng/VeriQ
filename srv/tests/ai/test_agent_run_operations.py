"""Test authorization boundaries for session repeat runs, cancellation, and report diagnosis.

Cover real domain transactions and scope limits applied before report facts reach the model.
"""

import asyncio
import json
from uuid import uuid4

import pytest
from emulator import emulator
from test_agent_configuration import _completion_delta, _tool_delta
from test_conversational_agent import conversation
from execution_fixture import plan_fixture
from employee_fixture import new_member, workspace

from srv.core.problem import Problem
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.agent.services import agent_run_operations as ops
from agent_fixture import native_agent_action


def test_diagnosis_limits_samples_but_counts_all_case_and_attempt_evidence():
    """Build a report exceeding the model output limit.

    Verify that all anomalies still enter the summary while uncontrolled text and unrelated sensitive
    content enter no output field.
    """

    def case(index):
        return {
            "id": str(uuid4()),
            "caseVersionId": str(uuid4()),
            "state": "FINISHED",
            "outcome": "FAILED" if index > 8 else "PASSED",
            "provenance": {"roleKey": "never-send"},
            "attempts": [
                {
                    "id": str(uuid4()),
                    "attemptNo": attempt_no,
                    "phase": "FINISHED",
                    "outcome": "FAILED" if index > 8 else "PASSED",
                    "lastSequence": 42,
                    "facts": {
                        "errorCode": "ASSERTION_FAILED" if index > 8 else "NEVER_SEND_SECRET",
                        "diagnostics": [{"message": "never-send"}],
                    },
                }
                for attempt_no in (1, 2, 3)
            ],
        }

    cases = [case(index) for index in range(14)]
    report = {
        "run": {
            "id": str(uuid4()),
            "source": "CONNECTED_LOCAL",
            "triggerKind": "MANUAL",
            "state": "FINISHED",
            "outcome": "FAILED",
            "reasonCode": "never-send",
        },
        "statistics": {
            "caseCount": 14,
            "firstPassCount": 9,
            "retryPassCount": 0,
            "infrastructureErrorCount": 0,
        },
        "gateAtExecution": {"passed": False, "reasons": ["RUN_NOT_PASSED"]},
        "gateNow": {"passed": False, "reasons": ["RUN_NOT_PASSED"]},
        "cases": cases,
    }
    result = ops.project_run_report(report, diagnose=True)
    assert result["statistics"] == report["statistics"]
    assert result["diagnosis"]["outcomeCounts"] == {"PASSED": 9, "FAILED": 5}
    assert result["diagnosis"]["attemptErrorCounts"] == {"ASSERTION_FAILED": 15}
    assert result["cases"][0]["caseExecutionId"] == cases[9]["id"]
    assert len(result["cases"]) == 8 and result["omittedCases"] == 6
    assert [a["attemptNo"] for a in result["cases"][0]["attempts"]] == [2, 3]
    assert result["cases"][0]["attemptCount"] == 3
    assert result["cases"][0]["attempts"][0]["lastSequence"] == 42
    assert "never-send" not in json.dumps(result).lower() and "NEVER_SEND" not in json.dumps(result)
    for chinese in (True, False):
        rendered = ops.format_run_report(result, chinese=chinese)
        assert report["run"]["id"] in rendered and "ASSERTION_FAILED" in rendered
        assert cases[9]["id"] in rendered and cases[9]["attempts"][-1]["id"] in rendered
        assert cases[9]["attempts"][0]["id"] not in rendered
        assert cases[8]["id"] not in rendered and "never-send" not in rendered.lower()
        assert len(rendered) <= 6000


async def test_reviewed_run_repeats_frozen_published_selection_and_rechecks_authority(site):
    """Use real published cases and devices to create the first run.

    Confirm independent idempotency of cancellation and repeated execution, and reject stale proposals
    after resources are archived and permissions revoked.
    """
    c, db, workspace_id, _, plan = await plan_fixture(site)
    user_id = (await c.get("/api/v1/account")).json()["data"]["id"]
    selection = {
        k: plan[k]
        for k in ("suiteVersionId", "environmentVersionId", "roleKeys", "runtimeIds", "browsers")
    }
    selection["variables"] = {"opaque": "private-baseline"}
    response = await c.post(
        f"/api/v1/workspaces/{workspace_id}/runs",
        json=selection,
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert response.status_code == 202, response.text
    original = response.json()["data"]["id"]
    context = {"runs": [{"runId": original}]}
    peer_id = await new_member(c, workspace_id, "repeat-peer@example.test", "EXECUTOR")
    cancel = {"type": "CANCEL_RUN", "sourceRunId": original}
    repeat = {"type": "RERUN_RUN", "sourceRunId": original}
    from srv.accounts.models import EmployeeRow
    from srv.agent.models import AgentHistoryTurnRow
    from srv.agent.services.agent_proposals_orm import run_operation_proposal
    from srv.agent.services.agent_tools import _run_report
    from srv.agent.services.tool_contract import ToolExecution
    from srv.execution.models import CaseExecutionRow, RunRow
    from srv.resources.models import ResourceRow, ResourceVersionRow
    from srv.workspaces.models import MemberRow
    from srv.workspaces.services.access_orm import authorize_workspace_member

    async_call = await native_agent_action(c, db, workspace_id, user_id, db.settings)

    def check_operations(call):
        alias = call.alias
        user = call.employee
        scope = call.workspace

        def prepare(value, offered=context, employee=user, workspace=scope):
            return run_operation_proposal(alias, workspace, employee, value, offered)

        runs = RunRow.objects.using(alias)
        cases = CaseExecutionRow.objects.using(alias)
        versions = ResourceVersionRow.objects.using(alias)
        resources = ResourceRow.objects.using(alias)
        report = _run_report(
            ToolExecution(alias, scope, user, context, db.settings, set()),
            {"runId": original},
            diagnose=True,
        )
        assert report["runId"] == original and report["statistics"]["caseCount"] == 1
        with pytest.raises(Problem) as unoffered:
            prepare(cancel, {"runs": []})
        assert unoffered.value.code == "AGENT_RUN_REFERENCE_REQUIRED"
        reviewed = prepare(cancel)
        assert runs.get(business_id=original).state == "QUEUED"
        with pytest.raises(Problem) as pending:
            prepare(repeat)
        assert pending.value.code == "AGENT_RUN_NOT_REPEATABLE"
        receipt = call.run_operation(str(uuid4()), reviewed)
        assert receipt == {"type": "CANCEL_RUN", "runId": original}
        assert runs.get(business_id=original).state == "FINISHED"
        peer = EmployeeRow.objects.using(alias).get(business_id=peer_id)
        peer_scope = authorize_workspace_member(alias, peer_id, workspace_id)
        assert prepare(cancel, employee=peer, workspace=peer_scope) == reviewed
        with pytest.raises(Problem) as private_source:
            prepare(repeat, employee=peer, workspace=peer_scope)
        assert private_source.value.code == "AGENT_RUN_NOT_REPEATABLE"
        ready = prepare(repeat)
        assert set(ready) == {"type", "sourceRunId", "sourceSnapshotHash"}
        assert "private-baseline" not in json.dumps(ready)
        with pytest.raises(Problem) as stale:
            call.run_operation(str(uuid4()), {**ready, "sourceSnapshotHash": "0" * 64})
        assert stale.value.code == "AGENT_RUN_CHANGED"
        key = str(uuid4())
        new = call.run_operation(key, ready)
        assert new["type"] == "RERUN_RUN" and new["sourceRunId"] == original
        assert new["runId"] != original
        assert call.run_operation(key, ready) == new
        assert runs.filter(workspace_id=workspace_id).count() == 2
        target = cases.get(run_id=new["runId"])
        source = cases.get(run_id=original)
        assert target.published_case_version_id == source.published_case_version_id
        source_rows = runs.filter(business_id=original)
        original_hash = source_rows.get().request_hash
        source_rows.update(request_hash="1" * 64)
        with pytest.raises(Problem) as invalid_request:
            prepare(repeat)
        assert invalid_request.value.code == "AGENT_RUN_NOT_REPEATABLE"
        source_rows.update(request_hash=original_hash)
        case_version = versions.get(business_id=source.published_case_version_id)
        case_resource = resources.filter(business_id=case_version.resource_id)
        case_resource.update(status="ARCHIVED")
        with pytest.raises(Problem) as excluded_case:
            call.run_operation(str(uuid4()), ready)
        assert excluded_case.value.code == "RESOURCE_ARCHIVED"
        case_resource.update(status="PUBLISHED")
        version = versions.get(business_id=plan["suiteVersionId"])
        resources.filter(business_id=version.resource_id).update(status="ARCHIVED")
        with pytest.raises(Problem) as archived:
            call.run_operation(str(uuid4()), ready)
        assert archived.value.code == "RESOURCE_ARCHIVED"
        return reviewed

    reviewed = await async_call(check_operations)
    alias = orm_alias(db.settings)
    member = MemberRow.objects.using(alias).filter(workspace_id=workspace_id, user_id=user_id)
    await run_orm_transaction(alias, lambda: member.update(role="VIEWER"), lock_installation=True)
    reviewed_turn = AgentHistoryTurnRow(
        business_id=str(uuid4()), status="COMPLETED", proposal=reviewed
    )
    with pytest.raises(Problem) as forbidden:
        await async_call(lambda call: call.apply(reviewed_turn))
    assert forbidden.value.status == 403
    await run_orm_transaction(
        alias, lambda: member.update(status="REVOKED"), lock_installation=True
    )
    route = f"/api/v1/workspaces/{workspace_id}/runs/{original}/report"
    assert (await c.get(route)).status_code == 403


async def test_streamed_diagnosis_cancel_and_repeat_require_review_and_share_replay_receipts(site):
    """View authorized evidence, cancel, and rerun through the real provider protocol and streaming HTTP path.

    The double confirmation shares receipts, and source variables never reach the model.
    """
    c, db, workspace_id, _, plan = await plan_fixture(site)
    selection = {
        k: plan[k]
        for k in ("suiteVersionId", "environmentVersionId", "roleKeys", "runtimeIds", "browsers")
    }
    selection["variables"] = {"opaque": "private-source-never-send"}
    created = await c.post(
        f"/api/v1/workspaces/{workspace_id}/runs",
        json=selection,
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert created.status_code == 202, created.text
    original = created.json()["data"]["id"]
    async with emulator() as model:
        path, _, _ = await conversation(c, workspace_id, model)
        for operation in ("CANCEL_RUN", "RERUN_RUN"):
            draft = {"type": operation, "sourceRunId": original}
            model.stream_responses[:] = [
                [_tool_delta("diagnose_run_v1", {"runId": original}, "diagnosis")],
                [_tool_delta("prepare_run_operation_v1", {"proposal": draft}, "review")],
                [_completion_delta({"content": "Review this run operation."}, "stop")],
            ]
            streamed = await c.post(
                f"{path}/stream",
                json={"requestId": str(uuid4()), "text": f"{operation} for run {original}"},
            )
            assert streamed.is_success, streamed.text
            lines = streamed.text.splitlines()
            done = json.loads(lines[lines.index("event: done") + 1].removeprefix("data: "))
            assert done["status"] == "COMPLETED", done
            assert [(step["name"], step["status"]) for step in done["steps"]] == [
                ("diagnose_run_v1", "SUCCEEDED"),
                ("prepare_run_operation_v1", "SUCCEEDED"),
            ]
            evidence = json.loads(
                next(
                    m["content"]
                    for m in model.calls[-2]["body"]["messages"]
                    if m.get("role") == "tool" and m.get("tool_call_id") == "diagnosis"
                )
            )
            assert evidence["runId"] == original and evidence["statistics"]["caseCount"] == 1
            assert len(evidence["cases"]) == 1
            if operation == "RERUN_RUN":
                assert evidence["reasonCode"] == "USER_CANCELLED"
            assert done["proposal"] == {
                **draft,
                "sourceSnapshotHash": created.json()["data"]["snapshotHash"],
            }
            from srv.execution.models import RunRow

            alias = orm_alias(db.settings)
            scoped_runs = RunRow.objects.using(alias).filter(workspace_id=workspace_id)
            states = await run_orm_transaction(
                alias, lambda: list(scoped_runs.values_list("state", flat=True))
            )
            assert states == ["QUEUED" if operation == "CANCEL_RUN" else "FINISHED"]
            confirmed = await asyncio.gather(
                *(c.post(f"{path}/{done['id']}/confirm") for _ in range(2))
            )
            assert all(response.is_success for response in confirmed), [
                response.text for response in confirmed
            ]
            receipts = [response.json()["data"]["receipt"] for response in confirmed]
            assert receipts[0] == receipts[1]
            if operation == "CANCEL_RUN":
                assert receipts[0] == {"type": operation, "runId": original}
            else:
                assert receipts[0]["sourceRunId"] == original and receipts[0]["runId"] != original
        model.stream_responses[:] = [
            [_tool_delta("get_run_report_v1", {"runId": original}, "details")],
            [_completion_delta({"content": "Invented provider conclusion."}, "stop")],
        ]
        streamed = await c.post(
            f"{path}/stream",
            json={
                "requestId": str(uuid4()),
                "text": f"Diagnose the detailed run report for {original}",
            },
        )
        assert streamed.is_success, streamed.text
        lines = streamed.text.splitlines()
        diagnosed = json.loads(lines[lines.index("event: done") + 1].removeprefix("data: "))
        assert diagnosed["relatedRunId"] == original
        assert evidence["cases"][0]["caseExecutionId"] in diagnosed["reply"]
        assert "USER_CANCELLED" in diagnosed["reply"]
        assert "Invented provider conclusion" not in diagnosed["reply"]
        assert "private-source-never-send" not in json.dumps(model.calls)
        analysis = "取消原因已记录，但缺少复测结果，建议先核对同版本用例的后续证据。"
        model.stream_responses[:] = [
            [_tool_delta("get_run_report_v1", {"runId": original}, "details")],
            [_completion_delta({"content": analysis}, "stop")],
        ]
        analyzed = await c.post(
            f"{path}/stream",
            json={
                "requestId": str(uuid4()),
                "domain": "EXECUTION_REPORT",
                "runId": original,
                "text": "读取报告和失败证据，说明尚不能判断的原因，并给出排查建议。",
            },
        )
        assert analyzed.is_success, analyzed.text
        lines = analyzed.text.splitlines()
        done = json.loads(lines[lines.index("event: done") + 1].removeprefix("data: "))
        assert done["reply"] == analysis
        assert done["relatedRunId"] == original
        history = (await c.get(path)).json()["data"]["items"]
        assert next(turn for turn in history if turn["id"] == done["id"])["reply"] == analysis
    states = await run_orm_transaction(
        alias, lambda: list(scoped_runs.values_list("state", flat=True))
    )
    assert sorted(states) == ["FINISHED", "QUEUED"]


async def test_plan_run_preserves_trigger_admission_and_foreign_scope_hides_target(site):
    """Persist a run through the real plan trigger and complete it.

    Cross-workspace reads and cancellations are rejected, and the same workspace cannot turn a plan run
    into a manual request that bypasses admission rules.
    """
    c, db, workspace_id, _, plan = await plan_fixture(site)
    other = await workspace(c, "other-run-scope")
    result = await c.post(
        f"/api/v1/workspaces/{workspace_id}/execution-plans/{plan['id']}/trigger",
        json={"buildSha": "build-42"},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert result.status_code == 202, result.text
    run_id = result.json()["data"]["runId"]
    user_id = (await c.get("/api/v1/account")).json()["data"]["id"]
    context = {"runs": [{"runId": run_id}]}
    from srv.agent.services.agent_proposals_orm import run_operation_proposal
    from srv.execution.models import RunRow

    original_call = await native_agent_action(c, db, workspace_id, user_id, db.settings)
    foreign_call = await native_agent_action(c, db, other, user_id, db.settings)
    cancel = {"type": "CANCEL_RUN", "sourceRunId": run_id}

    def prepare(call, value):
        return run_operation_proposal(call.alias, call.workspace, call.employee, value, context)

    with pytest.raises(Problem) as foreign:
        await foreign_call(prepare, cancel)
    assert (foreign.value.status, foreign.value.code) == (404, "RUN_NOT_FOUND")
    reviewed = await original_call(prepare, cancel)
    await original_call(lambda call: call.run_operation(str(uuid4()), reviewed))
    with pytest.raises(Problem) as plan_origin:
        await original_call(prepare, {"type": "RERUN_RUN", "sourceRunId": run_id})
    assert plan_origin.value.code == "AGENT_RUN_NOT_REPEATABLE"
    alias = orm_alias(db.settings)
    assert (
        await run_orm_transaction(
            alias, lambda: RunRow.objects.using(alias).filter(workspace_id=workspace_id).count()
        )
        == 1
    )

"""Verify bounded model tool projections against their authorized MySQL domains."""

from datetime import timedelta
from hashlib import sha256
import json
from uuid import uuid4

import pytest
from employee_fixture import workspace
from execution_fixture import plan_fixture

from srv.accounts.auth.authorization import Permission
from srv.accounts.models import EmployeeRow
from srv.agent.services.agent_response_policy import agent_response_schema
from srv.agent.services.domain_evidence import domain_evidence_tools
from srv.agent.services.tool_contract import ToolExecution
from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.execution.models import CaseExecutionRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.quality.models import RunSystemLogRow
from srv.workspaces.models import WorkspaceEvidenceSourceRow
from srv.workspaces.services.access_orm import authorize_workspace_member


def test_evidence_tool_arguments_accept_only_exact_business_references():
    plans, verify, repository, evidence, diagnostics = domain_evidence_tools(
        agent_response_schema()["$defs"]
    )
    plans.validate_arguments({})
    target = {"attemptId": str(uuid4()), "connectionId": str(uuid4()), "object": "orders"}
    with pytest.raises(Problem):
        verify.validate_arguments(target)
    verify.validate_arguments({**target, "connectionRevision": 1})
    with pytest.raises(Problem):
        verify.validate_arguments({"sql": "select 1"})
    assert repository.permission is Permission.MANAGE_WORKSPACE
    repository.validate_arguments(
        {"repositoryId": str(uuid4()), "path": "src/test.py", "startLine": 5}
    )
    assert evidence.permission is diagnostics.permission is Permission.VIEW
    evidence.validate_arguments({"defectId": str(uuid4())})
    diagnostics.validate_arguments({"runId": str(uuid4()), "kind": "RETRY_RECOVERY"})
    for tool, args in (
        (evidence, {"defectId": str(uuid4()), "url": "https://example.invalid"}),
        (diagnostics, {"runId": str(uuid4()), "page": 2}),
        (diagnostics, {"runId": str(uuid4()), "kind": "ERROR"}),
        (diagnostics, {"runId": "not-a-run-id"}),
    ):
        with pytest.raises(Problem) as invalid:
            tool.validate_arguments(args)
        assert invalid.value.code == "AGENT_TOOL_ARGUMENTS_INVALID"


async def test_domain_evidence_reuses_scoped_defect_logs_and_run_retention(site):
    web, db, workspace_id, _, plan = await plan_fixture(site)
    foreign_id = await workspace(web, "other-agent-evidence")
    root = f"/api/v1/workspaces/{workspace_id}"
    triggered = await web.post(
        root + f"/execution-plans/{plan['id']}/trigger",
        headers={"Idempotency-Key": str(uuid4())},
        json={},
    )
    assert triggered.status_code == 202, triggered.text
    run_id = triggered.json()["data"]["runId"]
    employee_id = (await web.get("/api/v1/account")).json()["data"]["id"]
    alias = orm_alias(db.settings)
    case = await CaseExecutionRow.objects.using(alias).aget(
        workspace_id=workspace_id, run_id=run_id
    )
    await (
        CaseExecutionRow.objects.using(alias)
        .filter(pk=case.pk)
        .aupdate(state="FINISHED", has_outcome=True, outcome_value="FAILED")
    )
    reported = await web.post(
        root + "/test-defects",
        json={
            "requestId": str(uuid4()),
            "caseExecutionId": case.business_id,
            "title": "Checkout failure",
            "description": "The service returned an error",
        },
    )
    assert reported.status_code == 200, reported.text
    defect_id = reported.json()["data"]["id"]
    actor = "SYSTEM:FIXTURE"
    await WorkspaceEvidenceSourceRow.objects.using(alias).acreate(
        workspace_id=workspace_id,
        source_repository_url="https://private-source.example.invalid/repository",
        source_repository_ref="private-ref",
        created_by=actor,
        updated_by=actor,
    )
    current = now()
    provider_key = "synthetic-agent-provider-key"
    records = []
    for index, text in enumerate(
        (
            "expired canary",
            "older canary",
            "transfer blocked",
            "gateway timeout",
            f"payment failed from https://collector.example.invalid/path Bearer raw-test-secret {provider_key} "
            + "x" * 600,
        )
    ):
        records.append(
            RunSystemLogRow(
                business_id=str(uuid4()),
                workspace_id=workspace_id,
                run_id=run_id,
                source_key="private-log-source",
                event_at=current + timedelta(microseconds=index),
                event_hash=sha256(text.encode()).hexdigest(),
                level="ERROR",
                service="checkout",
                message=text,
                created_by=actor,
                updated_by=actor,
                created_at=(
                    current - timedelta(days=db.settings.metadata_retention_days + 1)
                    if index == 0
                    else current
                ),
            )
        )
    await RunSystemLogRow.objects.using(alias).abulk_create(records)

    *_, evidence, diagnostics = domain_evidence_tools(agent_response_schema()["$defs"])

    async def read(tool, arguments, scope=workspace_id):
        tool.validate_arguments(arguments)

        def execute():
            authorized = authorize_workspace_member(alias, employee_id, scope, tool.permission)
            employee = EmployeeRow.objects.using(alias).get(business_id=employee_id)
            return tool.handler(
                ToolExecution(alias, authorized, employee, {}, db.settings, {provider_key}),
                arguments,
            )

        return await run_orm_transaction(alias, execute)

    result = await read(evidence, {"defectId": defect_id})
    assert result["defectId"] == defect_id and result["runId"] == run_id
    assert result["logCount"] == 4 and len(result["systemLogs"]) == 3
    assert [row["id"] for row in result["systemLogs"]] == [
        record.business_id for record in reversed(records[2:])
    ]
    assert len(result["systemLogs"][0]["message"]) == 512
    assert "INSPECT_CORRELATED_LOGS" in result["suggestedActions"]
    serialized = json.dumps(result)
    for private in (
        "expired canary",
        "older canary",
        "collector.example",
        "private-source",
        "private-ref",
        "private-log-source",
        "raw-test-secret",
        provider_key,
    ):
        assert private not in serialized

    diagnostic = await read(diagnostics, {"runId": run_id.upper()})
    assert diagnostic == {"runId": run_id, "kind": "FAILURE", "items": [], "total": 0}
    for tool, argument, error in (
        (evidence, {"defectId": defect_id}, "TEST_DEFECT_NOT_FOUND"),
        (diagnostics, {"runId": run_id}, "RUN_NOT_FOUND"),
    ):
        with pytest.raises(Problem) as missing:
            await read(tool, argument, foreign_id)
        assert missing.value.code == error
    await (
        CaseExecutionRow.objects.using(alias)
        .filter(pk=case.pk)
        .aupdate(provenance={**case.provenance, "metadataExpiredAt": stamp(now())})
    )
    with pytest.raises(Problem) as expired:
        await read(diagnostics, {"runId": run_id})
    assert expired.value.code == "REPORT_EXPIRED"


async def test_managed_git_analysis_uses_workspace_secret_and_pins_followup_reads(
    site, monkeypatch
):
    """Recheck two exact source reads through the paid turn and keep secrets outside the provider."""
    from emulator import emulator
    from employee_fixture import setup, login
    from test_agent_configuration import _completion_delta, _tool_delta
    from test_conversational_agent import conversation

    web, db = site
    assert (await setup(web)).status_code == 201
    assert (await login(web)).status_code == 200
    scope = await workspace(web, "agent-managed-git")
    db.settings.quality_evidence_https_origins = ["https://git.example"]
    base = f"/api/v1/workspaces/{scope}/quality/evidence-connections"
    registered = await web.post(
        base,
        json={
            "name": "Monorepo",
            "kind": "GIT",
            "enabled": True,
            "settings": {
                "url": "https://git.example/code.git",
                "branch": "main",
                "role": "SOURCE",
                "auth": "HTTPS_TOKEN",
            },
            "secret": "fixture-repository-token",
        },
    )
    assert registered.status_code == 201, registered.text
    identifier = registered.json()["data"]["id"]
    reads = []
    commit = "a" * 40

    async def checkout(config, secret, *, directory, path, start_line, expected_commit, **_policy):
        assert secret == "fixture-repository-token"
        assert config["branch"] == "main" and directory.parts[-2:] == (scope, identifier)
        reads.append((path, start_line, expected_commit))
        return {
            "commit": commit,
            "files": ["src/example.py"],
            "path": path,
            "startLine": start_line,
            "endLine": start_line,
            "excerpt": "authorized file evidence fixture-repository-token",
        }

    monkeypatch.setattr("srv.quality.repository_checkout.inspect_repository", checkout)
    async with emulator() as model:
        path, _, _ = await conversation(web, scope, model)
        tool = "read_repository_evidence_v1"
        model.stream_responses[:] = [
            [_tool_delta(tool, {"repositoryId": identifier, "path": "src/example.py"}, "first")],
            [
                _tool_delta(
                    tool,
                    {"repositoryId": identifier, "path": "src/example.py", "startLine": 5},
                    "next",
                )
            ],
            [_completion_delta({"content": "Evidence at example.py line 5."}, "stop")],
        ]
        response = await web.post(
            path + "/stream",
            json={
                "text": "Use Git to inspect src/example.py for this defect",
                "domain": "DEFECT_REPAIR",
                "requestId": str(uuid4()),
            },
        )
        assert response.status_code == 200, response.text
        lines = response.text.splitlines()
        done = json.loads(lines[lines.index("event: done") + 1].removeprefix("data: "))
        assert done["status"] == "COMPLETED" and [step["status"] for step in done["steps"]] == [
            "SUCCEEDED",
            "SUCCEEDED",
        ]
        assert reads == [("src/example.py", 1, None), ("src/example.py", 5, commit)]
        contents = json.dumps(model.calls)
        assert "authorized file evidence" in contents and "fixture-repository-token" not in contents

        model.stream_responses[:] = [
            [_completion_delta({"content": "Review by evidence only."}, "stop")]
        ]
        no_git = await web.post(
            path + "/stream",
            json={
                "text": "Analyze the defect",
                "domain": "DEFECT_REPAIR",
                "requestId": str(uuid4()),
            },
        )
        assert no_git.status_code == 200
        assert tool not in json.dumps(model.calls[-1]["body"]["tools"])


async def test_agent_verifies_selected_database_plan_and_hides_withdrawn_history(site, monkeypatch):
    from emulator import emulator
    from execution_fixture import CAPABILITIES
    from test_agent_configuration import _completion_delta, _tool_delta
    from test_conversational_agent import conversation

    from srv.quality import database_reader
    from srv.resources.models import ResourceVersionRow

    web, db, scope, runtime, plan = await plan_fixture(site)
    root = f"/api/v1/workspaces/{scope}"
    version = await ResourceVersionRow.objects.using(orm_alias(db.settings)).aget(
        business_id=plan["environmentVersionId"], workspace_id=scope
    )
    db.settings.quality_evidence_database_targets = ["MYSQL://127.0.0.1:3306/orders"]
    form = {
        "name": "Order events",
        "kind": "DATABASE",
        "enabled": True,
        "secret": "test-only-password",
        "settings": {
            "engine": "MYSQL",
            "host": "127.0.0.1",
            "port": 3306,
            "database": "orders",
            "username": "reader",
            "environmentId": version.resource_id,
            "allowExploration": True,
            "objects": [{"name": "orders", "key": "run_id", "fields": ["state"]}],
            "rules": [{"name": "paid", "object": "orders", "field": "state", "expected": "paid"}],
        },
    }
    url = root + "/quality/evidence-connections"
    connected = await web.post(url, json=form)
    assert connected.status_code == 201, connected.text
    source = connected.json()["data"]["id"]
    run = await web.post(
        root + f"/execution-plans/{plan['id']}/trigger",
        json={},
        headers={"Idempotency-Key": str(uuid4())},
    )
    run_id = run.json()["data"]["runId"]
    claim = await web.post(
        "/api/v1/runtime/jobs/claim",
        json={
            "runnerId": runtime["runnerId"],
            "clientRequestId": str(uuid4()),
            "availableSlots": 1,
            "capabilities": CAPABILITIES,
        },
        headers={"Authorization": "Bearer " + runtime["deviceToken"]},
    )
    attempt = claim.json()["data"]["attemptId"]
    reads = []

    async def observe(_settings, _config, secret, obj, key, fields):
        assert secret == "test-only-password"
        reads.append((obj, key, fields))
        return {"rows": [{"state": "pending"}], "truncated": False}

    monkeypatch.setattr(database_reader, "read_database_evidence", observe)
    async with emulator() as model:
        turns, _, _ = await conversation(web, scope, model)
        assert not reads
        model.stream_responses[:] = [
            [_tool_delta("list_database_evidence_plans_v1", {}, "plans")],
            [
                _tool_delta(
                    "verify_database_evidence_v2",
                    {
                        "connectionRevision": 1,
                        "connectionId": source,
                        "attemptId": attempt,
                        "object": "orders",
                        "rule": "paid",
                    },
                    "verify",
                )
            ],
            [
                _completion_delta(
                    {"content": "Order state differs from the configured expectation."}, "stop"
                )
            ],
        ]
        intent = {"text": "Analyze this order failure", "runId": run_id, "requestId": str(uuid4())}
        response = await web.post(turns + "/stream", json=intent)
        lines = response.text.splitlines()
        assert "event: done" in lines, response.text
        turn = json.loads(lines[lines.index("event: done") + 1].removeprefix("data: "))
        assert turn["status"] == "COMPLETED" and [s["status"] for s in turn["steps"]] == [
            "SUCCEEDED",
            "SUCCEEDED",
        ], turn
        assert len(reads) == 1 and reads[0][:2] == ("orders", run_id)
        messages = json.dumps(model.calls)
        assert "INCONSISTENT" in messages and "test-only-password" not in messages
        assert (await web.get(turns + "/" + turn["id"])).status_code == 200
        assert (await web.post(turns + "/stream", json=intent)).status_code == 200 and len(
            reads
        ) == 1
        form.pop("secret")
        updated = await web.put(url + "/" + source, json={**form, "revision": 1, "enabled": False})
        assert updated.status_code == 200, updated.text
        assert (await web.get(turns + "/" + turn["id"])).status_code == 404
        replay = await web.post(turns + "/stream", json=intent)
        assert "DATABASE_EVIDENCE_WITHDRAWN" in replay.text and "event: done" not in replay.text
        assert turn["reply"] not in replay.text and len(reads) == 1

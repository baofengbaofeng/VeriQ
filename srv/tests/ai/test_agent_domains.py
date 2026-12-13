"""Verify the domain router routes explicit inputs and limits the model context."""

import asyncio
import json
from uuid import uuid4

import pytest
import test_employee_oauth_http
from emulator import emulator
from employee_fixture import client, login, new_member, setup, workspace
from execution_fixture import plan_fixture
from test_agent_attachments import _stream_events
from test_agent_reasoning_gateway import _claude_events
from test_agent_sessions import _create
from test_conversational_agent import conversation
from test_mcp_execution_queries import mcp_queries

from srv.agent.services.agent_domains import (
    Domain,
    domain_context,
    requests_repository_evidence,
    route_domains,
)
from srv.ai.models import AiGenerationRow
from srv.persistence.django_orm import orm_alias

oauth_fixture = test_employee_oauth_http.oauth_fixture


def test_explicit_git_request_enables_repository_evidence():
    assert requests_repository_evidence("Use Git to inspect receipt.js for this defect")
    assert not requests_repository_evidence("Check the legitimate failure result")


def test_explicit_domain_and_authorized_source_route_without_ambiguity():
    assert route_domains({"text": "Read the report", "domain": "TEST_DESIGN"}) == (
        Domain.TEST_DESIGN,
    )
    assert route_domains({"text": "The selected source", "requirementDocumentId": "document"}) == (
        Domain.TEST_DESIGN,
    )
    assert route_domains({"text": "继续", "runId": "run", "defectId": "defect"}) == (
        Domain.EXECUTION_REPORT,
        Domain.DEFECT_REPAIR,
    )
    assert route_domains({"text": "Analyze the failed report and suggest a defect fix."}) == (
        Domain.EXECUTION_REPORT,
        Domain.DEFECT_REPAIR,
    )
    assert route_domains({"text": "Hello"}) == (Domain.GENERAL,)
    assert route_domains({"text": "Review the requirements", "defectId": "defect"}) == (
        Domain.DEFECT_REPAIR,
    )
    assert route_domains(
        {"text": "Repair the failed run", "requirementDocumentId": "document"}
    ) == (Domain.TEST_DESIGN,)


def test_execution_specialist_receives_only_relevant_context_and_bounded_handoff():
    context = {
        "request": "Why did the run fail?",
        "history": [],
        "runs": [{"runId": "run"}],
        "assets": ["suite"],
        "requirementDocument": {"source": "no"},
        "defect": {"source": "no"},
    }
    result = domain_context(Domain.EXECUTION_REPORT, context, {"runId": "run", "outcome": "FAILED"})
    assert result["runs"] == context["runs"]
    assert result["handoff"] == {"runId": "run", "outcome": "FAILED"}
    assert "requirementDocument" not in result and "defect" not in result


async def test_specialist_progress_is_scoped_to_the_live_turn(site):
    web, _ = site
    await setup(web)
    await login(web)
    scope = await workspace(web, "live-specialists")
    async with emulator() as model:
        path, _, _ = await conversation(web, scope, model)
        for _ in range(2):
            model.stream_responses.append(_stream_events("OPENAI_COMPATIBLE"))
        body = {
            "text": "Analyze the failed report and recommend a defect repair",
            "requestId": str(uuid4()),
        }
        response = await web.post(path + "/stream", json=body)
        assert response.status_code == 200, response.text
        lines = response.text.splitlines()
        frames = [
            (line[7:], json.loads(lines[index + 1][6:]))
            for index, line in enumerate(lines)
            if line.startswith("event: ")
        ]
        assert frames[0][0] == "start" and frames[-1][0] == "done"
        assert frames[-1][1]["status"] == "COMPLETED"
        assert [data for event, data in frames if event == "specialist"] == [
            {"domain": domain, "status": status}
            for domain in ("EXECUTION_REPORT", "DEFECT_REPAIR")
            for status in ("RUNNING", "SUCCEEDED")
        ]
        replay = await web.post(path + "/stream", json=body)
        assert "event: specialist" not in replay.text and frames[0][1]["id"] in replay.text
        assert len(model.calls) == 2


@pytest.mark.parametrize("adapter", ["OPENAI_COMPATIBLE", "ANTHROPIC"])
async def test_routed_turn_uses_one_budgeted_conversation_across_domains(site, adapter):
    web, db = site
    await setup(web)
    await login(web)
    scope = await workspace(web, "routed-agent")
    async with emulator() as model:
        path, _, _ = await conversation(web, scope, model, adapter=adapter)
        for _ in range(2):
            model.stream_responses.append(_stream_events(adapter))
        body = {
            "text": "Analyze the failed report and recommend a defect repair",
            "requestId": str(uuid4()),
            "domain": "AUTO",
        }
        reply = await web.post(path, json=body)
        assert reply.status_code == 200, reply.text
        data = reply.json()["data"]
        assert data["status"] == "COMPLETED", data
        assert data["routing"]["domains"] == ["EXECUTION_REPORT", "DEFECT_REPAIR"]
        assert data["reply"] == "Diagram received"
        assert len(model.calls) == 2
        definitions = [
            {entry.get("function", entry)["name"] for entry in call["body"]["tools"]}
            for call in model.calls
        ]
        assert "get_execution_diagnostics_v1" in definitions[0]
        assert "get_defect_repair_evidence_v1" not in definitions[0]
        assert "get_defect_repair_evidence_v1" in definitions[1]
        assert "prepare_execution_action_v1" not in definitions[1]
        replay = await web.post(path, json=body)
        assert replay.json()["data"]["id"] == data["id"] and len(model.calls) == 2
        charge = await AiGenerationRow.objects.using(orm_alias(db.settings)).aget(
            workspace_id=scope
        )
        if adapter == "ANTHROPIC":
            assert charge.has_cost_micros
            assert (charge.data["inputTokens"], charge.data["outputTokens"]) == (160, 80)
        else:
            assert not charge.has_cost_micros and charge.reserved_micros > 0
        changed = await web.post(path, json={**body, "domain": "TEST_DESIGN"})
        assert changed.status_code == 409 and changed.json()["code"] == "IDEMPOTENCY_CONFLICT"
        confirm = await web.post(f"{path}/{data['id']}/confirm")
        assert confirm.status_code == 409 and confirm.json()["code"] == "AGENT_NO_PROPOSAL"


async def test_mcp_uses_the_same_private_agent_session_and_signals_web_confirmation(
    oauth_deployment, site
):
    web, db, scope, _, plan = await plan_fixture(site)
    user = (await web.get("/api/v1/account")).json()["data"]
    oauth_deployment.configuration.subjects["employee"] = user["id"]
    bearer = {"Authorization": "Bearer " + oauth_deployment.issue()}
    async with emulator() as model:
        await conversation(web, scope, model, adapter="ANTHROPIC")
        proposal = {"type": "TRIGGER_PLAN", "planId": plan["id"], "planRevision": 1}
        tool = {
            "type": "tool_use",
            "id": "prepare_plan",
            "name": "prepare_execution_action_v1",
            "input": {"proposal": proposal},
        }
        model.stream_responses.extend(
            [
                list(_claude_events([(tool, [])], stop_reason="tool_use")),
                _stream_events("ANTHROPIC"),
            ]
        )
        async with mcp_queries(
            web,
            db,
            oauth_deployment,
            user["id"],
            compiler_settings={
                "ai_allowed_base_urls": [model.base_url],
            },
        ) as call:
            created = await call(
                "create_test_agent_session", workspaceId=scope, title="MCP private session"
            )
            assert created.get("data"), created
            session = created["data"]["id"]
            fields = {"workspaceId": scope, "sessionId": session}
            turn = {
                "requestId": str(uuid4()),
                "text": "Trigger the scheduled execution plan",
                "domain": "EXECUTION_REPORT",
            }
            result = await call("send_test_agent_turn", **fields, turn=turn)
            assert result.get("data"), result
            assert result["data"]["status"] == "COMPLETED", result
            assert result["data"]["domains"] == ["EXECUTION_REPORT"]
            assert result["data"]["requiresConfirmation"]
            route = f"/api/v1/workspaces/{scope}/agent/sessions/{session}/turns"
            replay = await web.post(route, json=turn)
            assert replay.json()["data"]["id"] == result["data"]["turnId"]
            assert "receipt" not in replay.json()["data"]
            confirm = await call(
                "send_test_agent_turn",
                **fields,
                turn={"requestId": str(uuid4()), "text": "Confirm"},
            )
            assert confirm["error"]["code"] == "AGENT_WEB_CONFIRMATION_REQUIRED"
            turn_id = result["data"]["turnId"]
            confirm_path = f"{route}/{turn_id}/confirm"
            command = {"requestId": str(uuid4()), "text": "Confirm", "expectedProposalId": turn_id}
            for blocked in (
                await web.post(confirm_path, headers=bearer),
                await web.post(route, headers=bearer, json=command),
            ):
                assert blocked.status_code == 409, blocked.text
                assert blocked.json()["code"] == "AGENT_WEB_CONFIRMATION_REQUIRED"
            confirmed = await web.post(route, json=command)
            assert confirmed.status_code == 200, confirmed.text
            action = confirmed.json()["data"]
            assert "routing" not in action
            saved_run = action["receipt"]["runId"]
            second = await web.post(confirm_path)
            assert second.status_code == 200, second.text
            assert second.json()["data"]["routing"]["domains"] == ["EXECUTION_REPORT"]
            assert second.json()["data"]["receipt"] == action["receipt"]
            assert (await web.post(route, json=command)).json()["data"] == action
            replayed = await call("send_test_agent_turn", **fields, turn=turn)
            assert not replayed["data"]["requiresConfirmation"]
            run = await web.get(f"/api/v1/workspaces/{scope}/runs/{saved_run}")
            assert run.status_code == 200, run.text
            assert len(model.calls) == 2


async def test_routed_evidence_rechecks_view_before_model_and_after_revocation(site):
    web, _, scope, _, plan = await plan_fixture(site)
    root = f"/api/v1/workspaces/{scope}"
    queued = await web.post(
        root + f"/execution-plans/{plan['id']}/trigger",
        json={},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert queued.status_code == 202, queued.text
    run = queued.json()["data"]["runId"]
    await new_member(web, scope, role="EDITOR")
    policy_path = root + "/role-policy"
    async with emulator() as model, client(web, "member@example.com") as member:
        await conversation(web, scope, model, adapter="ANTHROPIC")
        owned = await _create(member, scope, "Report")
        path = root + f"/agent/sessions/{owned['id']}/turns"
        model.stream_responses.extend([_stream_events("ANTHROPIC")] * 3)
        sourced = {"text": "Give me a test design", "requestId": str(uuid4())}
        delivered = await member.post(path + "/stream", json=sourced)
        assert delivered.status_code == 200 and '"TEST_DESIGN"' in delivered.text
        model.started.clear()
        model.release.clear()
        model.wait = True
        body = {
            "text": "Suggest a repair",
            "domain": "AUTO",
            "runId": run,
            "requestId": str(uuid4()),
        }
        pending = asyncio.create_task(member.post(path, json=body))
        try:
            await asyncio.wait_for(model.started.wait(), 5)
            policy = (await web.get(policy_path)).json()["data"]
            policy["roles"]["EDITOR"].remove("view")
            patch = {"roles": policy["roles"], "version": policy["version"]}
            revoke = await web.put(policy_path, json=patch)
            assert revoke.status_code == 200, revoke.text
        finally:
            model.release.set()
            revoked = await pending
        assert revoked.status_code == 403, revoked.text
        assert len(model.calls) == 2
        for field, reference in (
            ("runId", run),
            ("defectId", str(uuid4())),
            ("requirementDocumentId", str(uuid4())),
        ):
            denied = await member.post(
                path, json={"text": "Inspect this", field: reference, "requestId": str(uuid4())}
            )
            assert denied.status_code == 403, denied.text
        assert (await member.post(path, json=body)).status_code == 403
        assert (await member.post(path, json=sourced)).status_code == 403
        assert len(model.calls) == 2


async def test_specialist_handoff_carries_scoped_diagnosis_instead_of_model_text(site):
    web, _, scope, _, plan = await plan_fixture(site)
    root = f"/api/v1/workspaces/{scope}"
    queued = await web.post(
        root + f"/execution-plans/{plan['id']}/trigger",
        json={},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert queued.status_code == 202, queued.text
    run_id = queued.json()["data"]["runId"]
    async with emulator() as model:
        path, _, _ = await conversation(web, scope, model, adapter="ANTHROPIC")
        tool = {
            "type": "tool_use",
            "id": "diagnostics_one",
            "name": "get_execution_diagnostics_v1",
            "input": {"runId": run_id},
        }
        first = list(_claude_events([(tool, [])], stop_reason="tool_use"))
        intermediate = list(
            _claude_events(
                [
                    (
                        {"type": "text", "text": ""},
                        [
                            {
                                "type": "text_delta",
                                "text": "This text never enters the next domain.",
                            },
                        ],
                    )
                ],
                stop_reason="end_turn",
            )
        )
        model.stream_responses.extend([first, intermediate, _stream_events("ANTHROPIC")])
        response = await web.post(
            path,
            json={
                "requestId": str(uuid4()),
                "domain": "AUTO",
                "runId": run_id,
                "text": "Check the report and suggest a defect repair.",
            },
        )
        assert response.status_code == 200, response.text
        assert response.json()["data"]["status"] == "COMPLETED", response.text
        assert len(model.calls) == 3
        content = model.calls[2]["body"]["messages"][0]["content"]
        encoded = content if isinstance(content, str) else content[0]["text"]
        handoff = json.loads(encoded)["context"]["handoff"]
        assert handoff["runId"] == run_id
        assert handoff["diagnostics"] == {"kind": "FAILURE", "items": []}
        assert "This text never enters" not in encoded

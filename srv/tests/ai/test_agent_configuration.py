"""Verify the model can only prepare reviewable configuration drafts.

An authorized employee confirms the writes, while stale revisions and references from other workspaces are
still rejected.
"""

import base64
import json
from urllib.parse import quote
from uuid import uuid4

import pytest
from emulator import emulator
from jsonschema import ValidationError
from employee_fixture import login, setup
from test_conversational_agent import conversation, submit
from employee_fixture import workspace

from srv.core.clock import now
from srv.core.problem import Problem
from srv.agent.services.agent_reply_stream import (
    ReplyStreamRedactor,
    guard_agent_stream,
    sanitize_stream_reply,
)
from srv.agent.services.agent_response_policy import agent_response_schema
from srv.agent.services.agent_tools import (
    configuration_tools,
    resolve_tool,
    sanitize_proposal_output,
)
from srv.core.validation import validate_api


def _dataset():
    """Construct a static test dataset without connections or credentials.

    Later use the same input to check both the model contract and what the ordinary resource editor reads.
    """
    return {
        "kind": "DATASET",
        "key": "agent-samples",
        "name": "Agent samples",
        "content": {
            "kind": "DATASET",
            "document": {
                "schemaVersion": "2.0",
                "shape": "TABLE",
                "fields": {"name": {"type": "string", "required": True, "nullable": False}},
                "source": {"kind": "STATIC", "rows": [{"key": "first", "values": {"name": "One"}}]},
            },
        },
    }


def test_resource_proposal_and_receipt_are_public_contracts():
    """The old proposal contract only allowed plans and runs.

    Resource candidates and save receipts must validate with the same strict validator that chat and the
    editor share.
    """
    validate_api("AgentProposal", {"type": "SAVE_RESOURCE_DRAFT", "resource": _dataset()})
    validate_api(
        "AgentReceipt",
        {
            "type": "SAVE_RESOURCE_DRAFT",
            "resourceId": str(uuid4()),
            "revision": 1,
            "kind": "DATASET",
        },
    )


def test_tool_catalog_resolves_versioned_capabilities_and_rejects_invalid_arguments():
    """Check current versioned tool names and argument constraints.

    Old names, unknown versions, and calls mixing in HTTP fields should all be rejected.
    """
    catalog = configuration_tools(agent_response_schema()["$defs"])
    assert resolve_tool(catalog, "get_run_status_v1") is catalog["get_run_status_v1"]
    assert (
        resolve_tool(catalog, "prepare_execution_action_v1")
        is catalog["prepare_execution_action_v1"]
    )
    for obsolete in ("get_run_status", "preview_proposal"):
        with pytest.raises(Problem) as rejected:
            resolve_tool(catalog, obsolete)
        assert rejected.value.code == "AGENT_TOOL_UNKNOWN"
    find = resolve_tool(catalog, "find_configuration_v1")
    find.validate_arguments({"kind": "DATASET", "resourceId": str(uuid4())})
    with pytest.raises(Problem) as invalid:
        find.validate_arguments({"kind": "DATASET", "path": "/api/v1"})
    assert invalid.value.code == "AGENT_TOOL_ARGUMENTS_INVALID"
    with pytest.raises(Problem) as unknown:
        resolve_tool(catalog, "find_configuration_v2")
    assert unknown.value.code == "AGENT_TOOL_UNKNOWN"


def test_resource_preview_rejects_protected_data_instead_of_mutating_the_draft():
    """A provider echoing a protected value must not put the redacted placeholder into the saved document.

    The same normal draft can still have its configuration confirmed item by item.
    """
    dataset = _dataset()
    proposed = {
        "reply": "Review the draft",
        "proposal": {"type": "SAVE_RESOURCE_DRAFT", "resource": dataset},
    }
    assert sanitize_proposal_output(proposed, {"test-private-provider-key"}) == proposed
    row = dataset["content"]["document"]["source"]["rows"][0]
    row["values"]["name"] = "test-private-provider-key"
    with pytest.raises(Problem) as rejected:
        sanitize_proposal_output(proposed, {"test-private-provider-key"})
    assert rejected.value.code == "AGENT_RESOURCE_INVALID"
    assert "test-private-provider-key" not in rejected.value.message


def test_invalid_stream_payload_does_not_mutate_reserved_turn():
    """When tool status validation fails, the persisted turn should keep empty results.

    Reopening history must not read the failed output or proposal.
    """
    from srv.config.django_setup import setup_django

    setup_django()
    from srv.agent.models import AgentHistoryTurnRow
    from srv.agent.services.agent_reply_orm import accept_stream

    turn = AgentHistoryTurnRow(
        business_id=str(uuid4()), text="Configure a dataset", created_at=now(), status="RUNNING"
    )
    proposal = {"type": "SAVE_RESOURCE_DRAFT", "resource": _dataset()}
    with pytest.raises(ValidationError):
        accept_stream(
            "",
            None,
            None,
            None,
            turn,
            "Review the proposal",
            proposal,
            str(uuid4()),
            [{"name": "bad_step", "status": "RUNNING"}],
            "Provider summary",
        )
    assert turn.reply is None and turn.proposal is None
    assert turn.steps is None and turn.reasoning_summary is None and not turn.has_related_run_id


def test_secret_variants_are_hidden_across_every_stream_boundary():
    """Three provider key representations randomly split can still emit only masked text.

    Unrelated reply prefixes need not wait for the whole model reply before appearing.
    """
    secret = "test+private/provider-key"
    for variant in (secret, quote(secret, safe=""), base64.b64encode(secret.encode()).decode()):
        for boundary in range(1, len(variant)):
            redactor = ReplyStreamRedactor({secret})
            first = redactor.feed(f"Working: {variant[:boundary]}")
            assert first == "Working: "
            remaining = redactor.feed(f"{variant[boundary:]} ready.") + redactor.finish()
            assert remaining == "[REDACTED] ready."


@pytest.mark.parametrize("marker", ["secretRef", "{{secret"])
def test_split_reference_marker_prevents_streaming_the_rest(marker):
    """The real name of a reference is not necessarily known.

    Once a reference marker split across deltas is detected, later values stay on the server and are replaced
    by the completion event.
    """
    redactor = ReplyStreamRedactor(set())
    assert redactor.feed("A reference: " + marker[:4]) == "A reference: "
    assert redactor.feed(marker[4:] + " private-name") == "[WITHHELD_REFERENCE]"
    assert redactor.feed("more private material") + redactor.finish() == ""
    assert sanitize_stream_reply(marker + " private-name", {marker}) == "[WITHHELD_REFERENCE]"


async def test_stream_stops_publishing_after_current_access_is_lost():
    """After live authorization succeeds the first frame may be sent immediately.

    Later revocation blocks tool and reply frames, and the original connection does not resume writing after
    a brief re-authorization.
    """
    events = []
    authorized = True

    async def authorize():
        if not authorized:
            raise Problem(403, "FORBIDDEN", "Workspace permission denied")

    async def emit(event, data):
        events.append((event, data))

    publish = guard_agent_stream(authorize, emit)
    assert await publish("delta", {"text": "First"})
    authorized = False
    assert not await publish("delta", {"text": "After revocation"})
    authorized = True
    assert not await publish("step", {"name": "find_configuration_v1"})
    assert events == [("delta", {"text": "First"})]


async def test_agent_dataset_draft_confirmation_and_stale_revision(site):
    """After a dataset is prepared through an employee session, only confirmation produces an actual draft.

    Replay returns the original receipt, and an old confirmation fails when another page saves first.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c, "agent-config")
    resources = f"/api/v1/workspaces/{ws}/resources"
    dataset = _dataset()
    async with emulator() as model:
        path, _, _ = await conversation(c, ws, model)
        create = {"type": "SAVE_RESOURCE_DRAFT", "resource": dataset}
        model.output = {"reply": "Review the proposed dataset draft.", "proposal": create}
        first = await submit(c, path, "Create a static dataset with a single sample")
        assert first["proposal"] == create
        assert (await c.get(resources, params={"kind": "DATASET"})).json()["data"]["items"] == []
        confirmation = f"{path}/{first['id']}/confirm"
        result = await c.post(confirmation)
        assert result.is_success, result.text
        saved = result.json()["data"]["receipt"]
        assert saved == {
            "type": "SAVE_RESOURCE_DRAFT",
            "resourceId": saved["resourceId"],
            "revision": 1,
            "kind": "DATASET",
        }
        assert (await c.post(confirmation)).json()["data"]["receipt"] == saved
        rid = saved["resourceId"]
        draft = f"{resources}/{rid}/draft"
        current = (await c.get(draft)).json()["data"]
        assert current["content"] == dataset["content"]
        model.output["proposal"] = {**create, "resourceId": rid, "revision": 1}
        second = await submit(c, path, f"Update the dataset draft {rid}")
        assert second["proposal"]["revision"] == 1
        assert (await c.put(draft, json={"revision": 1, "content": current["content"]})).is_success
        stale = await c.post(f"{path}/{second['id']}/confirm")
        assert stale.status_code == 409
        assert stale.json()["code"] == "STALE_REVISION"


async def test_agent_cannot_propose_replacing_another_workspace_draft(site):
    """Even when an employee owns both workspaces, using a cross-workspace resource identifier fails.

    A known identifier from the other workspace still cannot produce a confirmable proposal in the current
    session.
    """
    c, _ = site
    await setup(c)
    await login(c)
    current = await workspace(c, "agent-current")
    foreign = await workspace(c, "agent-foreign")
    resource = _dataset()
    saved = await c.post(f"/api/v1/workspaces/{foreign}/resources", json=resource)
    assert saved.is_success, saved.text
    rid = saved.json()["data"]["id"]
    async with emulator() as model:
        path, _, _ = await conversation(c, current, model)
        model.output = {
            "reply": "Replace the selected draft.",
            "proposal": {
                "type": "SAVE_RESOURCE_DRAFT",
                "resource": resource,
                "resourceId": rid,
                "revision": 1,
            },
        }
        turn = await submit(c, path, f"Replace draft {rid}")
        assert turn["status"] == "FAILED"
        assert "proposal" not in turn


def _completion_delta(delta, finish):
    """Construct actual completion deltas the SDK can consume for the local protocol endpoint.

    The finish reason lets the gateway start the next tool round or complete the employee reply.
    """
    return {
        "id": "chatcmpl_agent_config",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "emulator",
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    }


def _tool_delta(name, arguments, call_id):
    """The provider protocol supplies the function name and encoded arguments.

    The server must resolve them against the registered version, then produce the tool result observable in
    the next round.
    """
    call = {
        "index": 0,
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(arguments)},
    }
    return _completion_delta({"tool_calls": [call]}, "tool_calls")


async def test_streamed_configuration_discovery_proposes_but_does_not_save(site):
    """A streaming conversation through the real provider SDK locates existing configuration and prepares a revision.

    The tool gives the model only the table structure, and the user sees a new draft for review.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c, "stream-agent-config")
    resources = f"/api/v1/workspaces/{ws}/resources"
    existing = _dataset()
    row = existing["content"]["document"]["source"]["rows"][0]
    row["values"]["name"] = "private-unselected-row-value"
    response = await c.post(resources, json=existing)
    assert response.is_success, response.text
    rid = response.json()["data"]["id"]
    proposal = {
        "type": "SAVE_RESOURCE_DRAFT",
        "resourceId": rid,
        "revision": 1,
        "resource": _dataset(),
    }
    async with emulator() as model:
        path, _, provider = await conversation(c, ws, model)
        key = provider["apiKey"]
        model.stream_responses[:] = [
            [_tool_delta("find_configuration_v1", {"resourceId": rid}, "lookup-dataset")],
            [_tool_delta("prepare_resource_draft_v1", {"proposal": proposal}, "review-dataset")],
            [
                _completion_delta(
                    {"content": f"Review the replacement dataset draft. {key[:5]}"}, None
                ),
                _completion_delta({"content": key[5:]}, "stop"),
            ],
        ]
        result = await c.post(
            f"{path}/stream",
            json={"requestId": str(uuid4()), "text": "Review a sample dataset replacement"},
        )
        assert result.is_success, result.text
        lines = result.text.splitlines()
        done = json.loads(lines[lines.index("event: done") + 1].removeprefix("data: "))
        assert done["status"] == "COMPLETED", done.get("errorCode")
        live_reply = "".join(
            json.loads(lines[index + 1].removeprefix("data: "))["text"]
            for index, line in enumerate(lines)
            if line == "event: delta"
        )
        assert live_reply == done["reply"] == "Review the replacement dataset draft. [REDACTED]"
        assert done["proposal"] == proposal
        assert [(step["name"], step["status"]) for step in done["steps"]] == [
            ("find_configuration_v1", "SUCCEEDED"),
            ("prepare_resource_draft_v1", "SUCCEEDED"),
        ]
        search = {"matchCount": 1, "matches": [{"kind": "DATASET", "name": existing["name"]}]}
        assert done["steps"][0]["configurationSearch"] == search
        streamed_steps = [
            json.loads(lines[index + 1].removeprefix("data: "))
            for index, line in enumerate(lines)
            if line == "event: step"
        ]
        assert [
            step["configurationSearch"] for step in streamed_steps if "configurationSearch" in step
        ] == [search]
        history = await c.get(path)
        assert history.is_success, history.text
        saved = next(turn for turn in history.json()["data"]["items"] if turn["id"] == done["id"])
        assert saved["steps"] == done["steps"]
        assert "private-unselected-row-value" not in result.text + history.text
        tools = [tool["function"]["name"] for tool in model.calls[0]["body"]["tools"]]
        assert "find_configuration_v1" in tools and "prepare_resource_draft_v1" in tools
        messages = model.calls[1]["body"]["messages"]
        lookup = json.loads(
            next(message["content"] for message in messages if message["role"] == "tool")
        )
        assert lookup["draft"]["rowCount"] == 1
        assert "private-unselected-row-value" not in json.dumps(lookup)
        draft_url = f"{resources}/{rid}/draft"
        assert (await c.get(draft_url)).json()["data"]["content"] == existing["content"]
        confirm = await submit(c, path, "confirm draft", expected_proposal=done["id"])
        assert confirm["receipt"]["revision"] == 2
        assert (await c.get(draft_url)).json()["data"]["content"] == proposal["resource"]["content"]

        model.stream_responses.extend(
            [
                [
                    _tool_delta(
                        "find_configuration_v1",
                        {"kind": "FLOW", "query": "private-lookup-term"},
                        "lookup-flow",
                    )
                ],
                [_completion_delta({"content": "No matching flow."}, "stop")],
            ]
        )
        empty = await c.post(
            f"{path}/stream",
            json={"requestId": str(uuid4()), "text": "Find a workflow configuration"},
        )
        assert empty.is_success, empty.text
        empty_lines = empty.text.splitlines()
        empty_turn = json.loads(
            empty_lines[empty_lines.index("event: done") + 1].removeprefix("data: ")
        )
        assert empty_turn["steps"][0]["configurationSearch"] == {
            "kind": "FLOW",
            "matchCount": 0,
            "matches": [],
        }
        assert "private-lookup-term" not in empty.text

"""Verify history boundaries, paid call counts, streaming disclosure, and reservation settlement.

Cover the time before and after outbound authorization revocation through real conversations and the local
model protocol.
"""

import asyncio
import json
from uuid import uuid4

import pytest
from emulator import emulator
from test_agent_configuration import _completion_delta, _dataset, _tool_delta
from test_agent_reasoning_gateway import _claude_events
from test_agent_sessions import _scope
from test_conversational_agent import conversation, submit

from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.ai.providers import DraftContext, ProviderGateway


@pytest.mark.parametrize("stream", [False, True])
async def test_revocation_between_reservation_and_dispatch(site, monkeypatch, stream):
    """Revoke operator permission after a real reservation succeeds.

    Neither ordinary nor streaming turns should send the request, and a previously saved valid ordinary
    conversation is still recoverable.
    """
    from srv.agent.services import agent_model_turn_orm

    c, db = site
    ws = await _scope(c)
    async with emulator() as model:
        path, _, _ = await conversation(c, ws, model)
        model.output = {
            "reply": "Review the proposed sample dataset.",
            "proposal": {"type": "SAVE_RESOURCE_DRAFT", "resource": _dataset()},
        }
        previous = await submit(c, path, "Create a static sample dataset")
        assert previous["status"] == "COMPLETED"
        reserve = agent_model_turn_orm.reserve_model_usage

        def revoke_after_reserve(*args, **kwargs):
            """Establish the reservation with the normal ledger method.

            Then change deployment permission before returning to the business orchestrator to stably cover
            the window between the two transactions.
            """
            usage = reserve(*args, **kwargs)
            db.settings.ai_allowed_base_urls.remove(model.base_url)
            return usage

        monkeypatch.setattr(agent_model_turn_orm, "reserve_model_usage", revoke_after_reserve)
        url = f"{path}/stream" if stream else path
        denied = await c.post(url, json={"requestId": str(uuid4()), "text": "Review my plan"})
        assert denied.is_success, denied.text
        assert len(model.calls) == 1
        assert "AI_ENDPOINT_FORBIDDEN" in denied.text
        history = (await c.get(path)).json()["data"]["items"]
        assert next(item for item in history if item["id"] == previous["id"]) == previous
        confirmed = await c.post(f"{path}/{previous['id']}/confirm")
        assert confirmed.is_success, confirmed.text
        receipt = confirmed.json()["data"]["receipt"]
        assert receipt["kind"] == "DATASET" and receipt["revision"] == 1
        assert len(model.calls) == 1
        from srv.ai.models import AiGenerationRow

        alias = orm_alias(db.settings)
        failed = await run_orm_transaction(
            alias,
            lambda: AiGenerationRow.objects.using(alias).get(status="FAILED"),
        )
        assert failed.has_cost_micros and failed.cost_micros == 0


@pytest.mark.parametrize(
    ("adapter", "reports_usage"),
    [("OPENAI_COMPATIBLE", True), ("OPENAI_COMPATIBLE", False), ("ANTHROPIC", True)],
)
async def test_stream_revocation_blocks_tool_followup_and_settles_usage(
    site, adapter, reports_usage
):
    """Revoke the current selection after the provider has received the first round.

    The cost already incurred is settled truthfully, and later content, tool backfill, and the next request
    are all blocked.
    """
    c, db = site
    ws = await _scope(c)
    async with emulator() as model:
        model_name = "claude-sonnet-4-6" if adapter == "ANTHROPIC" else "emulator"
        path, _, _ = await conversation(c, ws, model, adapter=adapter, model=model_name)
        text = "Private model fragment"
        name = "find_configuration_v1"
        if adapter == "ANTHROPIC":
            blocks = [
                (
                    {"type": "thinking", "thinking": "", "signature": ""},
                    [
                        {"type": "thinking_delta", "thinking": "Private summary"},
                        {"type": "signature_delta", "signature": "test-signature"},
                    ],
                ),
                ({"type": "text", "text": ""}, [{"type": "text_delta", "text": text}]),
                ({"type": "tool_use", "id": "tool_test", "name": name, "input": {}}, []),
            ]
            events = list(_claude_events(blocks, stop_reason="tool_use"))
        else:
            usage = {"prompt_tokens": 50, "completion_tokens": 30, "total_tokens": 80}
            events = [
                _completion_delta({"content": text}, None),
                _tool_delta(name, {}, "tool_test"),
            ]
            if reports_usage:
                events[-1]["usage"] = usage
        model.stream_responses = [events, events]
        model.wait = True
        model.release.clear()
        task = asyncio.create_task(
            c.post(
                f"{path}/stream", json={"requestId": str(uuid4()), "text": "Review configuration"}
            )
        )
        try:
            try:
                await asyncio.wait_for(model.started.wait(), 30)
                db.settings.ai_allowed_base_urls.remove(model.base_url)
            finally:
                model.release.set()
        except BaseException:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise
        response = await task
        assert response.is_success, response.text
        assert len(model.calls) == 1
        assert "AI_ENDPOINT_FORBIDDEN" in response.text
        assert "event: delta" not in response.text and "event: step" not in response.text
        assert "event: thinking" not in response.text and "Private summary" not in response.text
        assert text not in response.text
        from srv.ai.models import AiGenerationRow

        alias = orm_alias(db.settings)
        usage_row = await run_orm_transaction(
            alias, lambda: AiGenerationRow.objects.using(alias).get()
        )
        body = model.calls[0]["body"]
        prompt = {key: body[key] for key in ("system", "messages", "tools") if key in body}
        prompt_bytes = len(json.dumps(prompt, ensure_ascii=False, separators=(",", ":")).encode())
        assert usage_row.data["inputTokenBound"] >= (prompt_bytes + 8192) * 4
        assert (
            usage_row.reserved_micros
            >= usage_row.data["inputTokenBound"] + 2 * 4 * body["max_tokens"]
        )
        assert usage_row.status == "FAILED"
        assert usage_row.has_cost_micros is reports_usage
        assert usage_row.cost_micros == (110 if reports_usage else 0)


async def _unexpected_callback(*_args):
    pytest.fail("No model callback should run")


async def test_round_denied_before_first_sdk_request_retains_no_charge():
    """When the gateway receives a first-round denial it returns zero usage directly.

    The loopback endpoint record confirms that no request containing credentials or context was sent.
    """

    async def denied():
        return "AI_ENDPOINT_FORBIDDEN"

    async with emulator(port=0) as model:
        gateway = ProviderGateway(
            config={"baseURL": model.base_url, "adapter": "ANTHROPIC", "model": "emulator"},
            key="test",
        )
        reply = await gateway.generate_agent_stream(
            DraftContext({}, {}, 20),
            [],
            _unexpected_callback,
            None,
            _unexpected_callback,
            authorize_round=denied,
        )
        assert not model.calls
        assert (reply.error_code, reply.input_tokens, reply.output_tokens) == (
            "AI_ENDPOINT_FORBIDDEN",
            0,
            0,
        )


@pytest.mark.parametrize("adapter", ["ANTHROPIC", "OPENAI_COMPATIBLE"])
async def test_stream_tool_schema_exceeding_round_limit_is_never_sent(adapter):
    """Verify that the first round also counts the complete tool declarations in the request limit.

    When exceeded, send no request to the provider and record zero usage for the call known not to be sent.
    """
    async with emulator(port=0) as model:
        gateway = ProviderGateway(
            {"adapter": adapter, "baseURL": model.base_url, "model": "emulator"}, "test"
        )
        tools = [{"name": "check", "description": "查" * 90000, "parameters": {"type": "object"}}]
        reply = await gateway.generate_agent_stream(
            DraftContext({}, {}, 100), tools, _unexpected_callback, None, _unexpected_callback
        )
        assert not model.calls
        assert (reply.error_code, reply.input_tokens, reply.output_tokens) == (
            "AI_REQUEST_LIMIT",
            0,
            0,
        )


@pytest.mark.parametrize(
    ("adapter", "reports_usage"),
    [("OPENAI_COMPATIBLE", True), ("OPENAI_COMPATIBLE", False), ("ANTHROPIC", True)],
)
async def test_stream_history_exceeding_reservation_stops_before_followup(adapter, reports_usage):
    """Each of the two requests is below the frozen total, but their sum exceeds the reservation.

    Stop there; settle only sent rounds, and keep the reservation when usage is missing.
    """

    async def large_result(name, arguments):
        assert name == "check" and arguments == {}
        return {"result": "测" * 1400}

    async with emulator(port=0) as model:
        if adapter == "ANTHROPIC":
            events = list(
                _claude_events(
                    [({"type": "tool_use", "id": "tool_test", "name": "check", "input": {}}, [])],
                    stop_reason="tool_use",
                )
            )
            events[0]["message"]["usage"]["input_tokens"] = 6000
        else:
            events = [_tool_delta("check", {}, "tool_test")]
            if reports_usage:
                events[0]["usage"] = {
                    "prompt_tokens": 6000,
                    "completion_tokens": 30,
                    "total_tokens": 6030,
                }
        model.stream_responses = [events, events]
        gateway = ProviderGateway(
            {"adapter": adapter, "baseURL": model.base_url, "model": "emulator"}, "test"
        )
        tools = [{"name": "check", "description": "Check", "parameters": {"type": "object"}}]
        reply = await gateway.generate_agent_stream(
            DraftContext({}, {}, 100), tools, _unexpected_callback, None, large_result, max_rounds=2
        )
        assert len(model.calls) == 1
        assert reply.error_code == "AI_REQUEST_LIMIT"
        assert (reply.input_tokens, reply.output_tokens) == (
            (6000, 30) if reports_usage else (None, None)
        )

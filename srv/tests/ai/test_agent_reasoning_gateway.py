"""Verify reasoning summaries and replies the real SDK hands to the conversation layer.

Use local SSE protocol responses and cover the isolation boundaries of different adapters.
"""

from functools import partial

import pytest
from emulator import emulator

from srv.ai.providers import DraftContext, ProviderGateway


async def _noop_tool(_name, _arguments):
    return {"accepted": True}


async def _collect(parts, text):
    parts.append(text)


async def test_chat_completion_does_not_emit_raw_reasoning_content():
    """The compatible API may include a raw reasoning extension field.

    Even when it arrives, the server exposes only the separate normal reply content.
    """
    async with emulator(port=0) as model:
        model.stream_responses = [
            [
                {
                    "id": "chatcmpl_test",
                    "object": "chat.completion.chunk",
                    "created": 0,
                    "model": "emulator",
                    "choices": [
                        {
                            "index": 0,
                            "delta": {"reasoning_content": "private analysis", "content": "Ready"},
                            "finish_reason": "stop",
                        }
                    ],
                }
            ]
        ]
        text, summaries = [], []
        gateway = ProviderGateway(
            {"adapter": "OPENAI_COMPATIBLE", "baseURL": model.base_url, "model": "emulator"},
            "emulator-key",
        )
        reply = await gateway.generate_agent_stream(
            DraftContext({}, {}, 2000),
            [],
            partial(_collect, text),
            partial(_collect, summaries),
            _noop_tool,
        )
        assert text == ["Ready"] and reply.output == "Ready"
        assert not summaries


def _claude_events(blocks, *, stop_reason):
    """Generate the start, content-block deltas, and end events of a real Messages stream.

    Signature and summary fields come only from the message service protocol.
    """
    yield {
        "type": "message_start",
        "message": {
            "id": "msg_test",
            "type": "message",
            "role": "assistant",
            "model": "claude-sonnet-4-6",
            "content": [],
            "usage": {"input_tokens": 50, "output_tokens": 1},
        },
    }
    for index, (block, deltas) in enumerate(blocks):
        yield {"type": "content_block_start", "index": index, "content_block": block}
        for delta in deltas:
            yield {"type": "content_block_delta", "index": index, "delta": delta}
        yield {"type": "content_block_stop", "index": index}
    yield {
        "type": "message_delta",
        "delta": {"stop_reason": stop_reason, "stop_sequence": None},
        "usage": {"output_tokens": 30},
    }
    yield {"type": "message_stop"}


@pytest.mark.parametrize("adapter", ["OPENAI_COMPATIBLE", "ANTHROPIC"])
async def test_agent_stream_does_not_complete_at_provider_output_limit(adapter):
    partial_text = "This unfinished reply stops before"
    if adapter == "ANTHROPIC":
        events = list(
            _claude_events(
                [
                    (
                        {"type": "text", "text": ""},
                        [{"type": "text_delta", "text": partial_text}],
                    )
                ],
                stop_reason="max_tokens",
            )
        )
    else:
        events = [
            {
                "id": "chatcmpl_test",
                "object": "chat.completion.chunk",
                "created": 0,
                "model": "emulator",
                "choices": [
                    {"index": 0, "delta": {"content": partial_text}, "finish_reason": "length"}
                ],
                "usage": {"prompt_tokens": 10, "completion_tokens": 32, "total_tokens": 42},
            }
        ]
    async with emulator(port=0) as model:
        model.stream_responses.append(events)
        received = []
        gateway = ProviderGateway(
            {"adapter": adapter, "baseURL": model.base_url, "model": "emulator"}, "emulator-key"
        )
        reply = await gateway.generate_agent_stream(
            DraftContext({}, {}, 32),
            [],
            partial(_collect, received),
            None,
            _noop_tool,
        )
        assert received == [partial_text]
        assert reply.output is None and reply.error_code == "AI_INCOMPLETE_OUTPUT"
        assert reply.output_tokens == (30 if adapter == "ANTHROPIC" else 32)


async def test_claude_only_emits_opted_in_summary_and_keeps_signed_tool_continuity():
    """Expose summaries only when provider summary mode was requested.

    Multi-block content is delivered whole to the redaction callback, and signatures serve only tool
    continuation within the same call.
    """
    async with emulator(port=0) as model:
        model.stream_responses = [
            list(
                _claude_events(
                    [
                        (
                            {"type": "thinking", "thinking": "", "signature": ""},
                            [
                                {"type": "thinking_delta", "thinking": "Check "},
                                {"type": "thinking_delta", "thinking": "candidate types."},
                                {"type": "signature_delta", "signature": "opaque-signature"},
                            ],
                        ),
                        ({"type": "tool_use", "id": "tool_test", "name": "check", "input": {}}, []),
                    ],
                    stop_reason="tool_use",
                )
            ),
            list(
                _claude_events(
                    [({"type": "text", "text": ""}, [{"type": "text_delta", "text": "Ready"}])],
                    stop_reason="end_turn",
                )
            ),
        ]
        text, summaries = [], []
        gateway = ProviderGateway(
            {"adapter": "ANTHROPIC", "baseURL": model.base_url, "model": "claude-sonnet-4-6"},
            "emulator-key",
        )
        reply = await gateway.generate_agent_stream(
            DraftContext({}, {}, 2000),
            [
                {
                    "name": "check",
                    "description": "Check candidate types",
                    "parameters": {"type": "object"},
                }
            ],
            partial(_collect, text),
            partial(_collect, summaries),
            _noop_tool,
        )
        assert text == ["Ready"] and reply.output == "Ready"
        assert summaries == ["Check candidate types."]
        assert model.calls[0]["body"]["thinking"] == {"type": "adaptive", "display": "summarized"}
        assert model.calls[1]["body"]["messages"][1]["content"][0] == {
            "type": "thinking",
            "thinking": "Check candidate types.",
            "signature": "opaque-signature",
        }

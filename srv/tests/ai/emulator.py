"""通过回环服务向两种供应商协议的客户端交付可控响应，记录出站请求和并发顺序供生成与会话测试核对。"""

import asyncio
import json
import os
from contextlib import asynccontextmanager
from types import SimpleNamespace

import httpx

from fake_upstream import json_response, listen_upstream

CASE = {
    "kind": "CASE",
    "document": {
        "schemaVersion": "1.0",
        "caseKey": "ai-example",
        "title": "Reviewed requirement",
        "kind": "READ",
        "roleKey": "anonymous",
        "catalogVersionId": "00000000-0000-0000-0000-000000000001",
        "steps": [{"id": "open", "action": "goto", "path": "/"}],
    },
}


@asynccontextmanager
async def emulator(port=None):
    """每次创建独立的请求记录和等待事件，允许用例挂起供应商响应，退出时先释放等待者再关闭监听。"""
    state = SimpleNamespace(
        calls=[],
        output=CASE,
        raw_content=None,
        status=200,
        usage=True,
        stop_reason="end_turn",
        finish_reason="stop",
        output_tokens=40,
        release=asyncio.Event(),
        started=asyncio.Event(),
        wait=False,
        stream_responses=[],
        malformed_openai_choices=False,
    )
    state.release.set()

    async def provider(request):
        """记录 SDK 的实际请求，再按请求路径选择对应供应商协议的错误、流事件或含可核对用量的完整正文。"""
        path = request.url.path
        if request.method != "POST" or not path.startswith("/v1/"):
            return httpx.Response(404)
        body = json.loads(request.content)
        state.calls.append(
            {
                "path": path,
                "body": body,
                "authorization": request.headers.get("Authorization"),
                "x-api-key": request.headers.get("x-api-key"),
            }
        )
        state.started.set()
        if state.wait:
            await state.release.wait()
        if state.status != 200:
            return json_response(
                {"error": {"message": "secret-must-never-leak", "type": "api_error"}},
                state.status,
            )
        anthropic = path.endswith("messages")
        if body.get("stream") and state.stream_responses:
            events = []
            for event in state.stream_responses.pop(0):
                if anthropic:
                    events.append(f"event: {event['type']}\n")
                events.append(f"data: {json.dumps(event)}\n\n")
            if not anthropic:
                events.append("data: [DONE]\n\n")
            return httpx.Response(
                200, content="".join(events), headers={"content-type": "text/event-stream"}
            )
        content = state.raw_content if state.raw_content is not None else json.dumps(state.output)
        if anthropic:
            return json_response(
                {
                    "id": "msg_emulator",
                    "type": "message",
                    "role": "assistant",
                    "model": "emulator",
                    "content": [{"type": "text", "text": content}],
                    "stop_reason": state.stop_reason,
                    "stop_sequence": None,
                    "usage": {"input_tokens": 80, "output_tokens": state.output_tokens},
                }
            )
        value = {
            "id": "chatcmpl_emulator",
            "object": "chat.completion",
            "created": 0,
            "model": "emulator",
            "choices": [
                {
                    "index": 0,
                    "finish_reason": state.finish_reason,
                    "message": {"role": "assistant", "content": content},
                },
            ],
        }
        if state.malformed_openai_choices:
            value["choices"] = None
        if state.usage:
            value["usage"] = {
                "prompt_tokens": 80,
                "completion_tokens": state.output_tokens,
                "total_tokens": 80 + state.output_tokens,
            }
        return json_response(value)

    port = int(os.environ.get("VERIQ_TEST_MODEL_PORT", "18890")) if port is None else port
    async with listen_upstream(provider, port=port) as origin:
        state.base_url = origin + "/v1"
        try:
            yield state
        finally:
            state.release.set()

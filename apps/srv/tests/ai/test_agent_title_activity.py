"""通过真实员工接口核对对话标题、供应商摘要和流式期限，验证并发结算始终保留员工明确保存的标题。"""

import asyncio
import json
from datetime import timedelta
from importlib.util import find_spec
from uuid import uuid4

import httpx
import test_employee_oauth_http
from emulator import emulator
from sqlalchemy import select
from test_agent_reasoning_gateway import _claude_events
from test_agent_sessions import _agent, _scope
from test_conversational_agent import conversation, submit

from veriq_server.db import AgentTurn, AuditLog
from veriq_server.service import now
from veriq_server.stream_transport import NativeStreamResponse

oauth_fixture = test_employee_oauth_http.oauth_fixture


async def test_automatic_title_tracks_topics_but_preserves_followup_context(site):
    """新会话随两次独立主题更新，简短的认可不会挤掉已有主题，且所有自动命名都复用正常模型调用。"""
    client, _ = site
    workspace = await _scope(client)
    collection = _agent(workspace) + "/sessions"
    async with emulator() as model:
        await conversation(client, workspace, model)
        model.output = {"reply": "I can help prepare that configuration."}
        created = await client.post(collection, json={})
        assert created.status_code == 201
        route = f"{collection}/{created.json()['data']['id']}"
        prompts = ["Configure checkout smoke", "Thanks", "配置会员数据集"]
        titles = ["Configure checkout smoke", "Configure checkout smoke", "配置会员数据集"]
        for prompt, title in zip(prompts, titles, strict=True):
            turn = await submit(client, route + "/turns", prompt)
            assert turn["status"] == "COMPLETED"
            assert (await client.get(route)).json()["data"]["title"] == title
        listed = (await client.get(collection)).json()["data"]["items"]
        assert listed[0]["title"] == titles[-1]
        assert len(model.calls) == len(prompts)


async def test_manual_title_wins_an_inflight_model_call(site):
    """等待本地模型协议请求进入受控阻塞点再命名，证明稍后成功结算不能覆盖已提交的手动标题。"""
    client, _ = site
    workspace = await _scope(client)
    collection = _agent(workspace) + "/sessions"
    async with emulator() as model:
        await conversation(client, workspace, model)
        model.output = {"reply": "Prepared configuration guidance."}
        created = (await client.post(collection, json={})).json()["data"]
        route = f"{collection}/{created['id']}"
        model.wait = True
        model.started.clear()
        model.release.clear()
        pending = asyncio.create_task(submit(client, route + "/turns", "Configure login tests"))
        try:
            await asyncio.wait_for(model.started.wait(), timeout=10)
            renamed = await client.patch(route, json={"title": "New conversation"})
            assert renamed.status_code == 200, renamed.text
        finally:
            model.release.set()
            turn = await pending
        assert turn["status"] == "COMPLETED"
        assert (await client.get(route)).json()["data"]["title"] == "New conversation"
        await submit(client, route + "/turns", f"Configure billing suite {uuid4()}")
        assert (await client.get(route)).json()["data"]["title"] == "New conversation"


async def test_stream_persists_only_the_redacted_provider_summary(site):
    """供应商把已知密钥拆在两个增量时，员工流式事件和重新加载的历史都只能读到整块脱敏后的推理摘要。"""
    client, _ = site
    workspace = await _scope(client)
    async with emulator() as model:
        path, _, _ = await conversation(
            client, workspace, model, adapter="ANTHROPIC", model="claude-sonnet-4-6"
        )
        model.stream_responses = [
            list(
                _claude_events(
                    [
                        (
                            {"type": "thinking", "thinking": "", "signature": ""},
                            [
                                {"type": "thinking_delta", "thinking": "Compare synthetic-"},
                                {"type": "thinking_delta", "thinking": "provider-key."},
                                {"type": "signature_delta", "signature": "provider-signature"},
                            ],
                        ),
                        ({"type": "text", "text": ""}, [{"type": "text_delta", "text": "Ready"}]),
                    ],
                    stop_reason="end_turn",
                )
            )
        ]
        response = await client.post(
            path + "/stream", json={"requestId": str(uuid4()), "text": "Check the setup"}
        )
        assert response.is_success, response.text
        assert response.headers["content-type"] == "text/event-stream"
        assert (
            "synthetic-provider-key" not in response.text
            and "provider-signature" not in response.text
        )
        events = [event.partition("\ndata: ") for event in response.text.strip().split("\n\n")]
        parsed = {kind: json.loads(body) for kind, _, body in events}
        expected = "Compare [REDACTED]."
        assert parsed["event: thinking"] == {"text": expected}
        assert parsed["event: done"]["thinking"] == expected
        persisted = (await client.get(path)).json()["data"]["items"]
        assert persisted[0]["thinking"] == expected


async def test_reading_history_does_not_expire_a_live_stream_at_sixty_seconds(site, monkeypatch):
    """流式调用的真实等待时间长于非流式补全，历史轮询不得在允许的等待预算内将同一个进行中轮次提前封存。"""
    from veriq_server.services import conversational_agent

    client, database = site
    workspace = await _scope(client)
    async with emulator() as model:
        path, _, _ = await conversation(
            client, workspace, model, adapter="ANTHROPIC", model="claude-sonnet-4-6"
        )
        model.stream_responses = [
            list(
                _claude_events(
                    [({"type": "text", "text": ""}, [{"type": "text_delta", "text": "Ready"}])],
                    stop_reason="end_turn",
                )
            )
        ]
        model.wait = True
        model.release.clear()
        payload = {"requestId": str(uuid4()), "text": "Check the setup"}
        database_time = conversational_agent.database_time

        async def earlier_creation(session):
            return (await database_time(session)) - timedelta(minutes=2)

        request = None
        try:
            with monkeypatch.context() as patch:
                patch.setattr(conversational_agent, "database_time", earlier_creation)
                request = asyncio.create_task(client.post(path + "/stream", json=payload))
                await asyncio.wait_for(model.started.wait(), timeout=10)
            async with database.sessions() as session:
                pending = (await session.scalars(select(AgentTurn))).one()
                assert pending.created_at < now() - timedelta(seconds=60)
            history = (await client.get(path)).json()["data"]["items"]
            assert history[0]["status"] == "RUNNING"
        finally:
            model.release.set()
            if request is not None:
                await request
        completed = (await client.get(path)).json()["data"]["items"]
        assert completed[0]["status"] == "COMPLETED"


async def test_disconnected_stream_still_settles_started_turn(site, monkeypatch):
    """浏览器断开后停止写流，已启动的真实供应商响应仍须结算并可从历史查询。"""
    client, _ = site
    workspace = await _scope(client)
    disconnected = asyncio.Event()
    finish = NativeStreamResponse.finish

    async def observe_finish(response, *, aborted):
        await finish(response, aborted=aborted)
        if aborted:
            disconnected.set()

    monkeypatch.setattr(NativeStreamResponse, "finish", observe_finish)
    async with emulator() as model:
        path, _, _ = await conversation(
            client, workspace, model, adapter="ANTHROPIC", model="claude-sonnet-4-6"
        )
        model.stream_responses = [
            list(
                _claude_events(
                    [({"type": "text", "text": ""}, [{"type": "text_delta", "text": "Completed"}])],
                    stop_reason="end_turn",
                )
            )
        ]
        model.wait = True
        model.release.clear()
        try:
            async with httpx.AsyncClient(
                base_url=str(client.base_url), cookies=client.cookies, headers=client.headers
            ) as streaming:
                async with streaming.stream(
                    "POST",
                    path + "/stream",
                    json={"requestId": str(uuid4()), "text": "Check the setup"},
                ) as response:
                    assert response.status_code == 200
                    lines = response.aiter_lines()
                    assert await anext(lines) == "event: start"
                    await asyncio.wait_for(model.started.wait(), 10)
            await asyncio.wait_for(disconnected.wait(), 5)
        finally:
            model.release.set()
        async with asyncio.timeout(5):
            while True:
                history = (await client.get(path)).json()["data"]["items"]
                if history[0]["status"] != "RUNNING":
                    break
                await asyncio.sleep(0.05)
        assert history[0]["status"] == "COMPLETED"
        exact = await client.get(f"{path}/{history[0]['id']}")
        assert exact.status_code == 200, exact.text
        assert exact.json()["data"] == history[0]
        assert history[0]["reply"] == "Completed"


async def test_agent_stream_rechecks_idle_employee_oauth_and_settles(oauth_deployment, site):
    """真正撤销正在等待模型的 OAuth 流，同时保存已发起调用的预算和未披露轮次。"""
    client, database = site
    token, employee = await test_employee_oauth_http.authorize(client, oauth_deployment)
    workspace = (
        await client.post(
            "/api/v1/workspaces", json={"key": "stream-oauth", "name": "Stream OAuth"}
        )
    ).json()["data"]["id"]
    async with emulator() as model:
        path, _, _ = await conversation(client, workspace, model, adapter="ANTHROPIC")
        model.stream_responses = [
            list(
                _claude_events(
                    [
                        (
                            {"type": "text", "text": ""},
                            [{"type": "text_delta", "text": "Private completion"}],
                        )
                    ],
                    stop_reason="end_turn",
                )
            )
        ]
        model.wait = True
        model.release.clear()
        try:
            async with httpx.AsyncClient(
                base_url=str(client.base_url),
                headers={"Authorization": f"Bearer {token}"},
                timeout=12,
            ) as authenticated:
                async with authenticated.stream(
                    "POST", path + "/stream", json={"requestId": str(uuid4()), "text": "Review"}
                ) as response:
                    assert response.status_code == 200
                    lines = response.aiter_lines()
                    assert await anext(lines) == "event: start"
                    await asyncio.wait_for(model.started.wait(), 10)
                    oauth_deployment.inactive.add(token)
                    trailing = [line async for line in lines]
                    assert not any(line.startswith("event: ") for line in trailing)
        finally:
            model.release.set()
        async with asyncio.timeout(10):
            while True:
                visible = (await client.get(path)).json()["data"]["items"][0]
                if visible["status"] != "RUNNING":
                    break
                await asyncio.sleep(0.05)
        assert visible["status"] == "FAILED" and "reply" not in visible
        if find_spec("MySQLdb") is not None:
            async with database.sessions() as session:
                audit = await session.scalar(
                    select(AuditLog).where(
                        AuditLog.action == "http.oauth.401.post.agent-turn-stream",
                        AuditLog.actor_id == employee["id"],
                    )
                )
                assert audit is not None and audit.workspace_id is None
                settlement = await session.scalar(
                    select(AuditLog).where(
                        AuditLog.action == "agent.call_finished",
                        AuditLog.workspace_id == workspace,
                        AuditLog.target_id == visible["id"],
                        AuditLog.actor_id == employee["id"],
                    )
                )
                assert settlement is not None

"""验证审计主体来自认证结果并保持请求、子任务和后台作用域隔离。"""

import asyncio
import json
from contextlib import asynccontextmanager
from datetime import UTC, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from tornado.httpclient import AsyncHTTPClient, HTTPRequest
from tornado.testing import AsyncHTTPTestCase, gen_test
from tornado.web import Application

from veriq_server.audit_context import (
    audit_actor,
    audit_request,
    bind_authenticated_actor,
    use_audit_actor,
)
from veriq_server.handlers.base import API
from veriq_server.service import digest, now

USER = "70bc3123-115c-44ee-9fa2-20a07da4960c"
OTHER = "fbfea13c-5070-488b-9d2b-3c34416ae24a"
SERVICE = "683ae493-2c1c-4b2e-9130-f5a7e89c5509"
RUNTIME = "e1f6234c-6b97-4f3b-89b6-7f43d90ffa2b"


@pytest.mark.parametrize(
    "actor",
    [
        "someone@example.test",
        "USER:",
        "SERVICE:someone",
        "RUNTIME:00000000-0000-0000-0000-000000000000",
        "DEVICE:" + RUNTIME,
        "SYSTEM:",
        "SYSTEM:LINE\nBREAK",
        "SYSTEM:" + "a" * 58,
    ],
)
def test_rejects_invalid_actor(actor):
    with use_audit_actor("SYSTEM:WORKER"):
        with pytest.raises(ValueError), use_audit_actor(actor):
            pytest.fail("Invalid actor entered the audit context")
        assert audit_actor() == "SYSTEM:WORKER"


async def test_nested_scope_restores_actor_on_exception_and_task_isolates_actor():
    started = asyncio.Event()
    release = asyncio.Event()

    async def worker():
        with use_audit_actor("SYSTEM:WORKER"):
            started.set()
            await release.wait()
            return audit_actor()

    assert audit_actor() == "SYSTEM:UNATTRIBUTED"
    with use_audit_actor("USER:" + USER):
        running = asyncio.create_task(worker())
        await started.wait()
        try:
            with pytest.raises(RuntimeError), use_audit_actor("RUNTIME:" + RUNTIME):
                assert audit_actor() == "RUNTIME:" + RUNTIME
                raise RuntimeError("failed work")
            assert audit_actor() == "USER:" + USER
        finally:
            release.set()
            assert await running == "SYSTEM:WORKER"
    assert audit_actor() == "SYSTEM:UNATTRIBUTED"


def test_authentication_binding_respects_explicit_system_scope_and_normalizes_uuid():
    with use_audit_actor("SYSTEM:WORKER"):
        bind_authenticated_actor("USER", USER)
        assert audit_actor() == "SYSTEM:WORKER"
        with audit_request():
            bind_authenticated_actor("USER", USER.upper())
            assert audit_actor() == "USER:" + USER
            bind_authenticated_actor("USER", "legacy-id")
            assert audit_actor() == "SYSTEM:UNATTRIBUTED"
        assert audit_actor() == "SYSTEM:WORKER"
    assert audit_actor() == "SYSTEM:UNATTRIBUTED"


class _EmployeeProbe(API):
    """用真实 Cookie 认证入口解析夹具中的会话，只把审计值投影为测试响应。"""

    async def get(self):
        before = audit_actor()
        if self.get_query_argument("employee", "true") == "true":
            await self.identity(self.db)
        await asyncio.sleep(0.01)
        self.respond({"before": before, "after": audit_actor()})


class TestRequestAuditActor(AsyncHTTPTestCase):
    def get_app(self):
        async def find_session(statement):
            params = statement.compile().params.values()
            user_id = next(
                (
                    user_id
                    for token, user_id in (("first", USER), ("second", OTHER))
                    if digest(token) in params
                ),
                None,
            )
            row = (
                None
                if user_id is None
                else (
                    SimpleNamespace(id=user_id, system_admin=False),
                    SimpleNamespace(last_active_at=now()),
                )
            )
            result = Mock()
            result.tuples.return_value.first.return_value = row
            return result

        session = SimpleNamespace(execute=find_session)
        return Application(
            [(r"/probe", _EmployeeProbe, {"config": None, "db": session, "action": "probe"})]
        )

    @gen_test
    async def test_concurrent_requests_ignore_caller_supplied_actor(self):
        client = AsyncHTTPClient()
        requests = [
            HTTPRequest(
                self.get_url("/probe" + path),
                headers={"Cookie": "veriq_session=" + token, "X-Audit-Actor": "SERVICE:" + SERVICE},
            )
            for token, path in (
                ("first", ""),
                ("second", ""),
                ("invented", ""),
                ("", "?employee=false"),
            )
        ]
        with use_audit_actor("SYSTEM:CALLER"):
            first, second, rejected, anonymous = await asyncio.gather(
                *(client.fetch(request, raise_error=False) for request in requests)
            )
            assert audit_actor() == "SYSTEM:CALLER"
        assert rejected.code == 401
        assert [json.loads(response.body)["data"] for response in (first, second, anonymous)] == [
            {"before": "SYSTEM:UNATTRIBUTED", "after": "USER:" + USER},
            {"before": "SYSTEM:UNATTRIBUTED", "after": "USER:" + OTHER},
            {"before": "SYSTEM:UNATTRIBUTED", "after": "SYSTEM:UNATTRIBUTED"},
        ]


async def test_runtime_and_service_bind_only_after_successful_authentication(monkeypatch):
    from veriq_server.db import ServiceAccount
    from veriq_server.service import Problem
    from veriq_server.services.execution_principal import authenticate_execution
    from veriq_server.services.runtime import RuntimeService

    result = Mock()
    session = AsyncMock()
    session.execute.return_value = result
    authorization = "Bearer " + "a" * 43
    token = SimpleNamespace(runtime_id=RUNTIME, id=OTHER, workspace_id=USER)
    runtime = SimpleNamespace(id=RUNTIME)
    runtime_service = RuntimeService(session)
    monkeypatch.setattr(runtime_service, "bound", AsyncMock(return_value=(runtime, object())))
    monkeypatch.setattr(runtime_service, "require_owner_current", AsyncMock())

    with audit_request():
        result.scalar_one_or_none.return_value = None
        with pytest.raises(Problem) as error:
            await runtime_service.require_device(authorization)
        assert error.value.status == 401
        assert audit_actor() == "SYSTEM:UNATTRIBUTED"
        result.scalar_one_or_none.return_value = token
        await runtime_service.require_device(authorization)
        assert audit_actor() == "RUNTIME:" + RUNTIME
    assert audit_actor() == "SYSTEM:UNATTRIBUTED"

    result.scalar_one_or_none.return_value = SimpleNamespace(id=OTHER, service_account_id=SERVICE)
    account = ServiceAccount(id=SERVICE, created_by=USER, disabled=True)
    session.get.return_value = account
    with audit_request():
        with pytest.raises(Problem) as error:
            await authenticate_execution(session, authorization)
        assert error.value.status == 401
        assert audit_actor() == "SYSTEM:UNATTRIBUTED"
        account.disabled = False
        principal = await authenticate_execution(session, authorization)
        assert principal.token_id == OTHER
        assert audit_actor() == "SERVICE:" + SERVICE
    assert audit_actor() == "SYSTEM:UNATTRIBUTED"


async def test_mcp_uses_resolved_employee_through_transaction_commit():
    from veriq_server.auth.oauth import OAuthIdentity
    from veriq_server.mcp_api.catalog import Tool, ToolManifest
    from veriq_server.mcp_api.dispatcher import McpCaller, McpDispatchContext, dispatch_tool
    from veriq_server.services.mcp_operations import BusinessOperation

    user = SimpleNamespace(id=USER, oauth_revoked_before=None)
    employee_session = SimpleNamespace(id=OTHER)
    result = Mock()
    result.first.return_value = (user, employee_session, Mock())
    session = AsyncMock()
    session.execute.return_value = result
    committed = []

    @asynccontextmanager
    async def transaction():
        yield session
        committed.append(audit_actor())

    async def authorize(_session, _user, _args):
        pass

    async def execute(_session, _caller, _args):
        return {"actor": audit_actor()}

    schema = {"type": "object"}
    probe = BusinessOperation(
        operation_id="validateResource",
        effect="async",
        input_schema=schema,
        output_schema=schema,
        allowed_output_fields={"actor"},
        authorize=authorize,
        execute=execute,
    )
    manifest = ToolManifest(
        name="probe",
        description="Inspect the active audit actor",
        operationId=probe.operation_id,
        mode=probe.effect,
        inputs=[],
        outputFields=["actor"],
    )
    db = SimpleNamespace(
        sessions=SimpleNamespace(begin=transaction), record_session_activity=Mock()
    )
    identity = OAuthIdentity(
        USER, "employee", "grant", 0, now() + timedelta(hours=1), "https://oauth.test"
    )
    context = McpDispatchContext(
        {"probe": Tool(manifest, probe, schema, schema)}, {}, "https://veriq.test", db
    )
    with use_audit_actor("SYSTEM:CALLER"):
        response = await dispatch_tool(
            "probe",
            {"actor": "SERVICE:" + SERVICE},
            McpCaller(identity, OTHER),
            context=context,
            request_id="request",
        )
        assert audit_actor() == "SYSTEM:CALLER"
    assert response == {"requestId": "request", "data": {"actor": "USER:" + USER}}
    assert committed == ["USER:" + USER]


async def test_oauth_registration_keeps_actor_until_oauth_grant_commits():
    from veriq_server.auth.oauth import OAuthIdentity, establish_employee
    from veriq_server.db import OAuthGrant, User, UserSession

    clock = now()
    identity = OAuthIdentity(
        USER,
        "employee",
        "grant",
        int(clock.replace(tzinfo=UTC).timestamp()),
        clock + timedelta(hours=1),
        "https://oauth.test",
    )
    user = User(id=USER, disabled=False)
    session = AsyncMock()
    session.execute.return_value = Mock()
    session.execute.return_value.scalar_one.return_value = clock
    session.get.side_effect = [user, None]
    staged = []
    committed = []
    session.add = staged.append

    @asynccontextmanager
    async def transaction():
        yield session
        committed.append(audit_actor())

    db = SimpleNamespace(sessions=SimpleNamespace(begin=transaction))
    settings = SimpleNamespace(session_hours=2)
    with use_audit_actor("SYSTEM:CALLER"):
        session_id = await establish_employee(db, settings, identity)
        assert audit_actor() == "SYSTEM:CALLER"
    assert [type(entity) for entity in staged] == [UserSession, OAuthGrant]
    assert staged[0].id == staged[1].session_id == session_id
    assert committed == ["USER:" + USER]


async def test_shared_notification_delivery_uses_system_actor(monkeypatch):
    from veriq_server.handlers import notification

    committed = []

    @asynccontextmanager
    async def transaction():
        yield object()
        committed.append(audit_actor())

    monkeypatch.setattr(notification, "deliver_due_notifications", AsyncMock())
    db = SimpleNamespace(sessions=SimpleNamespace(begin=transaction))
    watcher = notification.NotificationWatcher(db)
    with use_audit_actor("USER:" + USER):
        await watcher._deliver()
        assert audit_actor() == "USER:" + USER
    assert committed == ["SYSTEM:NOTIFICATION_DELIVERY"]

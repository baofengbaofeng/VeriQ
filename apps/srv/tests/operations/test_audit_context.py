"""验证审计主体来自认证结果并保持请求、子任务和后台作用域隔离。"""

import asyncio
from contextlib import asynccontextmanager
from datetime import UTC, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from veriq_server.audit_context import (
    audit_actor,
    audit_request,
    authorized_audit_workspace,
    bind_authenticated_actor,
    use_audit_actor,
)
from veriq_server.service import now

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
    binding = SimpleNamespace(workspace_id=USER)
    monkeypatch.setattr(runtime_service, "bound", AsyncMock(return_value=(runtime, binding)))
    monkeypatch.setattr(runtime_service, "require_owner_current", AsyncMock())

    with audit_request():
        result.scalar_one_or_none.return_value = None
        with pytest.raises(Problem) as error:
            await runtime_service.require_device(authorization)
        assert error.value.status == 401
        assert audit_actor() == "SYSTEM:UNATTRIBUTED"
        assert authorized_audit_workspace(USER) is None
        result.scalar_one_or_none.return_value = token
        await runtime_service.require_device(authorization)
        assert audit_actor() == "RUNTIME:" + RUNTIME
        assert authorized_audit_workspace(USER) == USER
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


@pytest.mark.parametrize("denied", [False, True])
async def test_mcp_uses_resolved_employee_through_transaction_commit(denied):
    from veriq_server.audit_context import bind_audit_workspace
    from veriq_server.auth.oauth import OAuthIdentity
    from veriq_server.mcp_api.catalog import Tool, ToolManifest
    from veriq_server.mcp_api.dispatcher import McpCaller, McpDispatchContext, dispatch_tool
    from veriq_server.service import Problem
    from veriq_server.services.mcp_operations import BusinessOperation

    user = SimpleNamespace(id=USER, oauth_revoked_before=None)
    employee_session = SimpleNamespace(id=OTHER)
    result = Mock()
    result.first.return_value = (user, employee_session, Mock())
    session = AsyncMock()
    session.execute.return_value = result
    session.add = Mock()
    committed = []

    @asynccontextmanager
    async def transaction():
        yield session
        committed.append(audit_actor())

    async def authorize(_session, _user, _args):
        bind_audit_workspace(OTHER)
        if denied:
            raise Problem(403, "FORBIDDEN", "Permission required")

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
        sessions=SimpleNamespace(begin=transaction),
        record_session_activity=Mock(),
        pending_operation_audits=set(),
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
            {"actor": "SERVICE:" + SERVICE, "workspaceId": OTHER},
            McpCaller(identity, OTHER),
            context=context,
            request_id=RUNTIME,
        )
        assert audit_actor() == "SYSTEM:CALLER"
    if denied:
        assert response["error"]["code"] == "FORBIDDEN"
    else:
        assert response == {"requestId": RUNTIME, "data": {"actor": "USER:" + USER}}
    assert committed == ["USER:" + USER] * (1 if denied else 2)
    session.add.assert_called_once()
    event = session.add.call_args.args[0]
    assert (event.id, event.actor_id, event.workspace_id, event.action) == (
        RUNTIME,
        USER,
        OTHER,
        "mcp.403.call.validateresource" if denied else "mcp.200.call.validateresource",
    )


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
    from veriq_server import notification_watcher

    committed = []

    @asynccontextmanager
    async def transaction():
        yield object()
        committed.append(audit_actor())

    monkeypatch.setattr(notification_watcher, "deliver_due_notifications", AsyncMock())
    db = SimpleNamespace(sessions=SimpleNamespace(begin=transaction))
    watcher = notification_watcher.NotificationWatcher(db)
    with use_audit_actor("USER:" + USER):
        await watcher._deliver()
        assert audit_actor() == "USER:" + USER
    assert committed == ["SYSTEM:NOTIFICATION_DELIVERY"]

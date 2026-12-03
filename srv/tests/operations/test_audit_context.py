"""Verify that the audit actor comes from the authentication result.

Keep it isolated across request, subtask, and background scopes.
"""

import asyncio
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from srv.operations.audit_context import (
    audit_actor,
    audit_request,
    bind_authenticated_actor,
    use_audit_actor,
)
from srv.core.clock import now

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


def test_runtime_and_service_bind_only_after_successful_authentication(monkeypatch):
    """Verify that native device and execution-service entry points register only verified machine actors.

    Failed requests remain anonymously attributed.
    """
    from srv.core.problem import Problem
    from srv.devices import native_access
    from srv.execution import native_run_access
    from srv.transport.native_control import NativeRequestState

    authorization = "Bearer " + "a" * 43
    binding = SimpleNamespace(runtime_id=RUNTIME, workspace_id=USER)
    token = object()
    valid = False

    def verify_device(_alias, provided):
        """Simulate the verification result with fixed test credentials.

        Production request state and audit binding still use the same implementation.
        """
        assert provided == authorization
        if not valid:
            raise Problem(401, "TEST_DEVICE_DENIED", "Invalid device")
        return binding, token

    monkeypatch.setattr(native_access, "verify_device_token", verify_device)
    runtime_state = NativeRequestState("test")
    request = SimpleNamespace(veriq=runtime_state)
    with pytest.raises(Problem) as error:
        native_access.require_native_device(request, authorization)
    assert error.value.status == 401
    assert (runtime_state.actor, runtime_state.workspace) == ("SYSTEM:UNATTRIBUTED", None)
    valid = True
    assert native_access.require_native_device(request, authorization) == (binding, token)
    assert (runtime_state.actor, runtime_state.workspace) == ("RUNTIME:" + RUNTIME, USER)
    assert audit_actor() == "SYSTEM:UNATTRIBUTED"

    state = NativeRequestState("test")
    service_request = SimpleNamespace(veriq=state, headers={"Authorization": authorization})
    service = SimpleNamespace(account=SimpleNamespace(business_id=SERVICE), token=token)
    valid = False

    def verify_service(_alias, _tokens):
        """Have execution-identity resolution return rejection and a verified actor respectively.

        Check that request attribution is not written early.
        """
        if not valid:
            raise Problem(401, "TEST_SERVICE_DENIED", "Invalid service token")
        return service

    monkeypatch.setattr(native_run_access, "execution_bearer", verify_service)
    authentication = native_run_access._ExecutionAuthentication()
    with pytest.raises(Problem) as error:
        authentication.authenticate(service_request)
    assert error.value.status == 401
    assert (state.actor, state.workspace) == ("SYSTEM:UNATTRIBUTED", None)
    valid = True
    assert authentication.authenticate(service_request) == (service, None)
    assert (state.actor, state.workspace) == ("SERVICE:" + SERVICE, None)
    assert audit_actor() == "SYSTEM:UNATTRIBUTED"


@pytest.mark.parametrize("denied", [False, True])
async def test_mcp_uses_resolved_employee_through_transaction_commit(denied, monkeypatch):
    from asgiref.sync import sync_to_async
    from srv.config.django_setup import setup_django
    from srv.mcp_api import dispatcher
    from srv.operations.audit_context import bind_audit_workspace
    from srv.accounts.auth.oauth import OAuthIdentity
    from srv.mcp_api.catalog import Tool, ToolManifest
    from srv.mcp_api.dispatcher import McpCaller, McpDispatchContext, dispatch_tool
    from srv.core.problem import Problem
    from srv.mcp_api.operations import OrmQueueOperation
    from srv.operations.services import operation_audit

    setup_django()
    from srv.accounts import oauth_orm

    employee = SimpleNamespace(business_id=USER)
    employee_session = SimpleNamespace(business_id=OTHER)
    monkeypatch.setattr(dispatcher, "orm_alias", lambda _: "audit-fixture")
    monkeypatch.setattr(oauth_orm, "resolve_native_oauth", lambda *_: (employee, employee_session))
    committed = []
    audits = []

    async def record(_database, event):
        """Observe the events and actual actors retained by the independent operation audit after commit."""
        audits.append(event)

    monkeypatch.setattr(operation_audit, "_write", record)

    async def transaction(alias, execute, *, lock_installation):
        assert alias == "audit-fixture" and lock_installation

        def run():
            result = execute()
            committed.append(audit_actor())
            return result

        return await sync_to_async(run, thread_sensitive=False)()

    monkeypatch.setattr(dispatcher, "run_orm_transaction", transaction)

    def execute(_alias, _employee_id, _database, _args):
        bind_audit_workspace(OTHER)
        if denied:
            raise Problem(403, "FORBIDDEN", "Permission required")
        return {"actor": audit_actor()}, None

    schema = {"type": "object"}
    probe = OrmQueueOperation(
        operation_id="validateResource",
        input_schema=schema,
        output_schema=schema,
        allowed_output_fields={"actor"},
        enqueue=execute,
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
        settings=object(),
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
    assert committed == ([] if denied else ["USER:" + USER])
    (event,) = audits
    assert (
        event.request_id,
        event.actor_id,
        event.workspace_id,
        event.action,
        event.principal,
    ) == (
        RUNTIME,
        USER,
        OTHER,
        "mcp.403.call.validateresource" if denied else "mcp.200.call.validateresource",
        "USER:" + USER,
    )


async def test_shared_notification_delivery_uses_system_actor(monkeypatch):
    from srv.config.django_setup import setup_django
    from srv.notifications import notification_watcher

    setup_django()
    from srv.notifications.services import inbox_orm

    committed = []

    def deliver(alias):
        committed.append((alias, audit_actor()))

    monkeypatch.setattr(inbox_orm, "poll_native_notification_delivery", deliver)
    watcher = notification_watcher.NotificationWatcher("test-notification-db")
    with use_audit_actor("USER:" + USER):
        await watcher._deliver()
        assert audit_actor() == "USER:" + USER
    assert committed == [("test-notification-db", "SYSTEM:NOTIFICATION_DELIVERY")]

"""审计事件只接受可验证的主体和路由标识。"""

import asyncio
from uuid import uuid4
from contextlib import asynccontextmanager
from contextlib import closing
import sqlite3
from types import SimpleNamespace
from unittest.mock import Mock
from datetime import datetime

from pydantic import SecretStr
import pytest
from sqlalchemy.exc import OperationalError

from veriq_server.audit_context import UNATTRIBUTED
from veriq_server.settings import Settings


def test_operation_audit_policy_uses_verified_membership_scope_for_permission_denials():
    from veriq_server.operation_audit import http_operation_event

    request_id, user_id, workspace_id = (str(uuid4()) for _ in range(3))
    data = {
        "request_id": request_id,
        "actor": "USER:" + user_id,
        "operation": "workspace",
        "method": "GET",
        "workspace_id": workspace_id,
        "oauth": True,
    }
    allowed = http_operation_event(**data, status=200)
    denied = http_operation_event(**data, status=403)
    assert (allowed.request_id, allowed.actor_id, allowed.workspace_id, allowed.action) == (
        request_id,
        user_id,
        workspace_id,
        "http.oauth.200.get.workspace",
    )
    assert (denied.actor_id, denied.workspace_id, denied.action) == (
        user_id,
        workspace_id,
        "http.oauth.403.get.workspace",
    )


def test_unverified_credential_never_sets_audited_source_or_subject():
    from veriq_server.operation_audit import http_operation_event

    event = http_operation_event(
        request_id=str(uuid4()),
        actor=UNATTRIBUTED,
        operation="login",
        method="POST",
        workspace_id=None,
        oauth=True,
        status=401,
    )
    assert (event.actor_id, event.action) == (None, "http.anonymous.401.post.login")


async def test_operation_audit_retries_with_same_event_and_retains_redacted_failure(monkeypatch):
    from veriq_server.operation_audit import http_operation_event
    from veriq_server.services import operation_audit

    event = http_operation_event(
        request_id=str(uuid4()),
        actor="USER:" + str(uuid4()),
        operation="workspace",
        method="PATCH",
        status=409,
        workspace_id=None,
        oauth=False,
    )
    attempts = []
    log = Mock()
    monkeypatch.setattr(operation_audit, "log", log)
    fail_twice = False

    @asynccontextmanager
    async def begin():
        yield SimpleNamespace(add=lambda row: attempts.append(row.id))
        if len(attempts) == 1 or fail_twice:
            raise OperationalError(
                "private statement", "private value", RuntimeError("private error")
            )

    spool = Mock()
    store = SimpleNamespace(
        sessions=SimpleNamespace(begin=begin),
        operation_audit_spool=spool,
        pending_operation_audits=set(),
    )
    await operation_audit.record_operation_audit(store, event)
    spool.append.assert_not_called()
    assert attempts == [event.request_id, event.request_id]
    log.assert_not_called()

    fail_twice = True
    attempts.clear()
    await operation_audit.record_operation_audit(store, event)
    spool.append.assert_called_once()
    log.assert_called_once()
    fields = log.call_args.kwargs
    assert fields["event_id"] == event.request_id
    assert fields["action"] == event.action
    assert fields["actor_id"] == event.actor_id
    assert "private" not in str(fields)


async def test_transport_disconnect_does_not_abort_connected_audit_write(monkeypatch):
    from veriq_server.operation_audit import cli_operation_event
    from veriq_server.services import operation_audit

    started, release, stored = asyncio.Event(), asyncio.Event(), asyncio.Event()
    event = cli_operation_event(str(uuid4()), "doctor", 200)
    spool = Mock()
    connection = SimpleNamespace(operation_audit_spool=spool, pending_operation_audits=set())

    async def in_flight(db, record):
        started.set()
        await release.wait()
        stored.set()

    monkeypatch.setattr(operation_audit, "_write", in_flight)
    request = asyncio.create_task(operation_audit.record_operation_audit(connection, event))
    await started.wait()
    request.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request
    release.set()
    await asyncio.gather(*connection.pending_operation_audits)
    assert stored.is_set()
    spool.append.assert_not_called()


async def test_failed_operation_audits_replay_after_restart_without_crossing_installations(
    tmp_path,
):
    from veriq_server.audit_context import audit_actor, use_audit_actor
    from veriq_server.operation_audit import cli_operation_event, http_operation_event
    from veriq_server.services.operation_audit import (
        defer_operation_audit,
        record_operation_audit,
        replay_operation_audit_batch,
    )
    from veriq_server.services.audit_spool import OperationAuditSpool

    settings = Settings(
        database_url="mysql+asyncmy://audit:private-test-password@127.0.0.1/isolated",
        public_url="http://127.0.0.1:8888",
        environment="development",
        master_key="1" * 64,
        signing_key="2" * 64,
        audit_spool_directory=str(tmp_path / "audit"),
    )
    employee, workspace = str(uuid4()), str(uuid4())
    request = http_operation_event(
        request_id=str(uuid4()),
        actor="USER:" + employee,
        operation="workspace",
        method="PATCH",
        status=403,
        workspace_id=workspace,
        oauth=False,
    )
    command = cli_operation_event(str(uuid4()), "restore", 409)
    attempts = []

    @asynccontextmanager
    async def unavailable():
        yield SimpleNamespace(add=attempts.append)
        raise OperationalError("private statement", "private value", RuntimeError("private error"))

    outage = SimpleNamespace(
        sessions=SimpleNamespace(begin=unavailable),
        operation_audit_spool=OperationAuditSpool(settings),
        pending_operation_audits=set(),
    )
    with use_audit_actor("USER:" + employee):
        await record_operation_audit(outage, request)
    with use_audit_actor("SYSTEM:CLI_RESTORE"):
        await defer_operation_audit(settings, command)
    assert {row.id for row in attempts} == {request.request_id}

    replayed = []

    @asynccontextmanager
    async def recovered():
        yield SimpleNamespace(add=lambda row: replayed.append((row, audit_actor())))

    connected = SimpleNamespace(
        sessions=SimpleNamespace(begin=recovered), operation_audit_spool=None
    )
    connected.operation_audit_spool = OperationAuditSpool(
        settings.model_copy(update={"master_key": SecretStr("4" * 64)})
    )
    await replay_operation_audit_batch(connected)
    assert replayed == []
    connected.operation_audit_spool = OperationAuditSpool(
        settings.model_copy(
            update={"database_url": SecretStr("mysql+asyncmy://audit:private@127.0.0.1/other")}
        )
    )
    await replay_operation_audit_batch(connected)
    assert replayed == []
    rotated = Settings.model_validate(
        {
            **settings.model_dump(),
            "master_key_id": "next",
            "master_key": "5" * 64,
            "previous_master_keys": {settings.master_key_id: settings.master_key},
        }
    )
    connected.operation_audit_spool = OperationAuditSpool(rotated)
    await replay_operation_audit_batch(connected)
    await replay_operation_audit_batch(connected)
    assert len(replayed) == 2
    rows = {row.id: (row, principal) for row, principal in replayed}
    restored, principal = rows[request.request_id]
    assert (
        restored.actor_id,
        restored.workspace_id,
        restored.action,
        restored.created_at,
        principal,
    ) == (
        employee,
        workspace,
        request.action,
        attempts[0].created_at,
        "USER:" + employee,
    )
    assert rows[command.request_id][1] == "SYSTEM:CLI_RESTORE"


async def test_corrupted_audit_record_is_retained_and_cannot_block_subsequent_replays(tmp_path):
    from veriq_server.operation_audit import cli_operation_event
    from veriq_server.services.audit_spool import OperationAuditSpool
    from veriq_server.services.operation_audit import (
        defer_operation_audit,
        replay_operation_audit_batch,
    )

    settings = Settings(
        database_url="mysql+asyncmy://audit:private-test-password@127.0.0.1/isolated",
        public_url="http://127.0.0.1:8888",
        environment="development",
        master_key="1" * 64,
        signing_key="2" * 64,
        audit_spool_directory=str(tmp_path / "audit"),
    )
    corrupt, valid = (cli_operation_event(str(uuid4()), "migrate", 409) for _ in range(2))
    for event in (corrupt, valid):
        await defer_operation_audit(settings, event)
    (path,) = (tmp_path / "audit").glob("*.sqlite3")
    with closing(sqlite3.connect(path)) as file, file:
        file.execute(
            "UPDATE pending SET body = ? WHERE request_id = ?", (b"tampered", corrupt.request_id)
        )

    ids = []

    @asynccontextmanager
    async def recovered():
        yield SimpleNamespace(add=lambda row: ids.append(row.id))

    connected = SimpleNamespace(
        sessions=SimpleNamespace(begin=recovered),
        operation_audit_spool=OperationAuditSpool(settings),
    )
    assert await replay_operation_audit_batch(connected) == 2
    assert await replay_operation_audit_batch(connected) == 0
    assert ids == [valid.request_id]
    with closing(sqlite3.connect(path)) as file:
        assert file.execute("SELECT request_id, rejected FROM pending").fetchall() == [
            (corrupt.request_id, 1)
        ]


@pytest.fixture
def rotated_audit_spools(tmp_path):
    """在同一安装范围内准备现用密钥和两把仍受信任的旧密钥。"""
    from veriq_server.services.audit_spool import OperationAuditSpool

    initial = Settings(
        database_url="mysql+asyncmy://audit:private-test-password@127.0.0.1/isolated",
        public_url="http://127.0.0.1:8888",
        environment="development",
        master_key="1" * 64,
        signing_key="2" * 64,
        audit_spool_directory=str(tmp_path / "private-audit-dir"),
    )
    retained = SecretStr("3" * 64)
    rotated = Settings.model_validate(
        {
            **initial.model_dump(),
            "master_key_id": "active",
            "master_key": "4" * 64,
            "previous_master_keys": {"original": initial.master_key, "retained": retained},
        }
    )
    return (
        OperationAuditSpool(initial),
        OperationAuditSpool(initial.model_copy(update={"master_key": retained})),
        OperationAuditSpool(rotated),
    )


@pytest.mark.parametrize(
    ("fault", "error_type"),
    [("bytes", "DatabaseError"), ("missing-table", "OperationalError"), ("permissions", "OSError")],
)
async def test_unreadable_previous_audit_spool_preserves_other_stores(
    rotated_audit_spools, caplog, fault, error_type
):
    from veriq_server.services.audit_spool import AuditRecord
    from veriq_server.services.operation_audit import replay_operation_audit_batch

    original, retained, active = rotated_audit_spools
    original.append(
        AuditRecord(
            str(uuid4()),
            None,
            None,
            "cli.400.run.doctor",
            "SYSTEM:CLI_DOCTOR",
            datetime(2026, 1, 1),
        )
    )
    (path,) = original.directory.glob("*.sqlite3")
    if fault == "bytes":
        path.write_bytes(b"private-body-marker")
    elif fault == "missing-table":
        with closing(sqlite3.connect(path)) as file, file:
            file.execute("DROP TABLE pending")
            file.execute("CREATE TABLE unrelated (private_label TEXT)")
    else:
        path.chmod(0o644)
    before = path.read_bytes(), path.stat().st_mode, path.stat().st_mtime_ns

    expected = []
    for spool, hour in ((active, 2), (active, 1), (retained, 0)):
        event = AuditRecord(
            str(uuid4()),
            None,
            None,
            "cli.400.run.doctor",
            "SYSTEM:CLI_DOCTOR",
            datetime(2026, 1, 1, hour),
        )
        spool.append(event)
        expected.append((event.request_id, event.occurred_at))
    replayed = []

    @asynccontextmanager
    async def write():
        yield SimpleNamespace(add=lambda row: replayed.append((row.id, row.created_at)))

    connection = SimpleNamespace(
        sessions=SimpleNamespace(begin=write), operation_audit_spool=active
    )
    assert await replay_operation_audit_batch(connection) == 3
    assert await replay_operation_audit_batch(connection) == 0
    assert replayed == expected
    assert (path.read_bytes(), path.stat().st_mode, path.stat().st_mtime_ns) == before
    diagnostics = [
        record.veriq_fields
        for record in caplog.records
        if record.getMessage() == "audit.spool_unavailable"
    ]
    assert len(diagnostics) == 2
    assert all(
        fields["phase"] == "scan" and fields["error_type"] == error_type for fields in diagnostics
    )
    assert "private-" not in repr(diagnostics)


async def test_audit_settlement_failure_does_not_block_other_stores(rotated_audit_spools, caplog):
    from veriq_server.services.audit_spool import AuditRecord
    from veriq_server.services.operation_audit import replay_operation_audit_batch

    original, _, active = rotated_audit_spools
    active_id, next_id, original_id = (str(uuid4()) for _ in range(3))
    for spool, identifiers in ((active, (active_id, next_id)), (original, (original_id,))):
        for identifier in identifiers:
            spool.append(
                AuditRecord(
                    identifier,
                    None,
                    None,
                    "cli.400.run.doctor",
                    "SYSTEM:CLI_DOCTOR",
                    datetime(2026, 1, 1),
                )
            )
        if spool is active:
            (path,) = active.directory.glob("*.sqlite3")

    replayed = []
    damage = b"private-settlement-marker"

    @asynccontextmanager
    async def write():
        yield SimpleNamespace(add=lambda row: replayed.append(row.id))
        if replayed[-1] == active_id:
            path.write_bytes(damage)

    connection = SimpleNamespace(
        sessions=SimpleNamespace(begin=write), operation_audit_spool=active
    )
    assert await replay_operation_audit_batch(connection) == 1
    assert await replay_operation_audit_batch(connection) == 0
    assert replayed == [active_id, original_id]
    assert path.read_bytes() == damage
    diagnostics = [
        record.veriq_fields
        for record in caplog.records
        if record.getMessage() == "audit.spool_unavailable"
    ]
    assert [fields["phase"] for fields in diagnostics] == ["settle", "scan"]
    assert "private-" not in repr(diagnostics)

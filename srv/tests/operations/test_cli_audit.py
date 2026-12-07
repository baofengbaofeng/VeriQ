"""Verify stable records of operator command results and recovery-target protection."""

from argparse import Namespace
from unittest.mock import AsyncMock, Mock

import pytest

from srv.config import cli
from srv.operations.audit_context import audit_actor
from srv.core.problem import Problem


async def test_cli_outcome_uses_registered_name_and_system_actor(monkeypatch):
    settings = object()
    close = AsyncMock()

    async def work(args, remember):
        assert audit_actor() == "SYSTEM:CLI_DOCTOR"
        remember(settings)

    connection = Mock(close=close)
    database = Mock(return_value=connection)
    record = AsyncMock()
    journal = Mock()
    monkeypatch.setattr(cli, "_run", work)
    monkeypatch.setattr(cli, "Database", database)
    monkeypatch.setattr(cli, "record_operation_audit", record)
    monkeypatch.setattr(cli, "log", journal)
    await cli.run(Namespace(command="doctor", ignored_secret="do-not-persist"))
    database.assert_called_once_with(settings)
    close.assert_awaited_once()
    event = record.await_args.args[1]
    assert (event.action, event.actor_id, event.workspace_id) == ("cli.200.run.doctor", None, None)
    assert journal.call_args.kwargs["event_id"] == event.request_id
    assert "do-not-persist" not in repr((journal.call_args, event))


async def test_failed_restore_queues_audit_without_modifying_target(monkeypatch):
    async def work(args, remember):
        remember(object())
        raise Problem(409, "RESTORE_REJECTED", "private data")

    database = Mock()
    journal = Mock()
    defer = AsyncMock()
    monkeypatch.setattr(cli, "_run", work)
    monkeypatch.setattr(cli, "Database", database)
    monkeypatch.setattr(cli, "log", journal)
    monkeypatch.setattr(cli, "defer_operation_audit", defer)
    with pytest.raises(Problem):
        await cli.run(Namespace(command="restore"))
    database.assert_not_called()
    journal.assert_not_called()
    event = defer.await_args.args[1]
    assert event.action == "cli.409.run.restore"
    assert event.actor_id is None and event.workspace_id is None
    assert "private data" not in repr(event)


async def test_successful_migration_drains_the_private_maintenance_audit_queue(monkeypatch):
    """A retry drains prior failures even when API and maintenance use different operating-system accounts."""

    async def work(_args, remember):
        remember(object())

    connection = Mock(close=AsyncMock())
    replay = AsyncMock(side_effect=[2, 1, 0])
    monkeypatch.setattr(cli, "_run", work)
    monkeypatch.setattr(cli, "Database", Mock(return_value=connection))
    monkeypatch.setattr(cli, "record_operation_audit", AsyncMock())
    monkeypatch.setattr(cli, "replay_operation_audit_batch", replay)
    await cli.run(Namespace(command="migrate"))
    assert replay.await_count == 3
    connection.close.assert_awaited_once()

"""Validate the test database configuration and cleanup authorization before connecting."""

from contextlib import nullcontext
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

import database_safety
from database_safety import assert_isolated_database, reset_isolated_tables
from srv.config.settings import Settings


@pytest.mark.parametrize("host", ["localhost", "127.0.0.1", "::1"])
def test_development_database_is_rejected_before_connection(tmp_path, host):
    profile = tmp_path / ".local/share/veriq-dev/veriq.json"
    profile.parent.mkdir(parents=True)
    profile.write_text(
        json.dumps({"database_url": "mysql://dev:secret@localhost/veriq_test"})
    )
    address = f"[{host}]" if ":" in host else host
    with pytest.raises(
        RuntimeError, match="matches the local development database"
    ) as error:
        assert_isolated_database(
            f"mysql://other:hidden@{address}:3306/veriq_test", home=tmp_path
        )
    assert "secret" not in str(error.value)
    assert "hidden" not in str(error.value)
    assert_isolated_database("mysql://test@127.0.0.1:13316/veriq_test", home=tmp_path)


def test_non_test_database_is_rejected(tmp_path):
    with pytest.raises(RuntimeError, match="dedicated veriq_test"):
        assert_isolated_database("mysql://test@localhost/production", home=tmp_path)


async def test_unknown_table_blocks_the_entire_reset(monkeypatch):
    """Make the safety check find a table outside the frozen list.

    Verify that the same connection executes only database-name and table-name queries.
    """
    settings = Settings(
        database_url="mysql://test@reset-test.invalid/veriq_test",
        public_url="http://127.0.0.1:18889",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
    )
    cursor = Mock()
    cursor.fetchone.return_value = ("veriq_test",)
    cursor.fetchall.return_value = [("veriq_users",), ("unexpected_table",)]
    monkeypatch.setattr(
        database_safety,
        "connections",
        {"isolated": SimpleNamespace(cursor=lambda: nullcontext(cursor))},
    )
    monkeypatch.setattr(database_safety, "orm_alias", lambda _settings: "isolated")

    async def invoke(_alias, callback):
        return callback()

    monkeypatch.setattr(database_safety, "run_orm_connection", invoke)
    with pytest.raises(RuntimeError, match="unrecognized tables"):
        await reset_isolated_tables(SimpleNamespace(settings=settings))
    assert [call.args[0] for call in cursor.execute.call_args_list] == [
        "SELECT DATABASE()",
        "SHOW TABLES",
    ]

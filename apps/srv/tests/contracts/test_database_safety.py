"""在连接前验证测试库配置和清理授权。"""

from contextlib import asynccontextmanager
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from database_safety import assert_isolated_database, reset_isolated_tables


@pytest.mark.parametrize("host", ["localhost", "127.0.0.1", "::1"])
def test_development_database_is_rejected_before_connection(tmp_path, host):
    profile = tmp_path / ".local/share/veriq-dev/veriq.json"
    profile.parent.mkdir(parents=True)
    profile.write_text(
        json.dumps({"database_url": "mysql+asyncmy://dev:secret@localhost/veriq_test"})
    )
    address = f"[{host}]" if ":" in host else host
    with pytest.raises(RuntimeError, match="matches the local development database") as error:
        assert_isolated_database(
            f"mysql+pymysql://other:hidden@{address}:3306/veriq_test", home=tmp_path
        )
    assert "secret" not in str(error.value)
    assert "hidden" not in str(error.value)
    assert_isolated_database("mysql+asyncmy://test@127.0.0.1:13316/veriq_test", home=tmp_path)


def test_non_test_database_is_rejected(tmp_path):
    with pytest.raises(RuntimeError, match="dedicated veriq_test"):
        assert_isolated_database("mysql+asyncmy://test@localhost/production", home=tmp_path)


async def test_unknown_table_blocks_the_entire_reset():
    result = SimpleNamespace(scalars=lambda: ["veriq_users", "unexpected_table"])
    connection = SimpleNamespace(execute=AsyncMock(return_value=result))

    @asynccontextmanager
    async def begin():
        yield connection

    engine = SimpleNamespace(url="mysql+asyncmy://test@reset-test.invalid/veriq_test", begin=begin)
    with pytest.raises(RuntimeError, match="unrecognized tables"):
        await reset_isolated_tables(SimpleNamespace(engine=engine))
    assert [str(call.args[0]) for call in connection.execute.await_args_list] == ["SHOW TABLES"]

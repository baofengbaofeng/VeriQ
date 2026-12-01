"""纯配置测试，不连接 MySQL，也不执行迁移或清理。"""

import json

import pytest

from database_safety import assert_isolated_database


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

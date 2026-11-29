"""用两个连续用例读取同一份合成上游配置，核对单个站点改写批准清单后不会污染原文件或下一个站点。"""

import json
import os
from pathlib import Path

import pytest

_ORIGINAL = b'{"schemaVersion":"1.0","engines":[]}'
_CHANGED = b'{"schemaVersion":"1.0","engines":[{"engineVersion":"synthetic-only"}]}'


@pytest.fixture(scope="module")
def shared_approval(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, Path]:
    """为同一模块的两个用例准备固定上游文件，故意跨用例保留以显现共享路径写入，期间不连接数据库。"""
    root = tmp_path_factory.mktemp("approval-isolation")
    source = root / "inventory.json"
    source.write_bytes(_ORIGINAL)
    config = root / "test-env.json"
    config.write_text(
        json.dumps(
            {
                "mysql_dsn": "mysql+asyncmy://test@127.0.0.1:1/veriq_test",
                "approved_engine_inventory_path": str(source),
            }
        ),
        encoding="utf-8",
    )
    return config, source


@pytest.fixture
def configured_site(
    request: pytest.FixtureRequest,
    monkeypatch: pytest.MonkeyPatch,
    shared_approval: tuple[Path, Path],
) -> dict[str, str]:
    """先以合成配置定位上游批准文件，再请求真实站点依赖的环境夹具，使两个测试入口都看到该用例的配置。"""
    monkeypatch.setenv("VERIQ_TEST_ENV_PATH", str(shared_approval[0]))
    return request.getfixturevalue("site_environment")


@pytest.mark.parametrize("overwrite", [True, False], ids=["writer", "next-reader"])
def test_site_approval_is_private_per_case(
    configured_site: dict[str, str], shared_approval: tuple[Path, Path], overwrite: bool
) -> None:
    """模拟站点和独立 Worker 从配置读取同一批准路径，覆盖写入发生后原库存和下一用例原始字节的隔离。"""
    path = Path(configured_site["approved_engine_inventory_path"])
    child_config = json.loads(Path(os.environ["VERIQ_TEST_ENV_PATH"]).read_bytes())
    assert child_config["approved_engine_inventory_path"] == str(path)
    assert child_config["mysql_dsn"] == configured_site["mysql_dsn"]
    if overwrite:
        path.write_bytes(_CHANGED)
        assert path.read_bytes() == _CHANGED
    else:
        assert path.read_bytes() == _ORIGINAL
    assert shared_approval[1].read_bytes() == _ORIGINAL
    assert path != shared_approval[1]


@pytest.mark.parametrize("contents", [None, b"invalid inventory"], ids=["missing", "malformed"])
def test_site_approval_preserves_missing_and_malformed_inputs(
    request: pytest.FixtureRequest,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    contents: bytes | None,
) -> None:
    """缺失或无效库存交给正式批准服务判定，测试配置隔离只保留原有文件状态，不补造有效库存。"""
    upstream = tmp_path / "source-inventory.json"
    if contents is not None:
        upstream.write_bytes(contents)
    config = tmp_path / "source-config.json"
    config.write_text(
        json.dumps({"approved_engine_inventory_path": str(upstream)}), encoding="utf-8"
    )
    monkeypatch.setenv("VERIQ_TEST_ENV_PATH", str(config))
    environment = request.getfixturevalue("site_environment")
    approved = Path(environment["approved_engine_inventory_path"])
    assert approved != upstream
    if contents is None:
        assert not approved.exists()
        approved.write_bytes(_CHANGED)
        assert not upstream.exists()
    else:
        assert approved.read_bytes() == contents
        assert upstream.read_bytes() == contents

"""Read the same synthetic upstream configuration with two consecutive cases.

Verifying that one site rewriting the approval inventory does not pollute the original file or the next site.
"""

import json
import os
from pathlib import Path

import pytest

_ORIGINAL = b'{"schemaVersion":"1.0","engines":[]}'
_CHANGED = b'{"schemaVersion":"1.0","engines":[{"engineVersion":"synthetic-only"}]}'


@pytest.fixture(scope="module")
def shared_approval(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, Path]:
    """Prepare a fixed upstream file for two cases in the same module.

    Intentionally retaining it across cases to expose shared-path writes, connecting to no database.
    """
    root = tmp_path_factory.mktemp("approval-isolation")
    source = root / "inventory.json"
    source.write_bytes(_ORIGINAL)
    config = root / "test-env.json"
    config.write_text(
        json.dumps(
            {
                "mysql_dsn": "mysql://test@127.0.0.1:1/veriq_test",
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
    """First locate the upstream approval file through synthetic configuration.

    Then request the environment fixture the real site depends on so both test entries see this case's configuration.
    """
    monkeypatch.setenv("VERIQ_TEST_ENV_PATH", str(shared_approval[0]))
    return request.getfixturevalue("site_environment")


@pytest.mark.parametrize("overwrite", [True, False], ids=["writer", "next-reader"])
def test_site_approval_is_private_per_case(
    configured_site: dict[str, str], shared_approval: tuple[Path, Path], overwrite: bool
) -> None:
    """Simulate the site and an independent Worker reading the same approval path from configuration.

    Covering isolation of the original inventory and the next case's raw bytes after a write.
    """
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
    """Hand missing or invalid inventory to the formal approval service.

    Test-configuration isolation preserves only the original file state and does not fabricate valid inventory.
    """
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

"""The server compilation executor checks all files of the approved release before starting Node.

Retaining stable error codes the job coordinator can handle on failure.
"""

from hashlib import sha256
import json

import pytest

from srv.config.settings import Settings, load_settings


def test_release_roots_preserve_frozen_engine_versions(tmp_path, monkeypatch):
    """After explicitly configuring multi-version directories.

    Historical jobs read only their frozen version's directory, while the current version can still use the
    single-release path during transition.
    """
    from srv.execution.server_compiler import ServerCompileError, configured_release_path

    current, historical = tmp_path / "current", tmp_path / "historical"
    monkeypatch.setenv("VERIQ_SERVER_COMPILER_RELEASE_DIRS", json.dumps({"0.1.0": str(historical)}))
    settings = load_settings(
        tmp_path / "unconfigured.json",
        {
            "database_url": "mysql://test:test@localhost/veriq_test",
            "public_url": "https://veriq.example.test",
            "master_key": "ab" * 32,
            "signing_key": "cd" * 32,
            "validation_engine_version": "0.2.0",
            "server_compiler_release_dir": str(current),
        },
    )
    assert configured_release_path(settings, "0.2.0") == current
    assert configured_release_path(settings, "0.1.0") == historical
    with pytest.raises(ServerCompileError, match="SERVER_COMPILER_NOT_CONFIGURED"):
        configured_release_path(settings, "0.3.0")


@pytest.mark.asyncio
async def test_refuses_modified_engine_before_compilation(tmp_path):
    """The release manifest approves specific bytes.

    Replacing any member cannot obtain compilation permission or produce publishable results through a
    still-valid filename.
    """
    from srv.execution.server_compiler import ServerCompileError, compile_snapshot

    release = tmp_path / "release"
    release.mkdir()
    files = {}
    for name in ("package.json", "package-lock.json", "dependencies.json", "engine/compiler.tgz"):
        path = release / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"original")
        files[name] = {"path": name, "sizeBytes": 8, "sha256": sha256(b"original").hexdigest()}
    (release / "package.json").write_bytes(b"modified")
    settings = Settings.model_validate(
        {
            "database_url": "mysql://test:test@localhost/veriq_test",
            "public_url": "https://veriq.example.test",
            "master_key": "ab" * 32,
            "signing_key": "cd" * 32,
            "server_compiler_release_dir": str(release),
            "server_compiler_node_path": str(tmp_path / "node"),
            "server_compiler_npm_cli_path": str(tmp_path / "npm-cli.js"),
            "server_compiler_tsx_path": str(tmp_path / "tsx" / "dist" / "loader.mjs"),
        }
    )
    with pytest.raises(ServerCompileError, match="ENGINE_RELEASE_HASH_MISMATCH"):
        await compile_snapshot(
            settings,
            {"files": list(files.values()), "engineVersion": "0.1.0"},
            {"engineVersion": "0.1.0"},
            connected=False,
        )


@pytest.mark.asyncio
async def test_refuses_local_dependencies_outside_inventory(tmp_path):
    """Even when the release manifest includes a lock file.

    Offline installation cannot read arbitrary host paths it declares; only the approved local vendor archive may be
    read.
    """
    from srv.execution.server_compiler import ServerCompileError, compile_snapshot

    release = tmp_path / "release"
    release.mkdir()
    (release / "engine").mkdir()
    content = {
        "package.json": json.dumps({"dependencies": {"sample": "file:../elsewhere"}}).encode(),
        "package-lock.json": b'{"lockfileVersion":3,"packages":{}}',
        "dependencies.json": b"[]",
        "engine/compiler.tgz": b"unused",
    }
    for name, data in content.items():
        (release / name).write_bytes(data)
    settings = Settings.model_validate(
        {
            "database_url": "mysql://test:test@localhost/veriq_test",
            "public_url": "https://veriq.example.test",
            "master_key": "ab" * 32,
            "signing_key": "cd" * 32,
            "server_compiler_release_dir": str(release),
        }
    )
    engine = {
        "engineVersion": "0.1.0",
        "files": [
            {"path": name, "sizeBytes": len(data), "sha256": sha256(data).hexdigest()}
            for name, data in content.items()
        ],
    }
    with pytest.raises(ServerCompileError, match="UNSAFE_ENGINE_LOCK"):
        await compile_snapshot(settings, engine, {"engineVersion": "0.1.0"}, connected=False)

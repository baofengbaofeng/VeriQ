"""Static staging tests pass real directories and files through an independent process.

They verify the full physical closure, old-resource replacement, and symlink rejection.

A copied public file is deliberately absent from the Vite graph, preventing the module graph from being
mistaken for the release inventory.

All inputs are confined to the temporary workspace and do not modify the developer's already-built admin
console. Illegal targets must be rejected before any write. Failure assertions check original directory bytes,
ensuring bad input cannot destroy the previous valid staging.
"""

from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(name="site")
def site_fixture(tmp_path: Path) -> tuple[Path, Path, Path]:
    """Prepare a legal entry, a real module graph, and worker bytes outside the graph.

    Keep one stale fingerprint resource as a cleanup probe; only an inventory drawn from all regular files can
    satisfy both opposing release requirements at once.

    source and target use the sole production-specified relative paths. The temporary root carries a minimal
    project marker, which must not permit arbitrary target directories. The target's old file proves successful
    publication leaves no stale resources.

    """
    source = tmp_path / "apps/web/dist"
    target = tmp_path / "srv/static/dist"
    for path in (source / "assets", source / ".vite", target):
        path.mkdir(parents=True)
    (tmp_path / "package.json").write_text('{"name":"veriq","version":"0.1.0"}')
    (source / "index.html").write_text('<script src="/assets/app.js"></script>')
    (source / "assets/app.js").write_text("export const ready = true;")
    (source / "worker.js").write_text("self.onmessage = () => {};")
    (source / ".vite/manifest.json").write_text(
        '{"index.html":{"file":"assets/app.js","isEntry":true}}'
    )
    (target / "stale.js").write_text("old bytes")
    return tmp_path, source, target


def _stage(root: Path, target: Path | None = None) -> subprocess.CompletedProcess[str]:
    """Use the public staging command with an explicit build identity and test root.

    Diagnostics are preserved by the subprocess for caller assertions; this helper replaces neither file copying nor
    inventory generation, so real path protection and publication results remain observable.

    The target override parameter is used only to verify strict allowlist rejection. commit uses a full hexadecimal
    identity so identity validation does not first mask file tests.

    """
    command = [
        sys.executable,
        str(ROOT / "scripts/stage_web.py"),
        "--root",
        str(root),
        "--commit",
        "a" * 40,
        "--build-id",
        "acceptance",
    ]
    if target is not None:
        command += ["--target", str(target)]
    return subprocess.run(command, capture_output=True, text=True, check=False)


def test_stage_inventories_graph_externals_and_removes_old_files(site) -> None:
    """Successful staging must list the entry, the Vite graph, and graph-unreferenced workers.

    It also writes the raw manifest byte hash into the four-field build identity; old resources must not become part of
    this artifact even if their names look legal.

    Hash computation reads bytes from disk without reserializing the inventory. Every entry verifies length and
    digest at once, avoiding filename-only checks.

    """
    root, source, target = site
    result = _stage(root)
    assert result.returncode == 0, result.stderr
    raw = (target / "static-manifest.json").read_bytes()
    inventory = json.loads(raw)
    assert {entry["path"] for entry in inventory["files"]} == {
        "index.html",
        ".vite/manifest.json",
        "assets/app.js",
        "worker.js",
    }
    for entry in inventory["files"]:
        content = (source / entry["path"]).read_bytes()
        assert entry["sha256"] == sha256(content).hexdigest()
        assert entry["sizeBytes"] == len(content)
    assert not (target / "stale.js").exists()
    assert json.loads((target / "build-info.json").read_bytes()) == {
        "version": "0.1.0",
        "commit": "a" * 40,
        "buildId": "acceptance",
        "staticManifestHash": sha256(raw).hexdigest(),
    }


@pytest.mark.parametrize("attack", ["source-link", "directory-link", "target-link", "wrong-target"])
def test_stage_rejects_unsafe_paths_before_replacing_previous_site(site, attack) -> None:
    """Symlinks in source files, source directories, or target paths must be rejected.

    Callers must also be unable to change the cleanup target to an arbitrary directory; after failure the old site keeps
    its original bytes, proving checks happen before destructive replacement.

    External files serve as link probes and must not be copied into the public site. The target link points at another
    valuable directory, and cleanup must not follow the link.

    """
    root, source, target = site
    outside = root / "outside"
    outside.mkdir()
    (outside / "kept.txt").write_text("private")
    selected = None
    if attack == "source-link":
        (source / "secret.txt").symlink_to(outside / "kept.txt")
    elif attack == "directory-link":
        (source / "linked").symlink_to(outside, target_is_directory=True)
    elif attack == "target-link":
        target.rename(target.with_name("previous"))
        target.symlink_to(outside, target_is_directory=True)
    else:
        selected = outside
    result = _stage(root, selected)
    assert result.returncode != 0
    assert "Unsafe" in result.stderr
    assert (outside / "kept.txt").read_text() == "private"
    previous = target.with_name("previous") if attack == "target-link" else target
    assert (previous / "stale.js").read_text() == "old bytes"

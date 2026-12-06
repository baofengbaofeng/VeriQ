"""Copy the sole frontend build directory into the package staging directory, then validate and replace old assets.

The calling entry point holds the build lock, and standalone invocations use the same lock, so concurrent builds cannot
mix files with different identities. Only ordinary files that have already been checked are copied, and symbolic links
are not followed. Any candidate validation failure preserves the previous staging directory. Atomic publication of the
formal output is the separate responsibility of build_release.
"""

import argparse
import fcntl
from hashlib import sha256
import json
import os
from typing import Any
from pathlib import Path
import shutil
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
# Direct invocation resolves server modules from the checked-out repository.
# pylint: disable-next=wrong-import-position
from srv.release_support import files, safe_path, validate_static


def _stage_inventory(candidate: Path, inputs: dict[str, Path]) -> bytes:
    """Copy each published asset and persist the exact digest inventory for the build identity."""
    records = []
    for name, path in inputs.items():
        if name in {"static-manifest.json", "build-info.json"}:
            continue
        content = path.read_bytes()
        destination = candidate / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)
        records.append(
            {
                "path": name,
                "sha256": sha256(content).hexdigest(),
                "sizeBytes": len(content),
            }
        )
    raw = (
        json.dumps(
            {"schemaVersion": "1.0", "files": records},
            sort_keys=True,
            separators=(",", ":"),
        )
        + "\n"
    ).encode()
    (candidate / "static-manifest.json").write_bytes(raw)
    return raw


def stage_web(root: Path, commit: str, build_id: str, target: Path | None = None) -> dict[str, Any]:
    """Stage only from web/dist to the fixed package asset directory and restore the old directory if replacement fails.

    The target override can only repeat the same allowlisted path. root must be an absolute canonical path, and path
    aliases cannot expand the cleanup scope. This build rewrites both metadata files and does not accept the old
    identity inside the Vite directory. The candidate resides on the same filesystem as the target, so a directory
    rename cannot degrade into a copy. The previous backup is deleted only after the new directory is usable. This is
    not a hot-swap protocol for a public serving directory, and no production service runs during the build.
    """
    root = root.absolute()
    safe_path(root)
    source = root / "web/dist"
    expected = root / "srv/static/dist"
    if target is not None and target.absolute() != expected:
        raise ValueError("Unsafe frontend staging target")
    safe_path(expected)
    inputs = files(source)
    if not {"index.html", ".vite/manifest.json"} <= inputs.keys():
        raise ValueError("Missing frontend index or Vite manifest")
    version = json.loads((root / "package.json").read_bytes())["version"]
    expected.parent.mkdir(parents=True, exist_ok=True)
    candidate = Path(tempfile.mkdtemp(prefix=".stage-", dir=expected.parent))
    backup = candidate.with_name(candidate.name + "-previous")
    try:
        raw = _stage_inventory(candidate, inputs)
        info = {
            "version": version,
            "commit": commit,
            "buildId": build_id,
            "staticManifestHash": sha256(raw).hexdigest(),
        }
        (candidate / "build-info.json").write_text(
            json.dumps(info, sort_keys=True) + "\n", encoding="utf-8"
        )
        validate_static(candidate, version)
        try:
            if expected.exists():
                expected.rename(backup)
            candidate.rename(expected)
        except BaseException:
            if backup.exists() and not expected.exists():
                backup.rename(expected)
            raise
        return info
    finally:
        for owned in (candidate, backup):
            if owned.exists():
                shutil.rmtree(owned)


def main() -> None:
    """Resolve the explicit identity before acquiring the workspace build lock and publish no success marker on failure.

    The standalone staging entry point resolves the explicit identity before acquiring the workspace build lock, returns
    an English diagnostic on failure, and publishes no success marker; the pipeline calls stage_web directly, and an
    outer layer holds the same lock across the entire build phase. flock uses non-blocking mode and fails explicitly on
    conflict rather than waiting for another build. The lock file lives in the fixed work directory and rejects link
    replacement.
    """
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--target", type=Path)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--build-id", required=True)
    args = parser.parse_args()
    try:
        lock = args.root / "work/build.lock"
        safe_path(lock)
        lock.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as stream:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            print(json.dumps(stage_web(args.root, args.commit, args.build_id, args.target)))
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.exit(1, f"Frontend staging failed: {error}\n")


if __name__ == "__main__":
    main()

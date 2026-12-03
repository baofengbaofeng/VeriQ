"""Read the canonical sample sources, verify repository-compatible copies, and write this build's source inventory.

A normal release reads the tracked canonical sample modules and JSON assets, verifies the repository-compatible copies,
and writes the source inventory for this build without creating business receipts, rewriting sources, or relying on a
running service or Git queries. The canonical source is the Python package, and both the API and CLI read the same
resource after installation. The repository copy does not participate in runtime, and a difference fails the release
rather than silently choosing one of them. The inventory is written only to the work directory controlled by the build
entry point and adds no generated files to the package directory.
"""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import stat
import tempfile
from typing import Any

ASSETS = ("catalog", "dataset", "fixture", "flow", "case", "suite", "environment")
MODULES = ("__init__.py", "bootstrap.py", "platform_http.py", "resources.py")
DATA = ("data/manifest.json", *(f"data/assets/{name}.json" for name in ASSETS))


def _read(root: Path, name: str) -> bytes:
    """Read only ordinary source files in the agreed directory and reject symbolic links and oversized files.

    Reject symbolic links at every level so package resources and repository-compatible copies cannot point to other
    content through path aliases, and cap file size so unexpectedly large files cannot enter the release source
    inventory.
    """
    path = root / name
    current = path
    while current != root.parent:
        if current.is_symlink():
            raise ValueError("Sample source cannot contain symbolic links")
        current = current.parent
    if not stat.S_ISREG(path.stat().st_mode):
        raise ValueError("Sample source must be a regular file")
    with path.open("rb") as source:
        raw = source.read(2 * 1024 * 1024 + 1)
    if len(raw) > 2 * 1024 * 1024:
        raise ValueError("Sample source exceeded limit")
    return raw


def stage_examples(root: Path, output: Path) -> dict[str, Any]:
    """Generate traceable module and data hashes; compatible JSON must match the canonical package byte for byte.

    A normal release generates traceable module and data hashes, and compatible JSON must be byte-for-byte identical to
    the canonical package. Output is allowed only at an ordinary path under the current repository work directory, and
    the inventory does not claim that the code was compiled or accepted by business tests. Source files remain fully
    tracked, which prevents source-binding drift at the end of a normal build. The wheel's own RECORD and the existing
    release source binding remain the integrity basis. Missing files, differences, invalid manifests, or unsafe output
    all fail before the wheel build. This function is called by the orchestrator holding the release lock; the
    standalone entry point only generates a standalone inventory file.
    """
    root = root.absolute()
    work = root / "work"
    output = output.absolute()
    if not output.is_relative_to(work) or output == work:
        raise ValueError("Sample inventory output must be under repository work")
    for parent in (output, *output.parents):
        if parent.is_symlink():
            raise ValueError("Sample inventory output cannot traverse symbolic links")
        if parent == root:
            break
    package = root / "srv/examples"
    records: list[dict[str, Any]] = []
    for name in (*MODULES, *DATA):
        raw = _read(package, name)
        if name in DATA:
            json.loads(raw)
            legacy_name = name.removeprefix("data/")
            if raw != _read(root / "fixtures/sample-workspace", legacy_name):
                raise ValueError("Repository sample copy differs from canonical package")
        records.append(
            {
                "path": "srv/examples/" + name,
                "sha256": sha256(raw).hexdigest(),
                "sizeBytes": len(raw),
            }
        )
    manifest = json.loads(_read(package, "data/manifest.json"))
    if manifest.get("schemaVersion") != "1.0" or manifest.get("order") != list(ASSETS):
        raise ValueError("Canonical sample manifest order differs")
    result = {"schemaVersion": "1.0", "files": records}
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=output.parent, delete=False
    ) as target:
        temporary = Path(target.name)
        try:
            json.dump(result, target, ensure_ascii=False, indent=4, sort_keys=True)
            target.write("\n")
            target.flush()
            os.fsync(target.fileno())
            os.replace(temporary, output)
        finally:
            temporary.unlink(missing_ok=True)
    return result


def main() -> None:
    """Read fixed sample sources and write to an explicit work subpath without apps, compilers, tests, or network.

    The standalone source-inventory entry point reads only the fixed sample sources and writes the result to an explicit
    work subpath without running the application, compiler, tests, or the network; an actual normal release should call
    this phase through build_release under a unified source identity.
    """
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    try:
        stage_examples(args.root, args.output or args.root / "work/examples-source-inventory.json")
        print("Sample source inventory staged")
    except (OSError, ValueError, TypeError, AttributeError):
        parser.exit(1, "Sample source staging failed\n")


if __name__ == "__main__":
    main()

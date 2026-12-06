"""The pure-standard-library integrity checks shared by build tools cover formal wheels, source archives.

Static staging. They avoid a dependency in the Hatch isolated environment on server modules that are not yet installed;
the runtime is re-validated by the reviewed production static reader.

Path checks run before copying and must not resolve first and lose link information. Inventory hashes bind the raw JSON
bytes, so serialization order is not changed during checking. The file set here must include out-of-graph workers,
fonts, and publicly copied resources.
"""

from collections.abc import Collection
from hashlib import sha256
import json
import mimetypes
from pathlib import Path
import re
import stat
from typing import Any, cast

TRACE_VIEWER_DOCUMENTS = frozenset({"trace-viewer/index.html", "trace-viewer/snapshot.html"})
_GUIDE_INDEX = "guides/index.html"
_GUIDE_CATALOG = "guides/browser/catalog.json"
_GUIDE_ASSETS = {
    _GUIDE_INDEX,
    _GUIDE_CATALOG,
    "guides/guide.css",
    "guides/guide.js",
    "guides/index.js",
}


def browser_guide_files(root: Path) -> frozenset[str]:
    """Read the browser catalog and return the fixed assets and registered article paths."""
    catalog_path = root / _GUIDE_CATALOG
    safe_path(catalog_path)
    catalog = json.loads(catalog_path.read_bytes())
    if not isinstance(catalog, list) or not catalog:
        raise ValueError("Invalid browser guide catalog")
    expected = set(_GUIDE_ASSETS)
    for group in catalog:
        if (
            not isinstance(group, dict)
            or not isinstance(group.get("pages"), list)
            or not group["pages"]
        ):
            raise ValueError("Invalid browser guide group")
        for page in group["pages"]:
            identifier = page.get("id") if isinstance(page, dict) else None
            if not isinstance(identifier, str) or not re.fullmatch(
                r"[a-z][a-z0-9-]{0,79}", identifier
            ):
                raise ValueError("Invalid browser guide identifier")
            path = f"guides/browser/{identifier}.html"
            if path in expected:
                raise ValueError("Duplicate browser guide document")
            expected.add(path)
    return frozenset(expected)


def guide_documents(root: Path, published: Collection[str]) -> frozenset[str]:
    """Allow HTML from the catalog only when the entire installed guide inventory matches."""
    guide_files = {name for name in published if name.startswith("guides/")}
    if not guide_files:
        return frozenset()
    if not _GUIDE_ASSETS <= guide_files:
        raise ValueError("Missing browser guide asset")
    if guide_files != browser_guide_files(root):
        raise ValueError("Unlisted or missing browser guide file")
    return frozenset(name for name in guide_files if name.endswith(".html"))


def safe_path(path: Path) -> None:
    """Check the target and parent directories level by level, rejecting any symlink component and special node.

    Allowing a not-yet-created regular target; the caller must first constrain the root directory and relative path, and
    must not mistake this function for write authorization at arbitrary locations.

    Missing parents may be created by a protected build directory. Existing nodes may only be regular files and
    directories. FIFOs, devices, and sockets cannot enter the copy or hashing flow.
    """
    for candidate in (path, *path.parents):
        if candidate.is_symlink():
            raise ValueError("Unsafe linked release path")
        if candidate.exists() and not (
            candidate.is_dir() or stat.S_ISREG(candidate.stat().st_mode)
        ):
            raise ValueError("Unsafe special release path")


def files(root: Path) -> dict[str, Path]:
    """Enumerate all regular files in the directory and preserve POSIX relative paths, rejecting links.

    Dangerous URL characters, and dot segments; hidden build material is also included in the inventory, so outputs
    outside the module graph are not omitted by filter rules.

    Sorting ensures identical input produces stable inventory bytes. Directories themselves do not become inventory
    entries but must still pass the safety check. Empty directories carry no runtime code and do not affect the complete
    file closure.
    """
    safe_path(root)
    if not root.is_dir():
        raise ValueError("Missing frontend directory")
    result: dict[str, Path] = {}
    for path in sorted(root.rglob("*")):
        safe_path(path)
        relative = path.relative_to(root).as_posix()
        if any(c in relative for c in ("\\", "%", "\x00", "?", "#", ":")):
            raise ValueError("Unsafe release filename")
        if path.is_file():
            result[relative] = path
    return result


def validate_static(root: Path, version: str) -> dict[str, Any]:
    """Formal artifacts must simultaneously satisfy the full inventory, four-field identity, Vite reference closure.

    An explicit HTML allowlist; any byte or path mismatch is rejected. This check needs no Git, database, or application
    runtime dependencies.

    The real directory set exactly equals the inventory set, preventing leftover assets from sneaking in. metadata is
    the only file not listed in the inventory, avoiding circular hashing. Build identity accepts no unknown fields, and
    the version matches the Python project. The Vite graph cannot replace the physical inventory and only adds import
    integrity constraints. Booleans cannot pass integer type checks as lengths. MIME judgment is the same as the
    production service, and additional HTML must not be public.
    """
    actual = files(root)
    required = {"index.html", ".vite/manifest.json", "static-manifest.json", "build-info.json"}
    if not required <= actual.keys():
        raise ValueError("Missing frontend release metadata or index")
    raw = actual["static-manifest.json"].read_bytes()
    info = _build_identity(actual["build-info.json"], raw, version)
    published = _verify_inventory(actual, raw)
    _verify_vite_graph(actual[".vite/manifest.json"], published)
    for name in published - (
        {"index.html"} | TRACE_VIEWER_DOCUMENTS | guide_documents(root, published)
    ):
        mime, encoding = mimetypes.guess_type(name)
        if Path(name).suffix.lower() in {".html", ".htm", ".shtml", ".xhtml", ".xht"} or (
            encoding is None
            and (mime or "").partition(";")[0].strip().lower()
            in {"text/html", "application/xhtml+xml"}
        ):
            raise ValueError("Additional frontend HTML is forbidden")
    return info


def _build_identity(path: Path, raw_manifest: bytes, version: str) -> dict[str, Any]:
    """Validate the build metadata and its binding to the full static inventory."""
    info = json.loads(path.read_bytes())
    if (
        set(info) != {"version", "commit", "buildId", "staticManifestHash"}
        or info["version"] != version
    ):
        raise ValueError("Invalid frontend build identity")
    commit = info["commit"]
    build_id = info["buildId"]
    if not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40,64}", commit):
        raise ValueError("Invalid frontend build identity")
    if not isinstance(build_id, str) or not 1 <= len(build_id) <= 120:
        raise ValueError("Invalid frontend build identity")
    if info["staticManifestHash"] != sha256(raw_manifest).hexdigest():
        raise ValueError("Invalid frontend build identity")
    return cast(dict[str, Any], info)


def _verify_inventory(actual: dict[str, Path], raw: bytes) -> set[str]:
    """Verify the exact installed inventory and return its admitted relative names."""
    inventory = json.loads(raw)
    if set(inventory) != {"schemaVersion", "files"} or inventory["schemaVersion"] != "1.0":
        raise ValueError("Invalid frontend inventory")
    published = set()
    for entry in inventory["files"]:
        if not isinstance(entry, dict) or set(entry) != {"path", "sha256", "sizeBytes"}:
            raise ValueError("Invalid frontend inventory entry")
        name = entry["path"]
        if not isinstance(name, str) or name in published or name not in actual:
            raise ValueError("Invalid frontend inventory path")
        content = actual[name].read_bytes()
        size = entry["sizeBytes"]
        if not isinstance(size, int) or isinstance(size, bool) or size != len(content):
            raise ValueError("Frontend size mismatch")
        if entry["sha256"] != sha256(content).hexdigest():
            raise ValueError("Frontend hash mismatch")
        published.add(name)
    if published != actual.keys() - {"static-manifest.json", "build-info.json"}:
        raise ValueError("Frontend inventory is not complete")
    return published


def _verify_vite_graph(path: Path, published: set[str]) -> None:
    """Ensure all build graph outputs and references resolve within the admitted inventory."""
    graph = json.loads(path.read_bytes())
    if not isinstance(graph, dict) or graph.get("index.html", {}).get("isEntry") is not True:
        raise ValueError("Missing frontend Vite entry")
    for entry in graph.values():
        if not isinstance(entry, dict) or entry.get("file") not in published:
            raise ValueError("Invalid frontend Vite output")
        for field in ("css", "assets", "imports", "dynamicImports"):
            values = entry.get(field, [])
            allowed = graph if field in {"imports", "dynamicImports"} else published
            if not isinstance(values, list) or any(
                not isinstance(v, str) or v not in allowed for v in values
            ):
                raise ValueError("Invalid frontend Vite reference")

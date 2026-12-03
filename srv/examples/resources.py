"""Installed example resources are read only through importlib.resources from fixed JSON files inside the package.

The API and the standard-library importer share the same bytes and dependency order and do not look for alternative
resources from the current working directory or request-supplied paths.

The file hashes describe the actual source code carried with the package and do not represent compilation success or
independent trust approval. The manifest cannot specify new paths; this module explicitly constrains the seven asset
names and dependency order. On read failure it stops serving the sample rather than generating default assets or faking
validation receipts.
"""

from hashlib import sha256
from importlib.resources import files
import json
from typing import Any
from uuid import UUID

ASSET_ORDER = ("catalog", "dataset", "fixture", "flow", "case", "suite", "environment")
KINDS = ("ELEMENT_CATALOG", "DATASET", "FIXTURE", "FLOW", "CASE", "SUITE", "ENVIRONMENT")
DATA_PATHS = ("manifest.json", *(f"assets/{key}.json" for key in ASSET_ORDER))


def sample_package() -> dict[str, Any]:
    """Return standard JSON data objects and actual file hashes that callers can safely serialize to an authenticated.

    Employee. The content contains no machine configuration, filesystem paths, or credentials; fixed UUIDs are only
    template aliases that must be rewritten on import.

    importlib Traversable applies to both installation directories and supported package resource reads. Each file has a
    read limit, and invalid JSON, manifest deviation, or kind mismatch fails immediately. Returned values are freshly
    parsed objects, so the caller's URL/role replacement does not modify in-package templates. sourceInventory does not
    grant publish permission; real compilation is still performed by the existing protocol.
    """
    root = files("srv.examples").joinpath("data")
    documents: dict[str, Any] = {}
    inventory: dict[str, str] = {}
    for name in DATA_PATHS:
        with root.joinpath(*name.split("/")).open("rb") as source:
            raw = source.read(2 * 1024 * 1024 + 1)
        if len(raw) > 2 * 1024 * 1024:
            raise ValueError("Sample resource exceeded the package limit")
        documents[name] = json.loads(raw)
        inventory[name] = sha256(raw).hexdigest()
    manifest = documents["manifest.json"]
    if manifest.get("schemaVersion") != "1.0" or manifest.get("order") != list(ASSET_ORDER):
        raise ValueError("Invalid bundled sample manifest")
    aliases = manifest.get("versionAliases", {})
    if set(aliases) != {*ASSET_ORDER, "adapter", "business", "fixture-secret"}:
        raise ValueError("Invalid bundled sample aliases")
    for value in aliases.values():
        UUID(value)
    if len(set(aliases.values())) != len(aliases):
        raise ValueError("Duplicate bundled sample alias")
    assets = {key: documents[f"assets/{key}.json"] for key in ASSET_ORDER}
    for key, kind in zip(ASSET_ORDER, KINDS, strict=True):
        if (
            assets[key].get("kind") != kind
            or assets[key].get("document", {}).get("schemaVersion") != "1.0"
        ):
            raise ValueError("Invalid bundled sample resource kind")
    return {
        "schemaVersion": "1.0",
        "manifest": manifest,
        "assets": assets,
        "sourceInventory": inventory,
    }

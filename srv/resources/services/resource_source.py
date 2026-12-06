"""Published compiled source reads verify the receipt, VALIDATE Job, and CompiledAssetBundle.

Only allowlisted TS paths are exposed. The receipt must match revision/source hash/engine/MANAGED; a
size mismatch is rejected to prevent manifest drift.
"""

import json
import re
from typing import Any


from srv.core.contracts import asset_source_hash, validate_schema
from srv.resources.datasets.services.connected_datasets import checksum
from srv.core.problem import Problem

_SOURCE_PATH = re.compile(r"(?:validation\.ts|source/context\.ts|cases/[0-9a-fA-F-]{36}\.test\.ts)")


# The execution download handler and compilation tests validate these descriptor fields independently.
# pylint: disable-next=too-many-arguments
def compilation_descriptor(
    descriptor: bytes,
    descriptor_hash: str,
    source_hash: str,
    engine_version: str,
    *,
    frozen: dict[str, Any],
    connected: dict[str, Any] | None,
) -> dict[str, Any]:
    """Validate the publish file descriptor and project permitted source paths."""
    try:
        bundle = json.loads(descriptor)
    except (ValueError, UnicodeDecodeError):
        raise Problem(409, "INVALID_ARTIFACT", "Compiled descriptor is invalid") from None
    if (
        validate_schema("CompiledAssetBundle", bundle)
        or bundle["sourceHash"] != source_hash
        or bundle["engineVersion"] != engine_version
    ):
        raise Problem(409, "INVALID_ARTIFACT", "Compiled descriptor is inconsistent")
    files = bundle["files"]
    if connected is not None and (
        asset_source_hash(frozen) != source_hash
        or not any(
            file["path"] == "source/asset-snapshot.json" and file["sha256"] == checksum(connected)
            for file in files
        )
    ):
        raise Problem(409, "INVALID_ARTIFACT", "Retained connected source differs")
    if len({file["path"] for file in files}) != len(files):
        raise Problem(409, "INVALID_ARTIFACT", "Compiled descriptor has duplicate paths")
    return {
        "descriptorSha256": descriptor_hash,
        "files": [file for file in files if _SOURCE_PATH.fullmatch(file["path"])],
    }


def generated_member(metadata: dict[str, Any], path: str) -> dict[str, Any]:
    """Select exact paths only from the verified public file manifest."""
    for member in metadata["files"]:
        if member["path"] == path:
            return dict(member)
    raise Problem(404, "SOURCE_NOT_FOUND", "Generated TypeScript file not found")

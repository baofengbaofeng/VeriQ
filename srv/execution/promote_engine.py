"""The operator-explicit promotion entry validates every candidate file.

It appends an approved version through the existing issuer→inventory authority-lock protocol. Build
CI does not call this module, and a different identity for the same version is always rejected,
avoiding reinterpretation of old signed bundles and publish receipts.

The private key is read only by the existing authority loader configured by the operator and never
enters the candidate directory. Candidate build and approved promotion are separate actions. The
candidate is prechecked before the authority lock and revalidated after acquiring it, without
occupying any database transaction.
"""

import argparse
import asyncio
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import tempfile
from typing import Any

from srv.bundles.authority import authority_guard
from srv.core.contracts import canonical_bytes, validate_schema
from srv.execution.services.engines import ApprovedEngines
from srv.config.settings import Settings, load_settings


def _validate_candidate(settings: Settings, candidate: Path) -> tuple[bytes, dict[str, Any], str]:
    """Read the candidate's bounded inventory and verify each file's path, length, and digest.

    Return the raw inventory actually read this time and the canonical identity; both passes use the
    same verifier, preventing a file changed while waiting for the authority lock from being masked
    by an old in-memory entry.

    The returned byte snapshot is only for comparing input identity and does not represent approval
    or modification of the candidate directory. Synchronous file validation has no background worker,
    so a task cancellation cannot perform inventory replacement late.
    """
    if not settings.approved_engine_inventory_path:
        raise ValueError("Approved inventory path is required")
    if any(path.is_symlink() for path in (candidate, *candidate.parents)):
        raise ValueError("Unsafe engine candidate path")
    inventory = candidate / "inventory.json"
    if inventory.is_symlink():
        raise ValueError("Unsafe candidate inventory")
    with inventory.open("rb") as stream:
        raw = stream.read(2 * 1024 * 1024 + 1)
    document = json.loads(raw)
    if (
        len(raw) > 2 * 1024 * 1024
        or validate_schema("ApprovedEngineInventoryV1", document)
        or len(document["engines"]) != 1
    ):
        raise ValueError("A single valid candidate engine is required")
    version = document["engines"][0]["engineVersion"]
    entry, identity = ApprovedEngines(settings, raw).require(version)
    total = 0
    for member in entry["files"]:
        total += member["sizeBytes"]
        if total > 128 * 1024 * 1024:
            raise ValueError("Candidate engine exceeds runtime size limit")
        if not re.fullmatch(
            r"(?:package\.json|package-lock\.json|dependencies\.json|engine/compiler\.tgz|vendor/[A-Za-z0-9_.-]+\.tgz)",
            member["path"],
        ):
            raise ValueError("Unsafe engine member path")
        path = candidate / member["path"]
        if any(part.is_symlink() for part in (path, *path.parents)) or not path.is_file():
            raise ValueError("Unsafe engine member")
        if path.stat().st_size != member["sizeBytes"]:
            raise ValueError("Engine candidate size mismatch")
        content = path.read_bytes()
        if len(content) != member["sizeBytes"] or sha256(content).hexdigest() != member["sha256"]:
            raise ValueError("Engine candidate content mismatch")
    return raw, entry, identity


def _write_inventory(target: Path, current: dict[str, Any]) -> None:
    if any(path.is_symlink() for path in (target, *target.parents)):
        raise ValueError("Unsafe approved inventory path")
    descriptor, name = tempfile.mkstemp(prefix=".inventory-", dir=target.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(canonical_bytes(current))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
        directory = os.open(target.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)


async def promote_engine(settings: Settings, candidate: Path) -> str:
    """Validate one candidate release's paths, bytes, and strict inventory.

    Holding the existing dual authority lock, reread the current approved manifest and append the new
    identity; an existing version may only fully match the original entry, otherwise an immutable
    identity conflict is rejected.

    The candidate directory must have no symlink components. Even if the current manifest sits beside
    a read-only release directory, the lock lives in the writable issuer state directory. fsync on
    the file and parent directory ensures durability after atomic replacement. Keeping old entries
    lets previously frozen bundles and receipts continue verifying under the original version.
    Promoting the same bytes again is idempotent and does not rewrite the manifest.
    """
    approved_path = settings.approved_engine_inventory_path
    if not approved_path:
        raise ValueError("Approved inventory path is required")
    selected_raw, entry, identity = _validate_candidate(settings, candidate)
    version = entry["engineVersion"]
    async with authority_guard(settings, False) as (_, approved):
        current_raw, _, _ = _validate_candidate(settings, candidate)
        if current_raw != selected_raw:
            raise ValueError("Engine candidate changed while waiting for authority")
        current = json.loads(approved.raw or b"null")
        if validate_schema("ApprovedEngineInventoryV1", current):
            raise ValueError("Current approved inventory is invalid")
        versions = [engine["engineVersion"] for engine in current["engines"]]
        if len(versions) != len(set(versions)):
            raise ValueError("Current approved inventory has duplicate versions")
        for existing in current["engines"]:
            if existing["engineVersion"] == version:
                if canonical_bytes(existing) != canonical_bytes(entry):
                    raise ValueError("Engine version identity is immutable")
                return identity
        current["engines"].append(entry)
        if validate_schema("ApprovedEngineInventoryV1", current):
            raise ValueError("Approved inventory limit exceeded")
        _write_inventory(Path(approved_path), current)
    return identity


def main() -> None:
    """The operator must explicitly provide external configuration and the candidate directory.

    Success outputs only public summaries of approved entries; any configuration, file, or authority
    error uses fixed English diagnostics, avoiding printing database addresses or issuer private
    keys to the terminal.

    The command does not generate an issuer, replace configuration selection, or automatically
    republish resources. Configuration switching should happen separately after the new release is
    installed on all target Runtimes.
    """
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--candidate", type=Path, required=True)
    args = parser.parse_args()
    try:
        print(asyncio.run(promote_engine(load_settings(args.config), args.candidate)))
    # Keep credentials and filesystem details out of operator diagnostics for every backend failure.
    except Exception:  # pylint: disable=broad-exception-caught
        parser.exit(
            1,
            "Engine promotion failed. Check candidate integrity, immutable identity and operator configuration.\n",
        )


if __name__ == "__main__":
    main()

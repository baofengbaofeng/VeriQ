"""Engine release tests verify new snapshot selection and unchanged old versions separately.

Operator promotion's immutable identity constraints are also covered; the tests use synthetic issuers and real
file bytes, never access production keys, and never declare test inventory as a production-approved release.

Snapshot inputs outside the database have no dependency references, so no SQL results need to be simulated.
Promotion uses the real asynchronous authority lock and atomic file replacement.
"""

import asyncio
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
from uuid import uuid4

import pytest

from srv.bundles import authority
from srv.bundles.issuer import Issuer
from srv.config.settings import Settings
from srv.execution.promote_engine import promote_engine
from srv.persistence.django_orm import orm_alias
from srv.resources.services.resource import SnapshotTarget
from srv.resources.services.validation_orm import freeze_validation_draft


def test_new_engine_selection_changes_source_hash_without_mutating_old_snapshot() -> None:
    """A new selection affects only subsequently frozen snapshots and sourceHash.

    The old development engine version remains by default, and previously returned snapshot bytes stay unchanged, so old
    signed bundles, Jobs, and release receipts are not reinterpreted when service configuration changes.

    Dependency-free directory assets let the test focus on actual snapshot logic. Both freezes use the same resource,
    revision, and document; the only change is the engine selection.

    """
    config = Settings(
        database_url="mysql://unused:unused@127.0.0.1:1/veriq_unused",
        public_url="https://veriq.example",
        master_key="a" * 64,
        signing_key="b" * 64,
    )
    alias = orm_alias(config)
    employee = str(uuid4())
    target = SnapshotTarget(
        workspace_id=str(uuid4()),
        resource_id=str(uuid4()),
        kind="ELEMENT_CATALOG",
        revision=1,
        content={
            "kind": "ELEMENT_CATALOG",
            "document": {
                "schemaVersion": "1.0",
                "elements": [{"key": "save", "locator": {"by": "veriqId", "value": "save"}}],
            },
        },
    )
    previous = freeze_validation_draft(alias, config, employee, target)
    frozen = json.dumps(previous, sort_keys=True)
    current = freeze_validation_draft(
        alias, config.model_copy(update={"validation_engine_version": "1.0.0"}), employee, target
    )
    assert previous["engineVersion"] == "0.1.0"
    assert current["engineVersion"] == "1.0.0"
    assert current["sourceHash"] != previous["sourceHash"]
    assert json.dumps(previous, sort_keys=True) == frozen
    assert current == {**previous, "engineVersion": "1.0.0", "sourceHash": current["sourceHash"]}


@pytest.fixture(name="promotion")
def promotion_fixture(tmp_path: Path):
    """Operator promotion must add a new version to the existing approved list.

    The same version with different bytes must be rejected while keeping the original file; a real synthetic
    issuer drives the test through the same issuer and inventory lock protocol as concurrent Bundle exports.

    Lengths and digests of the four candidate files are computed from actual bytes. An initially empty inventory
    means no release is approved yet, so no fictional old approval records are needed.

    """
    issuer = tmp_path / "issuer/issuer.json"
    Issuer.initialize(issuer)
    approved = tmp_path / "approved.json"
    approved.write_text('{"schemaVersion":"1.0","engines":[]}')
    settings = Settings(
        database_url="mysql://unused:unused@localhost/veriq_unused",
        public_url="https://veriq.example",
        master_key="a" * 64,
        signing_key="b" * 64,
        bundle_issuer_path=str(issuer),
        approved_engine_inventory_path=str(approved),
    )
    candidate = tmp_path / "candidate"
    candidate.mkdir()
    entries = []
    for name in [
        "package.json",
        "package-lock.json",
        "dependencies.json",
        "engine/compiler.tgz",
    ]:
        path = candidate / name
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b"test-only")
        entries.append({"path": name, "sha256": sha256(b"test-only").hexdigest(), "sizeBytes": 9})
    engine = {
        "engineVersion": "0.1.0",
        "compilerVersion": "0.1.0",
        "runnerSdkVersion": "0.1.0",
        "dependencies": [],
        "files": entries,
    }
    inventory = candidate / "inventory.json"
    inventory.write_text(json.dumps({"schemaVersion": "1.0", "engines": [engine]}))
    return settings, candidate, engine, approved


async def test_promotion_retains_old_version_and_rejects_same_version_different_bytes(
    promotion,
) -> None:
    """When an operator adds a version, old approval entries are retained.

    A duplicate version may succeed idempotently only with identical canonical bytes; changing the compiler
    identity must be rejected even if file digests are unchanged, preventing historical receipts from being
    reinterpreted as a different release.

    Two successful promotions establish the old and new candidate versions. After the conflict failure, approved
    file bytes are compared directly to confirm no partial write.

    """
    settings, candidate, engine, approved = promotion
    inventory = candidate / "inventory.json"
    await promote_engine(settings, candidate)
    engine["engineVersion"] = "1.0.0"
    inventory.write_text(json.dumps({"schemaVersion": "1.0", "engines": [engine]}))
    await promote_engine(settings, candidate)
    before = approved.read_bytes()
    assert [item["engineVersion"] for item in json.loads(before)["engines"]] == [
        "0.1.0",
        "1.0.0",
    ]
    engine["compilerVersion"] = "9.0.0"
    inventory.write_text(json.dumps({"schemaVersion": "1.0", "engines": [engine]}))
    with pytest.raises(ValueError, match="immutable"):
        await promote_engine(settings, candidate)
    assert approved.read_bytes() == before


async def test_promotion_waits_for_issuer_guard_and_cancellation_keeps_inventory(
    promotion, monkeypatch
) -> None:
    """When a real operator lock blocks promotion, cancelling the task must keep the original inventory.

    It must also release the later-opened file descriptor, after which a new promotion can still complete; the observer
    only records real open_lock calls and does not replace flock or fake the wait result.

    An external descriptor simulates concurrent issuer maintenance. An event handshake confirms the task under test
    actually enters the authority lock path. Cancellation leaves no background inventory replacement that runs later.

    """
    settings, candidate, _, approved = promotion
    before = approved.read_bytes()
    path = Path(settings.bundle_issuer_path).with_suffix(".lock")
    descriptor = authority.open_lock(path)
    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    opened = asyncio.Event()
    loop = asyncio.get_running_loop()
    original = authority.open_lock

    def observed(value):
        result = original(value)
        loop.call_soon_threadsafe(opened.set)
        return result

    monkeypatch.setattr(authority, "open_lock", observed)
    task = asyncio.create_task(promote_engine(settings, candidate))
    try:
        await asyncio.wait_for(opened.wait(), 2)
        assert not task.done()
        assert approved.read_bytes() == before
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        os.close(descriptor)
    monkeypatch.setattr(authority, "open_lock", original)
    await promote_engine(settings, candidate)
    assert len(json.loads(approved.read_bytes())["engines"]) == 1


@pytest.mark.parametrize("changed", ["inventory", "file"])
async def test_promotion_rechecks_candidate_after_waiting_for_guard(
    promotion, monkeypatch, changed
) -> None:
    """The candidate is verified before acquiring the authority lock.

    If its inventory or a same-length file changes while waiting for the real issuer lock, promotion must be rejected;
    approved files keep original bytes, avoiding a success report for a corrupted or replaced candidate.

    The observer only establishes a handshake for the real open_lock and does not replace the OS file lock. Inventory
    changes keep a legal structure, and file changes keep the original length, isolating identity and digest checks.

    """
    settings, candidate, engine, approved = promotion
    before = approved.read_bytes()
    descriptor = authority.open_lock(Path(settings.bundle_issuer_path).with_suffix(".lock"))
    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    opened = asyncio.Event()
    loop = asyncio.get_running_loop()
    original = authority.open_lock

    def observed(path):
        result = original(path)
        loop.call_soon_threadsafe(opened.set)
        return result

    monkeypatch.setattr(authority, "open_lock", observed)
    task = asyncio.create_task(promote_engine(settings, candidate))
    try:
        await asyncio.wait_for(opened.wait(), 2)
        assert not task.done()
        if changed == "inventory":
            engine["compilerVersion"] = "9.0.0"
            (candidate / "inventory.json").write_text(
                json.dumps({"schemaVersion": "1.0", "engines": [engine]})
            )
        else:
            (candidate / "package.json").write_bytes(b"tampered!")
        os.close(descriptor)
        descriptor = -1
        with pytest.raises(ValueError, match="candidate"):
            await task
        assert approved.read_bytes() == before
    finally:
        if descriptor >= 0:
            os.close(descriptor)
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)

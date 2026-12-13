"""Verify recovery preconditions with the real static inventory and a minimal private snapshot.

Recording the first access attempt before any database driver establishes a connection.

The snapshot, configuration, and external materials all come from the current test's temporary directory, and the
archive's independent confirmation digest covers only the manifest bytes finally written.
"""

import dataclasses
import datetime
import decimal
import hashlib
import json
import os
import pathlib
import selectors
import stat
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
from collections.abc import Iterator
from typing import Any, Never

import boto3
import pytest
from botocore.stub import Stubber

import srv
from srv.persistence import recovery
from srv.persistence.schema_integrity import packaged_heads
from srv.config import settings
from srv.resources import snapshot_io
from srv.config import published_site as static
from srv.operations.services.audit_spool import OperationAuditSpool

_DSN = "mysql://synthetic-recovery:synthetic-recovery-password@db.invalid/veriq_synthetic"
_BUCKET = "synthetic-recovery-target"
_ACTIVE = "13" * 32
_HISTORY = "26" * 32
_SIGNING = "39" * 32
_DIFFERENT = "47" * 32
_ARTIFACT = "file-artifacts/example/payload.bin"
_ARTIFACT_BYTES = b"synthetic FILE payload\x00"
_HEAD_FILE = "tables/veriq_schema_version.jsonl"
_HEAD_COLUMNS = [
    "id",
    "version_num",
    "deleted",
    "created_by",
    "created_at",
    "updated_by",
    "updated_at",
]
_MATERIAL_BYTES = b"synthetic issuer material\n"


@dataclasses.dataclass(frozen=True)
class _RecoveryCase:
    """Hold one recovery's source, target configuration, and independent receipt.

    Variants replace only the input under test and still run through the same public recovery entry point.
    """

    source: pathlib.Path
    target: settings.Settings
    configuration: pathlib.Path
    digest: str


class _DatabaseAccessError(RuntimeError):
    """Mark that recovery has reached the database connection boundary.

    Tests can then distinguish a target prerequisite rejection from a path genuinely about to require
    database service.
    """


@dataclasses.dataclass
class _DatabaseTrap:
    """Record the count and raise a fixed error before the Django connection calls the actual MySQL driver.

    The caller never obtains a connection or query result.
    """

    database: SimpleNamespace
    attempts: int = 0

    def refuse_connection(self, *args: object, **kwargs: object) -> Never:
        """Record the connection attempt after recovery logic crosses all local checks.

        Raise an exception containing only a fixed sentinel, preventing the driver from performing network
        or database operations.
        """
        # Discard the connection arguments passed by the real dialect; the sentinel records only the access
        # count, and synthetic credentials or connection information must not enter assertions or diagnostics.
        del args, kwargs
        self.attempts += 1
        raise _DatabaseAccessError("SYNTHETIC_DB_ACCESS_ATTEMPT")


def _refuse_s3_client(configuration: settings.Settings) -> Never:
    """These snapshots contain only ordinary artifacts.

    A local check that unexpectedly creates an object-storage client must fail immediately, avoiding
    credential discovery or any service call.
    """
    # Configuration received at the client boundary is not read; deleting the reference ensures this unexpected
    # path leaves only a fixed assertion failure.
    del configuration
    raise AssertionError("Recovery accessed the S3 client during a local-only check")


@pytest.fixture(name="database_trap")
def _database_trap(
    recovery_case: _RecoveryCase, monkeypatch: pytest.MonkeyPatch, django_db_blocker
) -> Iterator[_DatabaseTrap]:
    """Record access at the real mysqlclient entry point and refuse before actual networking.

    The test provides no engine or session attributes for other frameworks.
    """
    import MySQLdb

    trap = _DatabaseTrap(SimpleNamespace(settings=recovery_case.target))
    monkeypatch.setattr(recovery, "s3_client", _refuse_s3_client)
    monkeypatch.setattr(MySQLdb, "connect", trap.refuse_connection)
    with django_db_blocker.unblock():
        yield trap


def _config_bytes(configuration: settings.Settings) -> bytes:
    """Reuse real configuration serialization to preserve the database address and key bytes.

    The return value is written only to the current case's exclusive private file and used for digest
    verification.
    """
    return (json.dumps(settings.operator_config_values(configuration.model_dump())) + "\n").encode()


def _head_bytes(head: str) -> bytes:
    """Construct a single-row payload for the migration table from independently specified tagged column values.

    The archived-head variant can verify column values separately after re-confirming integrity.
    """
    row = {
        "id": {"kind": "json", "value": 71},
        "version_num": {"kind": "json", "value": head},
        "deleted": {"kind": "json", "value": 0},
        "created_by": {"kind": "json", "value": "SYSTEM:ORIGINAL_RELEASE"},
        "created_at": {"kind": "datetime", "value": "2025-08-06T12:34:56.123456"},
        "updated_by": {"kind": "json", "value": "SYSTEM:DJANGO"},
        "updated_at": {"kind": "datetime", "value": "2026-11-07T13:35:57.234567"},
    }
    return (json.dumps(row) + "\n").encode()


def _identity(raw: bytes) -> dict[str, str | int]:
    """Return the independently read payload byte size and digest so receipts.

    Archive verification use the bytes on disk, and content replacement can explicitly preserve or update confirmation
    information.
    """
    return {"size": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}


def _write_manifest(source: pathlib.Path, manifest: dict[str, Any]) -> str:
    """Write the manifest after all payloads are on disk, and return an independent digest from the saved raw bytes.

    Variants updating the manifest use the same format.
    """
    path = source / "manifest.json"
    path.unlink(missing_ok=True)
    snapshot_io.private_file(path, (json.dumps(manifest, indent=2) + "\n").encode())
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _archive_manifest(case: _RecoveryCase) -> dict[str, Any]:
    """Read the manifest written only by the current test as an editable object.

    Declared fields can be changed individually without replacing program validation or rebuilding the
    entire archive.
    """
    manifest: dict[str, Any] = json.loads((case.source / "manifest.json").read_bytes())
    return manifest


def _replace_payload(case: _RecoveryCase, name: str, raw: bytes) -> _RecoveryCase:
    """Write a variant payload and synchronize the inner and outer digests.

    The returned new receipt lets the test reach the semantic gate instead of being blocked by an
    earlier byte check.
    """
    (case.source / name).write_bytes(raw)
    manifest = _archive_manifest(case)
    manifest["files"][name] = _identity((case.source / name).read_bytes())
    return dataclasses.replace(case, digest=_write_manifest(case.source, manifest))


@pytest.fixture(name="recovery_case")
def _recovery_case(
    tmp_path: pathlib.Path, static_package: pathlib.Path, request: pytest.FixtureRequest
) -> _RecoveryCase:
    """Generate a private archive from the currently installed migration head and the production static-load result.

    Source artifacts, target artifacts, and external-material configuration use non-overlapping roots.

    Each payload is written individually before its size and digest are computed, and the manifest is created last.
    Ordinary artifact bytes carry no business data; keys and database addresses are synthetic.
    """
    source = tmp_path / "snapshot"
    source.mkdir(mode=0o700)
    (source / "file-artifacts").mkdir(mode=0o700)
    configuration = tmp_path / "operator" / "restore.json"
    target = settings.Settings.model_validate(
        {
            "database_url": _DSN,
            **getattr(request, "param", {}),
            "public_url": "https://recovery.invalid",
            "master_key_id": "active",
            "master_key": _ACTIVE,
            "previous_master_keys": {"historical": _HISTORY},
            "signing_key": _SIGNING,
            "artifact_directory": str(tmp_path / "target-artifacts"),
            "bundle_issuer_path": str(tmp_path / "target-materials" / "issuer.json"),
        }
    )
    snapshot_io.private_file(configuration, _config_bytes(target))
    archived = target.model_copy(
        update={
            "artifact_directory": str(tmp_path / "source-artifacts"),
            "bundle_issuer_path": str(tmp_path / "source-materials" / "issuer.json"),
        }
    )
    heads = packaged_heads()
    assert len(heads) == 1
    published = static.load_published_site(target)
    assert published is not None and published.root == static_package
    payloads = {
        "configuration.json": _config_bytes(archived),
        _HEAD_FILE: _head_bytes(heads[0]),
        _ARTIFACT: _ARTIFACT_BYTES,
        "issuer.json": _MATERIAL_BYTES,
    }
    files = {}
    for name, raw in payloads.items():
        snapshot_io.private_file(source / name, raw)
        files[name] = _identity((source / name).read_bytes())
    manifest = {
        "format": "veriq-backup-2",
        "serverVersion": srv.__version__,
        "schemaHeads": list(heads),
        "buildInfo": published.build_info,
        "tables": {
            "veriq_schema_version": {
                "file": _HEAD_FILE,
                "rows": 1,
                "columns": _HEAD_COLUMNS,
                "nextId": 10000,
            }
        },
        "materials": {"issuer": "issuer.json"},
        "keyFingerprints": {
            "active": hashlib.sha256(bytes.fromhex(_ACTIVE)).hexdigest(),
            "historical": hashlib.sha256(bytes.fromhex(_HISTORY)).hexdigest(),
        },
        "signingKeyFingerprint": hashlib.sha256(bytes.fromhex(_SIGNING)).hexdigest(),
        "artifactBackend": target.artifact_backend,
        "s3Objects": [],
        "s3Tombstones": [],
        "files": files,
    }
    return _RecoveryCase(source, target, configuration, _write_manifest(source, manifest))


def _tree_state(root: pathlib.Path) -> dict[str, tuple[int, str]]:
    """Compare the file tree before and after rejection using the mode and content digest of the root and descendants.

    Detecting mode changes when the target is the sandbox root directory.

    Directories record only mode, links record only a digest of the link text, and file contents do not appear in
    assertion differences.
    """
    state = {".": (root.lstat().st_mode, "")}
    for path in root.rglob("*"):
        mode = path.lstat().st_mode
        identity = ""
        if stat.S_ISLNK(mode):
            identity = hashlib.sha256(str(path.readlink()).encode()).hexdigest()
        elif stat.S_ISREG(mode):
            identity = hashlib.sha256(path.read_bytes()).hexdigest()
        state[path.relative_to(root).as_posix()] = (mode, identity)
    return state


async def _restore(case: _RecoveryCase, trap: _DatabaseTrap, **flags: bool) -> None:
    """Pass the archive digest, target configuration.

    Default operator confirmations through the public recovery entry point; each scenario can override confirmations
    individually to test recovery prerequisites.
    """
    confirmations = {
        "services_stopped": True,
        "allow_restore": True,
        "confirm_empty_target": True,
        "allow_s3_inventory": False,
        **flags,
    }
    await recovery.restore(
        trap.database,
        case.target,
        case.source,
        expected_digest=case.digest,
        configuration_path=case.configuration,
        **confirmations,
    )


async def _assert_restore_refused(
    case: _RecoveryCase,
    trap: _DatabaseTrap,
    reason: str,
    **flags: bool,
) -> None:
    """Check the rejection reason from the public recovery entry point exactly.

    Then verify the driver-call count and the entire synthetic directory tree; unexpected database access
    fails the test.
    """
    root = case.configuration.parent.parent
    before = _tree_state(root)
    with pytest.raises(ValueError) as refusal:
        await _restore(case, trap, **flags)
    assert str(refusal.value) == reason
    assert trap.attempts == 0
    assert _tree_state(root) == before


async def test_untouched_archive_reaches_database_trap(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap
) -> None:
    """An ordinary archive passes all local gates and reaches the connection sentinel exactly once.

    Target directories and external materials keep their original state before connection.
    """
    root = recovery_case.source.parent
    before = _tree_state(root)
    with pytest.raises(_DatabaseAccessError, match="^SYNTHETIC_DB_ACCESS_ATTEMPT$"):
        await _restore(recovery_case, database_trap)
    assert database_trap.attempts == 1
    assert _tree_state(root) == before


@pytest.mark.parametrize(
    "recovery_case", [{"artifact_backend": "S3", "artifact_s3_bucket": _BUCKET}], indirect=True
)
async def test_empty_s3_archive_requires_inventory_permission(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap
) -> None:
    """Verify that an object-storage deployment, even with no objects or tombstones in the archive.

    Must obtain operator permission to inventory the target bucket before continuing later recovery checks.
    """
    await _assert_restore_refused(
        recovery_case, database_trap, "RESTORE_S3_LIST_PERMISSION_CONFIRMATION_REQUIRED"
    )


@pytest.mark.parametrize(
    "recovery_case", [{"artifact_backend": "S3", "artifact_s3_bucket": _BUCKET}], indirect=True
)
@pytest.mark.parametrize("occupied", [True, False], ids=["occupied", "empty"])
async def test_empty_s3_archive_checks_target_bucket_before_database(
    recovery_case: _RecoveryCase,
    database_trap: _DatabaseTrap,
    monkeypatch: pytest.MonkeyPatch,
    occupied: bool,
) -> None:
    """Simulate target buckets with and without objects through controlled client responses.

    Verify that only an empty bucket proceeds to database validation while a non-empty bucket is rejected early.
    """
    client = boto3.Session().client(
        "s3", region_name="us-east-1", aws_access_key_id="synthetic", aws_secret_access_key="test"
    )
    monkeypatch.setattr(recovery, "s3_client", lambda _: client)
    with Stubber(client) as stubber:
        stubber.add_response(
            "list_objects_v2",
            {
                "IsTruncated": False,
                "KeyCount": int(occupied),
                "Contents": [{"Key": "unrelated-object"}] if occupied else [],
            },
            {"Bucket": _BUCKET, "MaxKeys": 1},
        )
        if occupied:
            await _assert_restore_refused(
                recovery_case, database_trap, "RESTORE_S3_TARGET_NOT_EMPTY", allow_s3_inventory=True
            )
        else:
            before = _tree_state(recovery_case.source.parent)
            with pytest.raises(_DatabaseAccessError):
                await _restore(recovery_case, database_trap, allow_s3_inventory=True)
            assert database_trap.attempts == 1
            assert _tree_state(recovery_case.source.parent) == before
        stubber.assert_no_pending_responses()


@pytest.mark.parametrize("history", ["object", "tombstone"])
async def test_file_restore_with_s3_history_still_requires_inventory(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap, history: str
) -> None:
    """Verify that a deployment defaulting to local files must still obtain permission to inventory the target bucket.

    Before recovery can continue if the archive contains historical object-storage data or tombstones.
    """
    manifest = _archive_manifest(recovery_case)
    key = "historical/object"
    if history == "object":
        path = "s3-artifacts/" + key
        snapshot_io.private_file(recovery_case.source / path, _ARTIFACT_BYTES)
        manifest["files"][path] = _identity(_ARTIFACT_BYTES)
        manifest["s3Objects"] = [{"key": key, "file": path, **_identity(_ARTIFACT_BYTES)}]
    else:
        manifest["s3Tombstones"] = [key]
    changed = dataclasses.replace(
        recovery_case, digest=_write_manifest(recovery_case.source, manifest)
    )
    await _assert_restore_refused(
        changed, database_trap, "RESTORE_S3_LIST_PERMISSION_CONFIRMATION_REQUIRED"
    )


@pytest.mark.parametrize(
    "overrides",
    [
        pytest.param({"master_key": _DIFFERENT}, id="archived-active-bytes"),
        pytest.param(
            {"previous_master_keys": {"historical": _DIFFERENT}}, id="archived-history-bytes"
        ),
        pytest.param({"signing_key": _DIFFERENT}, id="archived-signing-bytes"),
    ],
)
async def test_restore_rejects_archived_key_material_mismatch(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap, overrides: dict[str, Any]
) -> None:
    """Replace only one key's valid bytes in the archive and recompute both digest levels.

    The target configuration stays matched, and recovery must still refuse before connecting due to
    key-material mismatch.
    """
    raw = (recovery_case.source / "configuration.json").read_bytes()
    archived = settings.Settings.model_validate({**json.loads(raw), **overrides})
    changed = _replace_payload(recovery_case, "configuration.json", _config_bytes(archived))
    await _assert_restore_refused(changed, database_trap, "BACKUP_KEY_MATERIAL_MISMATCH")


@pytest.mark.parametrize(
    "scenario", ["writers-not-stopped", "relative", "existing", "inside-file-root"]
)
async def test_backup_rejects_unsafe_request_before_database(
    recovery_case: _RecoveryCase,
    database_trap: _DatabaseTrap,
    monkeypatch: pytest.MonkeyPatch,
    scenario: str,
) -> None:
    """Change the quiescence declaration or destination properties respectively to check early backup rejection.

    Neither existing directory content nor empty target candidates may be affected by any write.
    """
    root = recovery_case.source.parent
    existing = root / "existing-backup"
    snapshot_io.private_file(existing / "sentinel.bin", b"existing backup bytes")
    monkeypatch.chdir(root)
    destination = {
        "writers-not-stopped": root / "new-backup",
        "relative": pathlib.Path("relative-backup"),
        "existing": existing,
        "inside-file-root": pathlib.Path(recovery_case.target.artifact_directory) / "nested-backup",
    }[scenario]
    reason = (
        "BACKUP_DESTINATION_INSIDE_ARTIFACT_ROOT"
        if scenario == "inside-file-root"
        else "BACKUP_REQUIRES_QUIESCENT_NEW_ABSOLUTE_DIRECTORY"
    )
    before = _tree_state(root)
    with pytest.raises(ValueError) as refusal:
        await recovery.backup(
            database_trap.database,
            recovery_case.target,
            destination,
            services_stopped=scenario != "writers-not-stopped",
            configuration_path=recovery_case.configuration,
        )
    assert str(refusal.value) == reason
    assert database_trap.attempts == 0
    assert _tree_state(root) == before


@pytest.mark.parametrize("missing", ["services_stopped", "allow_restore", "confirm_empty_target"])
async def test_restore_requires_every_confirmation(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap, missing: str
) -> None:
    """With the same valid archive, withdraw one confirmation at a time.

    Verify the other two cannot substitute for the missing declaration and do not trigger a target write
    or connection.
    """
    await _assert_restore_refused(
        recovery_case, database_trap, "RESTORE_EXPLICIT_CONFIRMATION_REQUIRED", **{missing: False}
    )


async def test_restore_rejects_relative_source(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Pass a genuinely existing relative path from the archive's parent directory.

    Verify the rejection comes from the absolute-source requirement while the digest and other
    confirmations still use the valid archive.
    """
    monkeypatch.chdir(recovery_case.source.parent)
    relative = dataclasses.replace(recovery_case, source=pathlib.Path(recovery_case.source.name))
    await _assert_restore_refused(relative, database_trap, "RESTORE_EXPLICIT_CONFIRMATION_REQUIRED")


async def test_restore_rejects_wrong_manifest_receipt(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap
) -> None:
    """Keep the real manifest bytes unchanged and submit another length-compliant digest.

    Verify that an independent receipt cannot confirm other content and writes no target.
    """
    wrong_receipt = dataclasses.replace(recovery_case, digest="0" * 64)
    await _assert_restore_refused(wrong_receipt, database_trap, "BACKUP_MANIFEST_DIGEST_MISMATCH")


async def test_restore_rejects_edited_manifest_with_original_receipt(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap
) -> None:
    """Append still-parseable whitespace to the valid manifest and reuse the original digest.

    Verify the gate binds actual bytes, not reformatted object content.
    """
    manifest = recovery_case.source / "manifest.json"
    manifest.write_bytes(manifest.read_bytes() + b"\n")
    await _assert_restore_refused(recovery_case, database_trap, "BACKUP_MANIFEST_DIGEST_MISMATCH")


@pytest.mark.parametrize(
    ("field", "value"),
    [
        pytest.param("format", "veriq-backup-1", id="format"),
        pytest.param("serverVersion", "99.0.0", id="server-version"),
        pytest.param("schemaHeads", ["0000_synthetic"], id="declared-migration-head"),
    ],
)
async def test_restore_rejects_incompatible_archive_version(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap, field: str, value: object
) -> None:
    """After refreshing the outer digest, change the snapshot format, server version.

    Or declared migration head individually so each scenario is rejected precisely at the version-compatibility gate.
    """
    manifest = _archive_manifest(recovery_case)
    manifest[field] = value
    changed = dataclasses.replace(
        recovery_case, digest=_write_manifest(recovery_case.source, manifest)
    )
    await _assert_restore_refused(changed, database_trap, "BACKUP_VERSION_INCOMPATIBLE")


async def test_restore_rejects_valid_but_different_static_build(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap, static_package: pathlib.Path
) -> None:
    """Keep the complete static inventory and artifact bytes.

    Replacing only with another successfully loadable build identity, verifying recovery must match the complete release
    metadata.
    """
    build_info = static_package / "build-info.json"
    replacement = {**json.loads(build_info.read_bytes()), "buildId": "synthetic-alternate-build"}
    build_info.write_text(json.dumps(replacement), encoding="utf-8")
    published = static.load_published_site(recovery_case.target)
    assert published is not None and published.build_info == replacement
    assert published.build_info != _archive_manifest(recovery_case)["buildInfo"]
    await _assert_restore_refused(recovery_case, database_trap, "BACKUP_VERSION_INCOMPATIBLE")


@pytest.mark.parametrize(
    "overrides",
    [
        pytest.param(
            {"artifact_backend": "S3", "artifact_s3_bucket": "synthetic-unused"},
            id="storage-backend",
        ),
        pytest.param({"master_key_id": "another-id"}, id="active-id"),
        pytest.param({"master_key": _DIFFERENT}, id="active-bytes"),
        pytest.param({"previous_master_keys": {"another-id": _HISTORY}}, id="historical-id"),
        pytest.param({"previous_master_keys": {"historical": _DIFFERENT}}, id="historical-bytes"),
        pytest.param({"signing_key": _DIFFERENT}, id="signing-bytes"),
    ],
)
async def test_restore_rejects_incompatible_target_configuration(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap, overrides: dict[str, object]
) -> None:
    """Change one effective target setting while keeping the original archive and receipt.

    Verify that backend, key identifiers, and different bytes under the same identifier all participate
    in matching.
    """
    raw = recovery_case.configuration.read_bytes()
    target = settings.Settings.model_validate({**json.loads(raw), **overrides})
    recovery_case.configuration.write_bytes(_config_bytes(target))
    changed = dataclasses.replace(recovery_case, target=target)
    await _assert_restore_refused(changed, database_trap, "BACKUP_CONFIG_KEYS_INCOMPATIBLE")


async def test_restore_rejects_same_size_payload_edit(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap
) -> None:
    """Replace the first byte of an ordinary artifact while keeping the original length and confirmation digest.

    Verifying actual content validation cannot be bypassed by equal payload size.
    """
    modified = b"X" + _ARTIFACT_BYTES[1:]
    assert len(modified) == len(_ARTIFACT_BYTES) and modified != _ARTIFACT_BYTES
    (recovery_case.source / _ARTIFACT).write_bytes(modified)
    await _assert_restore_refused(recovery_case, database_trap, "BACKUP_PAYLOAD_DIGEST_MISMATCH")


async def test_restore_rejects_extra_payload(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap
) -> None:
    """Put an entirely private ordinary file into the original archive.

    Verify that passing individual digests still requires rejecting a payload set not included in the
    manifest.
    """
    snapshot_io.private_file(recovery_case.source / "extra.bin", b"unlisted snapshot bytes")
    await _assert_restore_refused(recovery_case, database_trap, "BACKUP_PAYLOAD_SET_MISMATCH")


async def test_restore_rejects_widened_file_permissions(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap
) -> None:
    """Only relax the read permission of a registered artifact file while keeping content and both digest levels valid.

    Verifying any extra access permission is rejected before connecting.
    """
    (recovery_case.source / _ARTIFACT).chmod(0o640)
    await _assert_restore_refused(recovery_case, database_trap, "SNAPSHOT_FILE_UNSAFE")


async def test_restore_rejects_linked_payload(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap
) -> None:
    """Replace the archived artifact with a symbolic link to the same private bytes.

    Verify the link check is independent of byte consistency and the external file stays unchanged.
    """
    outside = recovery_case.source.parent / "outside-payload.bin"
    snapshot_io.private_file(outside, _ARTIFACT_BYTES)
    payload = recovery_case.source / _ARTIFACT
    payload.unlink()
    payload.symlink_to(outside)
    await _assert_restore_refused(recovery_case, database_trap, "SNAPSHOT_PATH_UNSAFE")


@pytest.mark.parametrize("invalid_name", ["../outside.bin", "tables//invalid.jsonl"])
async def test_restore_rejects_invalid_inventory_path(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap, invalid_name: str
) -> None:
    """Have the operator confirm a new manifest containing an illegal relative index, keep other payload entries.

    Verify path resolution rejects input escaping the root or being normalized.
    """
    manifest = _archive_manifest(recovery_case)
    manifest["files"][invalid_name] = manifest["files"][_ARTIFACT]
    changed = dataclasses.replace(
        recovery_case, digest=_write_manifest(recovery_case.source, manifest)
    )
    await _assert_restore_refused(changed, database_trap, "SNAPSHOT_PATH_INVALID")


async def test_restore_rejects_rehashed_wrong_archived_head(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap
) -> None:
    """Replace the archived migration head with a correctly tagged single-row payload.

    Refresh the inner and outer digests but keep the declared head, and confirm recovery still
    independently validates actual column values.
    """
    changed = _replace_payload(recovery_case, _HEAD_FILE, _head_bytes("0000_synthetic"))
    await _assert_restore_refused(changed, database_trap, "BACKUP_SCHEMA_PAYLOAD_MISMATCH")


@pytest.mark.parametrize("value", [None, True, 0, -1, 2**63, "10000"])
async def test_restore_rejects_invalid_auto_increment_before_connecting(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap, value: object
) -> None:
    """When no valid auto-increment boundary is provided, reject the archive before connecting to the database.

    Ensuring invalid recovery input does not rewrite target artifacts or the database.
    """
    manifest = _archive_manifest(recovery_case)
    entry = manifest["tables"]["veriq_schema_version"]
    if value is None:
        entry.pop("nextId")
    else:
        entry["nextId"] = value
    changed = dataclasses.replace(
        recovery_case, digest=_write_manifest(recovery_case.source, manifest)
    )
    await _assert_restore_refused(changed, database_trap, "BACKUP_AUTO_INCREMENT_INVALID")


@pytest.mark.parametrize("layout", ["occupied", "source", "inside-source", "source-parent", "link"])
async def test_restore_rejects_nonempty_or_overlapping_file_root(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap, layout: str
) -> None:
    """Use the same valid archive to verify that existing artifacts, overlapping archive paths.

    Direct directory links are all rejected, preserving original files and link-target state.
    """
    root = recovery_case.source.parent
    occupied = root / "occupied-target"
    snapshot_io.private_file(occupied / "sentinel.bin", b"preexisting target bytes")
    empty = root / "empty-directory"
    empty.mkdir(mode=0o700)
    link = root / "target-link"
    link.symlink_to(empty, target_is_directory=True)
    target_path = {
        "occupied": occupied,
        "source": recovery_case.source,
        "inside-source": recovery_case.source / "nested-target",
        "source-parent": root,
        "link": link,
    }[layout]
    target = recovery_case.target.model_copy(update={"artifact_directory": str(target_path)})
    changed = dataclasses.replace(recovery_case, target=target)
    await _assert_restore_refused(changed, database_trap, "RESTORE_ARTIFACT_TARGET_NOT_EMPTY")


async def test_restore_rejects_linked_target_ancestor(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap
) -> None:
    """The target leaf path does not exist yet but an ancestor is redirected through a symbolic link.

    Verify ancestors are checked before creation and neither side of the link gains new output.
    """
    root = recovery_case.source.parent
    directory = root / "real-target-parent"
    directory.mkdir(mode=0o700)
    link = root / "linked-target-parent"
    link.symlink_to(directory, target_is_directory=True)
    target = recovery_case.target.model_copy(update={"artifact_directory": str(link / "new-root")})
    changed = dataclasses.replace(recovery_case, target=target)
    await _assert_restore_refused(changed, database_trap, "RESTORE_ARTIFACT_TARGET_UNSAFE")


async def test_restore_rejects_conflicting_external_material(
    recovery_case: _RecoveryCase, database_trap: _DatabaseTrap
) -> None:
    """Create a same-path byte conflict with synthetic external issuer material.

    Verify recovery does not overwrite the current operator file or create artifacts or incomplete markers.
    """
    assert recovery_case.target.bundle_issuer_path is not None
    snapshot_io.private_file(
        pathlib.Path(recovery_case.target.bundle_issuer_path), b"distinct existing issuer bytes\n"
    )
    await _assert_restore_refused(
        recovery_case, database_trap, "RESTORE_EXTERNAL_MATERIAL_CONFLICT"
    )


@pytest.mark.parametrize(
    ("value", "wire"),
    [
        pytest.param(b"\x00\xffA\x10", {"kind": "bytes", "value": "AP9BEA=="}, id="binary"),
        pytest.param(
            datetime.datetime(2024, 2, 29, 12, 34, 56, 123456, tzinfo=datetime.UTC),
            {"kind": "datetime", "value": "2024-02-29T12:34:56.123456+00:00"},
            id="utc-microseconds",
        ),
        pytest.param(
            decimal.Decimal("-72.4500"),
            {"kind": "decimal", "value": "-72.4500"},
            id="decimal-scale",
        ),
        pytest.param(
            {"rows": [1, {"present": True, "absent": None}], "name": "快照"},
            {
                "kind": "json",
                "value": {"rows": [1, {"present": True, "absent": None}], "name": "快照"},
            },
            id="nested-json",
        ),
        pytest.param(
            {"kind": "bytes", "value": "AP9BEA=="},
            {"kind": "json", "value": {"kind": "bytes", "value": "AP9BEA=="}},
            id="json-shaped-like-bytes",
        ),
        pytest.param(
            {"nodes": [{"kind": "datetime", "value": "2024-02-29T12:34:56.123456+00:00"}]},
            {
                "kind": "json",
                "value": {
                    "nodes": [{"kind": "datetime", "value": "2024-02-29T12:34:56.123456+00:00"}]
                },
            },
            id="nested-json-shaped-like-datetime",
        ),
    ],
)
def test_snapshot_codec_preserves_exact_values(value: object, wire: dict[str, object]) -> None:
    """Compare both encoding and decoding against an independent fixed format.

    Ensure time precision, decimal scale, and ordinary objects shaped like format tags survive being
    written to disk.
    """
    assert snapshot_io.encode_value(value) == wire
    decoded = snapshot_io.decode_value(json.loads(json.dumps(wire)))
    assert type(decoded) is type(value)
    assert decoded == value
    if isinstance(value, decimal.Decimal):
        assert isinstance(decoded, decimal.Decimal)
        assert decoded.as_tuple() == value.as_tuple()
    if isinstance(value, datetime.datetime):
        assert isinstance(decoded, datetime.datetime)
        assert decoded.utcoffset() == datetime.timedelta(0)


def test_snapshot_codec_rejects_unknown_tag() -> None:
    """Use a column tag with complete fields but an undefined format.

    Verify the decoder rejects the record rather than silently downgrading an unrecognized type to
    business data.
    """
    with pytest.raises(ValueError, match="^SNAPSHOT_VALUE_INVALID$"):
        snapshot_io.decode_value({"kind": "unrecognized", "value": "test"})


_CLI_FAILURE = b"VeriQ command failed. Check configuration, file permissions and command inputs.\n"
_CLI_CAPTURE_LIMIT = 65536
_CLI_TIMEOUT = 10
_DATABASE_ATTEMPT_EXIT = 96
_NETWORK_ATTEMPT_EXIT = 97
_CHILD_GUARD = """\
import os
import pathlib
import sys
from importlib import resources

guard = pathlib.Path(__file__).parent
if any(name.startswith("VERIQ_") for name in os.environ):
    os._exit(95)

def block_network(name, arguments):
    # The audit event name alone proves the network attempt; discard address arguments so a failed
    # child never leaks connection input.
    del arguments
    if name.startswith("socket.") and name not in {"socket.__new__"}:
        try:
            (guard / "network-attempted").touch()
        finally:
            os._exit(97)

sys.addaudithook(block_network)

# Disable the import-time IPv6 bind probe in urllib3 while keeping the guard on every socket operation.
import socket
socket.has_ipv6 = False

import MySQLdb

def block_database(*args, **kwargs):
    # Only a fixed sentinel file is needed before the driver connects; discard driver arguments so
    # synthetic connection settings never enter any output.
    del args, kwargs
    try:
        (guard / "database-attempted").touch()
    finally:
        os._exit(96)

MySQLdb.connect = block_database
original_files = resources.files
package = pathlib.Path.cwd() / "installed" / "srv"

def synthetic_package(anchor):
    # Point only the service package resources at the existing static fixture; other dependencies keep
    # the installed location to preserve real configuration and protocol checks.
    return package if anchor == "srv" else original_files(anchor)

resources.files = synthetic_package
(guard / "guard-ready").touch()
"""


def _capture_cli(child: subprocess.Popen[bytes], deadline: float) -> tuple[bytes, bytes]:
    """Drain both pipes continuously within the same deadline and byte limit.

    Returning raw bytes for private-material scanning; the over-limit diagnostic never includes captured content.

    After the selector closes, the caller is responsible for reclaiming the process and pipes, preventing one output
    stream from filling early and leaving the module entry point waiting forever.
    """
    stdout, stderr = bytearray(), bytearray()
    assert child.stdout is not None and child.stderr is not None
    with selectors.DefaultSelector() as selection:
        selection.register(child.stdout, selectors.EVENT_READ, stdout)
        selection.register(child.stderr, selectors.EVENT_READ, stderr)
        while selection.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError("Recovery CLI did not finish capturing output in time")
            for key, _events in selection.select(remaining):
                limit = _CLI_CAPTURE_LIMIT - len(stdout) - len(stderr)
                block = os.read(key.fd, min(8192, limit + 1))
                if len(block) > limit:
                    raise AssertionError("Recovery CLI exceeded its private capture limit")
                if block:
                    key.data.extend(block)
                else:
                    selection.unregister(key.fileobj)
    return bytes(stdout), bytes(stderr)


def _assert_private_cli_output(case: _RecoveryCase, stdout: bytes, stderr: bytes) -> None:
    """Scan both raw byte streams before any exit diagnosis or receipt assertion.

    On finding configuration, private markers, or a traceback, terminate with a fixed diagnostic.
    """
    markers = (
        case.configuration.read_bytes(),
        (case.source / "configuration.json").read_bytes(),
        str(case.configuration).encode(),
        b"mysql://",
        b"synthetic-recovery",
        b"db.invalid",
        b"https://recovery.invalid",
        _ACTIVE.encode(),
        _HISTORY.encode(),
        _SIGNING.encode(),
        _DIFFERENT.encode(),
        _MATERIAL_BYTES.strip(),
        _ARTIFACT_BYTES,
        b'"database_url"',
        b'"master_key"',
        b'"previous_master_keys"',
        b'"signing_key"',
        b"Traceback (most recent call last)",
    )
    if any(marker in stdout or marker in stderr for marker in markers):
        raise AssertionError("Recovery CLI exposed private configuration material or a traceback")


def _run_restore_cli(case: _RecoveryCase, *, database_attempted: bool) -> None:
    """Run recovery through the real module entry point, verifying the startup hook and database sentinel.

    Scan both output streams for private markers before interpreting the exit status.

    The child interpreter receives only allowed environment variables; static resources are still checked by the
    product, and the sentinel only blocks calling an external database driver or the network.
    """
    root = case.source.parent
    with tempfile.TemporaryDirectory(dir=root) as directory:
        guard = pathlib.Path(directory)
        snapshot_io.private_file(guard / "sitecustomize.py", _CHILD_GUARD.encode())
        target = case.target.model_copy(
            update={"audit_spool_directory": str(guard / "audit-spool")}
        )
        case = dataclasses.replace(case, target=target, configuration=guard / "restore.json")
        snapshot_io.private_file(case.configuration, _config_bytes(target))
        command = [
            sys.executable,
            "-B",
            "-m",
            "veriq_server",
            "--config",
            str(case.configuration),
            "restore",
            "--source",
            str(case.source),
            "--expected-manifest-sha256",
            case.digest,
            "--services-stopped",
            "--allow-restore",
            "--confirm-empty-target",
        ]
        environment = {
            "PYTHONPATH": directory,
            "PYTHONNOUSERSITE": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        deadline = time.monotonic() + _CLI_TIMEOUT
        with subprocess.Popen(
            command,
            cwd=root,
            env=environment,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as child:
            try:
                stdout, stderr = _capture_cli(child, deadline)
                status = child.wait(timeout=max(0.01, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                raise AssertionError("Recovery CLI did not finish in time") from None
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=_CLI_TIMEOUT)
        _assert_private_cli_output(case, stdout, stderr)
        assert (guard / "guard-ready").is_file(), "Recovery CLI startup guard did not load"
        assert status != _NETWORK_ATTEMPT_EXIT and not (guard / "network-attempted").exists()
        assert (guard / "database-attempted").exists() is database_attempted
        expected = (
            (_DATABASE_ATTEMPT_EXIT, b"", b"") if database_attempted else (1, b"", _CLI_FAILURE)
        )
        if (status, stdout, stderr) != expected:
            raise AssertionError("Recovery CLI returned an unexpected exit status or receipt")
        spool = OperationAuditSpool(target)
        actions = [pending.record().action for pending in spool.pending()]
        assert actions == ([] if database_attempted else ["cli.400.run.restore"])


def test_real_cli_refuses_occupied_target_before_connecting(
    recovery_case: _RecoveryCase, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The same module command first rejects a non-empty target.

    Then removes the file placed only by the test to confirm it can reach the driver sentinel, isolating startup failure
    from the target gate.

    Both child processes use synthetic configuration and disallow network connections; a rejection produces no success
    receipt, external file, or incomplete marker.
    """
    root = recovery_case.source.parent
    monkeypatch.setenv("VERIQ_PUBLIC_URL", "inherited-settings-must-not-reach-cli")
    occupied = pathlib.Path(recovery_case.target.artifact_directory) / "occupied.bin"
    snapshot_io.private_file(occupied, b"preexisting CLI target bytes")
    before = _tree_state(root)
    _run_restore_cli(recovery_case, database_attempted=False)
    assert _tree_state(root) == before

    occupied.unlink()
    before = _tree_state(root)
    _run_restore_cli(recovery_case, database_attempted=True)
    assert _tree_state(root) == before

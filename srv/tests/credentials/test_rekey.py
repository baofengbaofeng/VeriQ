"""Verify batch receipts and persisted results of historical master-key rewrapping against a dedicated database.

Keys and business plaintext both use synthetic inputs.
"""

from collections.abc import AsyncIterator, Iterator
import contextlib
import dataclasses
import datetime
import json
import os
import pathlib
import selectors
import stat
import subprocess
import sys
import tempfile
import time
from typing import TypeAlias

from cryptography import exceptions
import httpx
import pydantic
import pytest
from django.db import connections

from srv.accounts.auth.role_policy import RolePolicy
from srv.ai.models import AiProviderRow
from srv.credentials.models import CredentialVersionRow, SecretReferenceRow
from srv.persistence.django_orm import orm_alias, run_orm_connection, run_orm_transaction
from srv.workspaces.models import WorkspaceRow

from srv.persistence import db
from srv.credentials import rekey
from srv.config import settings
from srv.credentials import crypto, service as credential_service
from srv.ai.services import ai
from srv.operations.services.audit_spool import OperationAuditSpool

_Site: TypeAlias = tuple[httpx.AsyncClient, db.Database]
_EncryptedRow: TypeAlias = CredentialVersionRow | AiProviderRow
_WORKSPACE_A = "00000000-0000-4000-8000-000000000001"
_WORKSPACE_B = "00000000-0000-4000-8000-000000000002"
_SECRET_REF = "synthetic-rekey-ref"
_IDENTITY = "00000000-0000-4000-8000-000000000003"
_SECRET_IDS = (
    "00000000-0000-4000-8000-000000000011",
    "00000000-0000-4000-8000-000000000012",
    "00000000-0000-4000-8000-000000000013",
    "00000000-0000-4000-8000-000000000014",
)
_PROVIDER_IDS = (
    "00000000-0000-4000-8000-000000000021",
    "00000000-0000-4000-8000-000000000022",
    "00000000-0000-4000-8000-000000000023",
)
_PROVIDER_VERSIONS = (
    "00000000-0000-4000-8000-000000000031",
    "00000000-0000-4000-8000-000000000032",
    "00000000-0000-4000-8000-000000000033",
)
_FIXED_TIME = datetime.datetime(2026, 1, 2, 3, 4, 5, 123456)
_CREDENTIAL_VALUE = {"username": "synthetic-rekey-user", "password": "synthetic-rekey-password"}
_PROVIDER_VALUE = "synthetic-rekey-provider-value"
_FAKE_DSN = "mysql://synthetic-rekey-user:synthetic-rekey-dsn-password@invalid.invalid/test"
_OLD_A = "A1" * 32
_OLD_B = "b2" * 32
_NEXT = "c3" * 32
_SIGNING = "d4" * 32
_HISTORY = {"old-a": _OLD_A, "old-b": _OLD_B}


def _settings(
    key_id: str, master_key: str, previous: dict[str, str] | None = None
) -> settings.Settings:
    """Build settings with the given active master key and historical keys.

    Fix the synthetic connection address, signing key, and session duration for rotation checks.
    """
    return settings.Settings.model_validate(
        {
            "database_url": _FAKE_DSN,
            "public_url": "https://synthetic-veriq.invalid",
            "master_key_id": key_id,
            "master_key": master_key,
            "previous_master_keys": previous or {},
            "signing_key": _SIGNING,
            "session_hours": 19,
        }
    )


@contextlib.asynccontextmanager
async def _workspaces(database: db.Database, *workspace_ids: str) -> AsyncIterator[None]:
    """Create parent rows and secret references for the given workspaces in the dedicated test database.

    Commit them first so the test can write synthetic ciphertext with clear ownership.

    On context exit, clean up only the credential versions, providers, and references under the given
    identifiers, then delete the workspace parent rows in foreign-key order.
    """
    alias = orm_alias(database.settings)

    def create_scope() -> None:
        for workspace_id in workspace_ids:
            WorkspaceRow.objects.using(alias).create(
                business_id=workspace_id,
                key=f"synthetic-rekey-{workspace_id[-1]}",
                name="Synthetic rekey workspace",
                archived=False,
                role_policy=RolePolicy.load({}).storage(),
                created_at=_FIXED_TIME,
                created_by="SYSTEM:TEST",
                updated_by="SYSTEM:TEST",
            )
            SecretReferenceRow.objects.using(alias).create(
                workspace_id=workspace_id,
                key=_SECRET_REF,
                created_at=_FIXED_TIME,
                created_by="SYSTEM:TEST",
                updated_by="SYSTEM:TEST",
            )

    def delete_scope() -> None:
        for model in (CredentialVersionRow, AiProviderRow, SecretReferenceRow):
            model.objects.using(alias).filter(workspace_id__in=workspace_ids).delete()
        WorkspaceRow.objects.using(alias).filter(business_id__in=workspace_ids).delete()

    await run_orm_transaction(alias, create_scope)
    try:
        yield
    finally:
        await run_orm_transaction(alias, delete_scope)


def _secret(
    key_settings: settings.Settings, workspace_id: str, row_id: str, *, revoked: bool = False
) -> CredentialVersionRow:
    """Encrypt the same business credential with the given keyring under its workspace, secret reference.

    Version identifier; it can be marked revoked to cover historical-version rewrapping.
    """
    ring = credential_service.configured_keyring(key_settings)
    sealed = ring.encrypt(workspace_id, _SECRET_REF, row_id, _CREDENTIAL_VALUE)
    return CredentialVersionRow(
        business_id=row_id,
        workspace_id=workspace_id,
        secret_ref=_SECRET_REF,
        key_id=sealed.key_id,
        nonce=sealed.nonce,
        ciphertext=sealed.ciphertext,
        allowed_identity_ids=[_IDENTITY],
        revoked=revoked,
        created_at=_FIXED_TIME,
        created_by="SYSTEM:TEST",
        updated_by="SYSTEM:TEST",
    )


def _provider(
    key_settings: settings.Settings, workspace_id: str, row_id: str, *, deleted: bool = False
) -> AiProviderRow:
    """Derive a key for the provider purpose and bind the workspace, provider, and version.

    Construct an optionally deleted record to verify both ciphertext kinds decrypt separately.
    """
    version = _PROVIDER_VERSIONS[_PROVIDER_IDS.index(row_id)]
    ring = credential_service.configured_keyring(key_settings, purpose=ai.PURPOSE)
    sealed = ring.encrypt(workspace_id, row_id, version, _PROVIDER_VALUE)
    return AiProviderRow(
        business_id=row_id,
        workspace_id=workspace_id,
        revision=7,
        config={
            "name": "Synthetic provider",
            "adapter": "OPENAI_COMPATIBLE",
            "baseURL": "https://synthetic-provider.invalid/v1",
            "model": "synthetic-rekey-model",
            "monthlyBudgetUsd": 1,
            "inputUsdPerMillion": 1,
            "outputUsdPerMillion": 2,
            "maxOutputTokens": 1024,
            "maxRequestUsd": 1,
        },
        public_base_url="https://synthetic-provider.invalid/v1",
        has_public_base_url=True,
        created_by="SYSTEM:TEST",
        updated_by="SYSTEM:TEST",
        enabled=not deleted,
        deleted=deleted,
        key_version=version,
        key_id=sealed.key_id,
        nonce=sealed.nonce,
        ciphertext=sealed.ciphertext,
    )


def _envelope(row: _EncryptedRow) -> crypto.EncryptedValue:
    """Extract the key identifier, nonce, and ciphertext bytes from a persisted record.

    Tests can recheck the envelope before and after rewrapping outside the database session.
    """
    return crypto.EncryptedValue(row.key_id, row.nonce, row.ciphertext)


async def _provider_comparison(alias: str) -> tuple[str, bool]:
    """Read the collation of the physical key-identifier column and its case comparison result.

    This avoids changing production comparison semantics by creating a test table.
    """

    def compare():
        with connections[alias].cursor() as cursor:
            cursor.execute(
                "SELECT COLLATION(key_id), key_id = %s "
                "FROM veriq_ai_providers WHERE business_id = %s",
                ("old", _PROVIDER_IDS[0]),
            )
            collation, equal = cursor.fetchone()
            return str(collation), bool(equal)

    return await run_orm_connection(alias, compare)


async def test_rekey_case_sensitive_key_ids(site: _Site) -> None:
    """First verify the database's comparison result for historical identifiers.

    Then use two real batches to confirm that old keys differing in case are not missed by candidate
    or pending queries.
    """
    database = site[1]
    historical = _settings("Old", _OLD_A)
    rotated = _settings("old", _NEXT, {"Old": _OLD_A})
    async with _workspaces(database, _WORKSPACE_A):
        alias = orm_alias(database.settings)
        await _persist_encrypted_rows(
            database,
            [_secret(historical, _WORKSPACE_A, _SECRET_IDS[0])],
            [_provider(historical, _WORKSPACE_A, _PROVIDER_IDS[0])],
        )
        collation, equal = await _provider_comparison(alias)
        assert collation and collation.isascii()
        print(f"Provider key_id collation: {collation}; SQL Old = old: {equal}")
        first = await rekey.rekey(database, rotated, services_stopped=True, limit=1)
        second = await rekey.rekey(database, rotated, services_stopped=True, limit=1)
        assert (first, second) == (
            {"processedCount": 1, "hasMore": True, "activeKeyId": "old"},
            {"processedCount": 1, "hasMore": False, "activeKeyId": "old"},
        )
        print(
            f"Rekey Old/old receipts: {first['processedCount']} {first['hasMore']}, "
            f"{second['processedCount']} {second['hasMore']}"
        )
        provider = await AiProviderRow.objects.using(alias).aget(business_id=_PROVIDER_IDS[0])
        secret = await CredentialVersionRow.objects.using(alias).aget(business_id=_SECRET_IDS[0])
        assert (secret.key_id, provider.key_id) == ("old", "old")
        assert (secret.workspace_id, secret.secret_ref, secret.business_id) == (
            _WORKSPACE_A,
            _SECRET_REF,
            _SECRET_IDS[0],
        )
        assert (provider.workspace_id, provider.business_id, provider.key_version) == (
            _WORKSPACE_A,
            _PROVIDER_IDS[0],
            _PROVIDER_VERSIONS[0],
        )
        _assert_plaintexts((secret, provider), _settings("old", _NEXT))


@dataclasses.dataclass(frozen=True)
class _RowState:
    """Keep both business metadata and the ciphertext envelope.

    Batch rotation and failure rollback can then separately judge changes to record identity, nonce,
    and ciphertext bytes.
    """

    metadata: tuple[object, ...]
    envelope: crypto.EncryptedValue


def _row_state(row: _EncryptedRow) -> _RowState:
    """Extract the credential's authorization and revocation information and the provider's configuration.

    Deletion state separately, recording them with the ciphertext envelope for item-by-item comparison across rotation.
    """
    metadata: tuple[object, ...]
    if isinstance(row, CredentialVersionRow):
        metadata = (
            row.workspace_id,
            row.business_id,
            row.secret_ref,
            tuple(row.allowed_identity_ids),
            row.revoked,
            row.created_at,
        )
    else:
        metadata = (
            row.workspace_id,
            row.business_id,
            row.key_version,
            row.revision,
            row.config,
            row.enabled,
            row.deleted,
        )
    return _RowState(metadata, _envelope(row))


async def _all_rows(database: db.Database) -> tuple[_EncryptedRow, ...]:
    """Read all credential versions and providers in identifier order in a new session.

    Return credentials first so batch tests can compare against each committed record.
    """
    alias = orm_alias(database.settings)

    def read() -> tuple[_EncryptedRow, ...]:
        return (
            *CredentialVersionRow.objects.using(alias).order_by("business_id"),
            *AiProviderRow.objects.using(alias).order_by("business_id"),
        )

    return await run_orm_transaction(alias, read)


async def _persist_encrypted_rows(
    database: db.Database,
    credentials: list[CredentialVersionRow],
    providers: list[AiProviderRow],
) -> None:
    """Save credential and provider fixtures in the same Django transaction.

    Subsequent rotation then only sees a fully committed batch.
    """
    alias = orm_alias(database.settings)

    def create() -> None:
        CredentialVersionRow.objects.using(alias).bulk_create(credentials)
        AiProviderRow.objects.using(alias).bulk_create(providers)

    await run_orm_transaction(alias, create)


def _snapshot(rows: tuple[_EncryptedRow, ...]) -> dict[str, _RowState]:
    """Build a state index keyed by database row identifier before and after rotation.

    Rollback checks use it to verify the record set, business fields, and ciphertext bytes.
    """
    return {row.business_id: _row_state(row) for row in rows}


def _assert_plaintexts(rows: tuple[_EncryptedRow, ...], key_settings: settings.Settings) -> None:
    """Decrypt each row by credential or provider purpose and its respective identity fields.

    Verify item by item that plaintext after rotation still matches the corresponding synthetic input.
    """
    credential_ring = credential_service.configured_keyring(key_settings)
    provider_ring = credential_service.configured_keyring(key_settings, purpose=ai.PURPOSE)
    for row in rows:
        if isinstance(row, CredentialVersionRow):
            value = credential_ring.decrypt(
                row.workspace_id, row.secret_ref, row.business_id, _envelope(row)
            )
            if value != _CREDENTIAL_VALUE:
                raise AssertionError("Credential plaintext changed during rekey")
        else:
            value = provider_ring.decrypt(
                row.workspace_id, row.business_id, row.key_version, _envelope(row)
            )
            if value != _PROVIDER_VALUE:
                raise AssertionError("Provider plaintext changed during rekey")


def _assert_rewrapped(old: crypto.EncryptedValue, new: crypto.EncryptedValue) -> None:
    """Verify that the rewrapped record points to the new active key.

    Compare old and new nonces and ciphertext separately to catch errors that only change the key identifier.
    """
    assert new.key_id == "next"
    if old.nonce == new.nonce or old.ciphertext == new.ciphertext:
        raise AssertionError("Rewrapped envelope must have a fresh nonce and ciphertext")


def _assert_same_rows(actual: dict[str, _RowState], expected: dict[str, _RowState]) -> None:
    """Compare whole-batch record snapshots and their metadata.

    Any difference in metadata or envelope bytes fails with a fixed message so assertion diagnostics
    do not expose private row contents.
    """
    if actual != expected:
        raise AssertionError("Persisted row metadata or envelope bytes changed")


def _current_only(rotated: settings.Settings) -> settings.Settings:
    """Extract the current master key from the rotated settings.

    Build settings containing only that key to verify decryption after historical keys are removed.
    """
    return _settings(rotated.master_key_id, rotated.master_key.get_secret_value())


async def _seed_batch_matrix(database: db.Database, rotated: settings.Settings) -> None:
    """Write records encrypted with two generations of old keys and the current key across two workspaces.

    Include revoked credentials and deleted providers to cover batch filtering.
    """
    old_a = _settings("old-a", _OLD_A)
    old_b = _settings("old-b", _OLD_B)
    await _persist_encrypted_rows(
        database,
        [
            _secret(old_a, _WORKSPACE_A, _SECRET_IDS[0]),
            _secret(old_b, _WORKSPACE_B, _SECRET_IDS[1], revoked=True),
            _secret(old_a, _WORKSPACE_B, _SECRET_IDS[2]),
            _secret(rotated, _WORKSPACE_A, _SECRET_IDS[3]),
        ],
        [
            _provider(old_b, _WORKSPACE_A, _PROVIDER_IDS[0], deleted=True),
            _provider(old_a, _WORKSPACE_B, _PROVIDER_IDS[1]),
            _provider(rotated, _WORKSPACE_B, _PROVIDER_IDS[2]),
        ],
    )


async def _assert_batch(
    database: db.Database,
    rotated: settings.Settings,
    expected: tuple[int, bool],
) -> None:
    """Call the formal rewrapping entry point with services stopped and two rows per batch.

    Verify the processed count, whether more records remain, and the active key identifier.
    """
    count, has_more = expected
    assert await rekey.rekey(database, rotated, services_stopped=True, limit=2) == {
        "processedCount": count,
        "hasMore": has_more,
        "activeKeyId": "next",
    }


async def _verify_batch_changes(
    database: db.Database, rotated: settings.Settings, before: dict[str, _RowState]
) -> None:
    """Use the database snapshot after each committed batch to verify remaining key identifiers and envelope changes.

    Checking that identity and policy fields stay consistent for all rows.

    Each round uses the new snapshot as the baseline for the next batch, so already rewrapped rows must therefore retain
    the envelope bytes written in the previous batch.
    """
    for count, has_more, pending in (
        (2, True, (_SECRET_IDS[2], _PROVIDER_IDS[0], _PROVIDER_IDS[1])),
        (2, True, (_PROVIDER_IDS[1],)),
        (1, False, ()),
    ):
        await _assert_batch(database, rotated, (count, has_more))
        state = _snapshot(await _all_rows(database))
        assert tuple(row_id for row_id, row in state.items() if row.envelope.key_id != "next") == (
            pending
        )
        assert state.keys() == before.keys()
        for row_id, row in state.items():
            original = before[row_id]
            assert original.metadata == row.metadata
            if original.envelope.key_id == "next" or row_id in pending:
                if original.envelope != row.envelope:
                    raise AssertionError("An untouched envelope changed during rekey")
            else:
                _assert_rewrapped(original.envelope, row.envelope)
        before = state


async def test_rekey_batches_preserve_identities_and_replay(
    site: _Site, rekey_private_path: pathlib.Path
) -> None:
    """Rewrap batch by batch across workspaces and historical keys.

    Verify through re-read records that revocation state, identity, references, and the current
    key-control row remain unchanged.
    """
    database = site[1]
    output = rekey_private_path / "rotated.json"
    rekey.rotate_configuration(_settings("old-a", _OLD_A, {"old-b": _OLD_B}), output, "next")
    rotated = _read_private_config(output)
    _assert_history(rotated)
    async with _workspaces(database, _WORKSPACE_A, _WORKSPACE_B):
        await _seed_batch_matrix(database, rotated)
        original = await _all_rows(database)
        assert tuple(row.key_id for row in original) == (
            "old-a",
            "old-b",
            "old-a",
            "next",
            "old-b",
            "old-a",
            "next",
        )
        _assert_plaintexts(original, rotated)
        await _verify_batch_changes(database, rotated, _snapshot(original))
        final_rows = await _all_rows(database)
        _assert_plaintexts(final_rows, _current_only(rotated))
        await _assert_batch(database, rotated, (0, False))
        _assert_same_rows(_snapshot(await _all_rows(database)), _snapshot(final_rows))


async def _seed_failure(database: db.Database, fault: str) -> crypto.EncryptedValue:
    """Write two decryptable old credential versions for rollback cases, and choose an intact, corrupted.

    Or wrongly bound provider envelope according to the fault type.

    Return the provider's complete original envelope so the modified nonce and ciphertext bytes can be restored before
    retry. The missing-key case changes only the configuration used for rewrapping.
    """
    old_a = _settings("old-a", _OLD_A)
    old_b = _settings("old-b", _OLD_B)
    provider = _provider(old_b, _WORKSPACE_B, _PROVIDER_IDS[0])
    original = _envelope(provider)
    if fault == "ciphertext":
        provider.ciphertext = bytes([original.ciphertext[0] ^ 1]) + original.ciphertext[1:]
    if fault == "wrong-aad":
        ring = credential_service.configured_keyring(old_b, purpose=ai.PURPOSE)
        wrong_aad = ring.encrypt(
            _WORKSPACE_B, provider.business_id, _PROVIDER_VERSIONS[1], _PROVIDER_VALUE
        )
        provider.nonce, provider.ciphertext = wrong_aad.nonce, wrong_aad.ciphertext
    await _persist_encrypted_rows(
        database,
        [
            _secret(old_a, _WORKSPACE_A, _SECRET_IDS[0]),
            _secret(old_a, _WORKSPACE_A, _SECRET_IDS[1]),
        ],
        [provider],
    )
    return original


@contextlib.contextmanager
def _observe_secret_writes(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[tuple[str, str]]]:
    """Collect business rows and key identifiers after the fault batch performs actual Django updates.

    The test then checks database rollback.
    """
    from srv.credentials.models import CredentialVersionRow

    written: list[tuple[str, str]] = []
    save = CredentialVersionRow.save

    def observe(row, *args, **kwargs):
        """Record only completed database updates; tracking information contains no ciphertext."""
        save(row, *args, **kwargs)
        written.append((row.business_id, row.key_id))

    with monkeypatch.context() as scoped:
        scoped.setattr(CredentialVersionRow, "save", observe)
        yield written


async def _assert_failed_batch(database: db.Database, fault: str) -> None:
    """Check the whole-batch failure exception by fault type.

    A missing historical key must report key unavailability, while ciphertext or bound-version
    mismatch triggers authentication failure.
    """
    if fault == "missing-key":
        invalid = _settings("next", _NEXT, {"old-a": _OLD_A})
        with pytest.raises(ValueError, match=r"^KEY_UNAVAILABLE$"):
            await rekey.rekey(database, invalid, services_stopped=True, limit=2)
    else:
        rotated = _settings("next", _NEXT, _HISTORY)
        with pytest.raises(exceptions.InvalidTag):
            await rekey.rekey(database, rotated, services_stopped=True, limit=2)


async def _repair_provider(database: db.Database, original: crypto.EncryptedValue) -> None:
    """Restore the synthetic provider's original nonce and ciphertext bytes in an independent transaction.

    The failed batch can then perform complete rewrapping again with the original envelope.
    """
    updated = (
        await AiProviderRow.objects.using(orm_alias(database.settings))
        .filter(business_id=_PROVIDER_IDS[0])
        .aupdate(nonce=original.nonce, ciphertext=original.ciphertext)
    )
    assert updated == 1


@pytest.mark.parametrize("fault", ("missing-key", "ciphertext", "wrong-aad"))
async def test_rekey_failed_batch_is_atomic(
    site: _Site, fault: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Make provider decryption fail after the same batch's credentials are actually written.

    Verify the database rolls back all changes in that batch while retaining previously committed ciphertext.
    """
    database = site[1]
    rotated = _settings("next", _NEXT, _HISTORY)
    async with _workspaces(database, _WORKSPACE_A, _WORKSPACE_B):
        original = await _seed_failure(database, fault)
        assert await rekey.rekey(database, rotated, services_stopped=True, limit=1) == {
            "processedCount": 1,
            "hasMore": True,
            "activeKeyId": "next",
        }
        before = _snapshot(await _all_rows(database))
        assert tuple(row.envelope.key_id for row in before.values()) == ("next", "old-a", "old-b")
        with _observe_secret_writes(monkeypatch) as written:
            await _assert_failed_batch(database, fault)
        assert written == [(_SECRET_IDS[1], "next")]
        _assert_same_rows(_snapshot(await _all_rows(database)), before)
        if fault != "missing-key":
            await _repair_provider(database, original)
        await _assert_batch(database, rotated, (2, False))
        rows = await _all_rows(database)
        _assert_plaintexts(rows, _current_only(rotated))
        final = _snapshot(rows)
        _assert_same_rows(
            {_SECRET_IDS[0]: final[_SECRET_IDS[0]]}, {_SECRET_IDS[0]: before[_SECRET_IDS[0]]}
        )
        _assert_rewrapped(before[_SECRET_IDS[1]].envelope, final[_SECRET_IDS[1]].envelope)
        _assert_rewrapped(original, final[_PROVIDER_IDS[0]].envelope)


@pytest.fixture(name="rekey_private_path")
def _private_path(tmp_path: pathlib.Path) -> Iterator[pathlib.Path]:
    """Create a temporary subdirectory inside the test directory for this command-line rotation only.

    When the fixture exits, also clean up the source configuration and generated key files.
    """
    with tempfile.TemporaryDirectory(dir=tmp_path) as directory:
        yield pathlib.Path(directory)


def _read_private_config(path: pathlib.Path) -> settings.Settings:
    """Read the private file and parse it through the formal configuration model.

    On file-read or model-validation failure, give a fixed message to avoid exposing private
    configuration content.
    """
    try:
        return settings.Settings.model_validate_json(path.read_bytes())
    except (OSError, pydantic.ValidationError):
        raise AssertionError("Rotation did not produce valid private settings") from None


def _assert_history(rotated: settings.Settings) -> None:
    """Verify that the active key identifier switched to the next generation.

    Compare historical key identifiers and raw contents item by item to confirm old records still
    have decryption material.
    """
    assert rotated.master_key_id == "next"
    keys = {
        key_id: value.get_secret_value() for key_id, value in rotated.previous_master_keys.items()
    }
    if keys != _HISTORY:
        raise AssertionError("Rotation did not preserve exact historical key IDs and bytes")


_CLI_SUCCESS = (
    b"VeriQ key rotation configuration created. Keep previous keys and switch configuration "
    b"before rekeying.\n"
)
_CLI_FAILURE = b"VeriQ command failed. Check configuration, file permissions and command inputs.\n"
_CLI_CAPTURE_LIMIT = 65536
_CLI_TIMEOUT = 10
_NETWORK_GUARD = """\
import os
import pathlib
import sys

def block_network(event, arguments):
    # The audit callback blocks connections by event name only and ignores event arguments, so raw
    # address or connection data never enters the attempt record.
    del arguments
    if event in {"socket.connect", "socket.getaddrinfo", "socket.gethostbyname", "socket.sendto"}:
        try:
            pathlib.Path(__file__).with_name("network-attempted").touch()
        finally:
            os._exit(97)

sys.addaudithook(block_network)
pathlib.Path(__file__).with_name("guard-ready").touch()
"""


def _assert_no_cli_material(result: subprocess.CompletedProcess[bytes], *new_keys: str) -> None:
    """Check the child process's combined standard output and error output.

    Any occurrence of connection material, keys, private configuration fields, or a traceback counts
    as a leak.
    """
    combined = result.stdout + result.stderr
    markers = (
        _FAKE_DSN,
        "synthetic-rekey-user",
        "synthetic-rekey-dsn-password",
        *_HISTORY.values(),
        _SIGNING,
        *_CREDENTIAL_VALUE.values(),
        _PROVIDER_VALUE,
        *new_keys,
        '"database_url"',
        '"master_key"',
        '"previous_master_keys"',
        "Traceback (most recent call last)",
    )
    if any(marker.encode() in combined for marker in markers):
        raise AssertionError("CLI printed private configuration material or a raw traceback")


def _capture_cli(child: subprocess.Popen[bytes]) -> tuple[bytes, bytes]:
    """Collect raw bytes from the two pipes of a started child process, and after both close.

    Return the two private byte strings in standard-output then standard-error order.

    On timeout or limit exceedance, raise an assertion error with fixed content. The selector closes here; the caller is
    responsible for reclaiming the pipes and child process.
    """
    stdout, stderr = bytearray(), bytearray()
    deadline = time.monotonic() + _CLI_TIMEOUT
    assert child.stdout is not None and child.stderr is not None
    with selectors.DefaultSelector() as selection:
        # Drain standard output and standard error together so one pipe filling first cannot block the
        # child and leave the other pipe waiting forever for closure.
        # Both streams share the total byte budget and deadline; failure diagnostics use fixed text so
        # raw unchecked bytes are not written to the log.
        selection.register(child.stdout, selectors.EVENT_READ, stdout)
        selection.register(child.stderr, selectors.EVENT_READ, stderr)
        while selection.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError("CLI output did not close in time")
            for ready in selection.select(remaining):
                key = ready[0]
                block = os.read(key.fd, 8192)
                if not block:
                    selection.unregister(key.fileobj)
                else:
                    key.data.extend(block)
                    if len(stdout) + len(stderr) > _CLI_CAPTURE_LIMIT:
                        raise AssertionError("CLI output exceeded the private capture limit")
    return bytes(stdout), bytes(stderr)


def _run_cli(
    config: pathlib.Path, *arguments: str, audit_status: int = 200
) -> subprocess.CompletedProcess[bytes]:
    """Start the independent module entry point with the private configuration path and command arguments.

    Limiting local synthetic verification through a minimal child environment and audit hook.

    Before returning captured results, check known synthetic private markers, hook-startup confirmation, and zero
    connection attempts. Capture or guard failure ends with an assertion. On timeout or capture failure, terminate the
    still-running child process. Before exiting, wait for the child to finish, close the pipes, and remove the temporary
    guard directory.
    """
    command = [sys.executable, "-B", "-m", "veriq_server", "--config", str(config), *arguments]
    spool = OperationAuditSpool(_read_private_config(config))
    previous = {pending.request_id for pending in spool.pending()}
    with tempfile.TemporaryDirectory(dir=config.parent) as directory:
        guard_directory = pathlib.Path(directory)
        # A new interpreter installs the audit hook before the module entry point, so any network attempt
        # exits immediately and generic errors cannot mask an early database connection.
        (guard_directory / "sitecustomize.py").write_text(_NETWORK_GUARD, encoding="utf-8")
        environment = {
            "PYTHONPATH": directory,
            "PYTHONNOUSERSITE": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        with subprocess.Popen(
            command,
            cwd=config.parent,
            env=environment,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as child:
            try:
                stdout, stderr = _capture_cli(child)
                status = child.wait(timeout=_CLI_TIMEOUT)
            except subprocess.TimeoutExpired:
                raise AssertionError("CLI did not exit in time") from None
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=_CLI_TIMEOUT)
        result = subprocess.CompletedProcess(command, status, stdout, stderr)
        _assert_no_cli_material(result)
        assert (guard_directory / "guard-ready").is_file()
        network_attempted = (guard_directory / "network-attempted").exists()
        assert result.returncode != 97 and not network_attempted, "CLI tried to open a connection"
        records = [
            pending.record() for pending in spool.pending() if pending.request_id not in previous
        ]
        (record,) = records
        command_name = arguments[0]
        assert record.action == f"cli.{audit_status}.run.{command_name}"
        assert record.principal == "SYSTEM:CLI_" + command_name.upper().replace("-", "_")
        assert record.actor_id is None and record.workspace_id is None
        return result


def _synthetic_cli_config(directory: pathlib.Path) -> tuple[pathlib.Path, bytes]:
    """Write the synthetic old-key configuration with exclusive creation and owner-only read/write permissions.

    Preserving exact input bytes for later source-file checks.
    """
    original = _settings("old-a", _OLD_A, {"old-b": _OLD_B}).model_copy(
        update={"audit_spool_directory": str(directory / "audit-spool")}
    )
    source = directory / "source.json"
    raw = json.dumps(settings.operator_config_values(original.model_dump()), indent=2).encode()
    descriptor = os.open(source, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as stream:
        stream.write(raw)
    return source, raw


def _assert_rotation_output(
    original: settings.Settings, output: pathlib.Path, result: subprocess.CompletedProcess[bytes]
) -> bytes:
    """Check the rotation receipt, file permissions, and historical keys.

    Then confirm other configuration fields are unchanged, returning the newly generated thirty-two-byte key for
    comparison.
    """
    rotated = _read_private_config(output)
    key = rotated.master_key.get_secret_value()
    _assert_no_cli_material(result, key)
    if (result.returncode, result.stdout, result.stderr) != (0, _CLI_SUCCESS, b""):
        raise AssertionError("Rotation returned an unexpected CLI receipt")
    assert stat.S_IMODE(output.stat().st_mode) == 0o600
    _assert_history(rotated)
    rotation_fields = {"master_key", "master_key_id", "previous_master_keys"}
    if rotated.model_dump(exclude=rotation_fields) != original.model_dump(exclude=rotation_fields):
        raise AssertionError("Rotation changed other effective settings or the signing key")
    decoded = bytes.fromhex(key)
    assert len(decoded) == 32
    if decoded in tuple(bytes.fromhex(value) for value in (*_HISTORY.values(), _SIGNING)):
        raise AssertionError("Rotation reused existing key material")
    return decoded


def _assert_source_unchanged(source: pathlib.Path, raw: bytes) -> None:
    """Compare the private source file after command execution with the initial bytes one by one.

    On any difference, report only that the file was rewritten to avoid exposing private
    configuration content.
    """
    if source.read_bytes() != raw:
        raise AssertionError("CLI changed the original private configuration bytes")


def _assert_generic_failure(result: subprocess.CompletedProcess[bytes]) -> None:
    """For a rejected rotation command, check the exit code, empty standard output, and fixed error message together.

    Extra sensitive diagnostics are detectable.
    """
    if (result.returncode, result.stdout, result.stderr) != (1, b"", _CLI_FAILURE):
        raise AssertionError("CLI refusal did not use its generic configuration error")


def test_rotate_master_key_writes_private_keyring(rekey_private_path: pathlib.Path) -> None:
    """Run the module entry point directly to generate an independent private configuration.

    Check preservation of historical keys and other settings, and use two rotations to verify
    new-key randomness.
    """
    source, raw = _synthetic_cli_config(rekey_private_path)
    original = _read_private_config(source)
    keys = []
    for filename in ("next.json", "separate.json"):
        output = rekey_private_path / filename
        result = _run_cli(
            source, "rotate-master-key", "--new-key-id", "next", "--output", str(output)
        )
        keys.append(_assert_rotation_output(original, output, result))
        _assert_source_unchanged(source, raw)
    if keys[0] == keys[1]:
        raise AssertionError("Independent rotations produced the same new key")


@pytest.mark.parametrize(
    "new_id,existing",
    (
        pytest.param("old-a", False, id="current-id"),
        pytest.param("old-b", False, id="historical-id"),
        pytest.param("next", True, id="existing-output"),
    ),
)
def test_rotate_master_key_refuses_conflicts(
    rekey_private_path: pathlib.Path, new_id: str, existing: bool
) -> None:
    """Reject the current identifier, a historical identifier, and an existing output target respectively.

    Verify byte by byte that the rejection path overwrites no operator-private configuration.
    """
    source, raw = _synthetic_cli_config(rekey_private_path)
    output = rekey_private_path / "next.json"
    existing_bytes = b"synthetic-existing-output\x00\n"
    if existing:
        output.write_bytes(existing_bytes)
    result = _run_cli(
        source,
        "rotate-master-key",
        "--new-key-id",
        new_id,
        "--output",
        str(output),
        audit_status=500 if existing else 400,
    )
    _assert_generic_failure(result)
    _assert_source_unchanged(source, raw)
    if existing:
        assert output.read_bytes() == existing_bytes
    else:
        assert not output.exists()


@pytest.mark.parametrize(
    "arguments",
    (
        pytest.param(("--limit", "1"), id="no-stop"),
        pytest.param(("--services-stopped", "--limit", "0"), id="zero-limit"),
        pytest.param(("--services-stopped", "--limit", "1001"), id="large-limit"),
    ),
)
def test_rekey_requires_quiescence_and_bounded_limit(
    rekey_private_path: pathlib.Path, arguments: tuple[str, ...]
) -> None:
    """Verify the quiescence declaration and batch bounds in an independent interpreter with networking disabled.

    A missing declaration or out-of-range value must be rejected before opening a database connection.
    """
    source, raw = _synthetic_cli_config(rekey_private_path)
    _assert_generic_failure(_run_cli(source, "rekey", *arguments, audit_status=400))
    _assert_source_unchanged(source, raw)

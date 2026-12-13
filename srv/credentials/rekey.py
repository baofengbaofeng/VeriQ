"""VeriQ master-key rotation generates a private new configuration that retains the complete historical ring.

It then rewraps credentials and model keys in batches based on an explicit shutdown declaration. Version identity and
business plaintext stay unchanged, and any decryption failure rolls back that batch without discarding old keys.
"""

import json
from pathlib import Path
import secrets
from typing import TYPE_CHECKING, Any

from django.db.models import BinaryField, F, Func

from srv.config.settings import Settings, operator_config_values
from srv.credentials.crypto import EncryptedValue
from srv.operations.audit_context import audit_actor
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.resources.snapshot_io import private_file

if TYPE_CHECKING:
    from srv.persistence import db as orm_db


def rotate_configuration(settings: Settings, output: Path, key_id: str) -> None:
    """Generate a new external configuration retaining the current and historical key bytes.

    Rejecting reuse of an existing identifier or overwriting the in-use configuration. After the operator switches to
    the new configuration and then rewraps, the command never prints new keys or replaces the service configuration file
    on its own.
    """
    if (
        not output.is_absolute()
        or key_id == settings.master_key_id
        or key_id in settings.previous_master_keys
    ):
        raise ValueError("ROTATION_NEW_ID_AND_ABSOLUTE_OUTPUT_REQUIRED")
    values = operator_config_values(settings.model_dump())
    values["previous_master_keys"][settings.master_key_id] = settings.master_key.get_secret_value()
    values["master_key_id"], values["master_key"] = key_id, secrets.token_hex(32)
    Settings.model_validate(values)
    private_file(output, (json.dumps(values, indent=2) + "\n").encode())


def validate_rekey_request(*, services_stopped: bool, limit: int) -> None:
    """The command and service entry apply the same shutdown declaration.

    Batch constraints before accessing the database; direct calls are likewise bounded by the original limits.
    """
    if not services_stopped or not 1 <= limit <= 1000:
        raise ValueError("REKEY_QUIESCENCE_AND_BOUNDED_LIMIT_REQUIRED")


async def rekey(
    db: "orm_db.Database", settings: Settings, *, services_stopped: bool, limit: int
) -> dict[str, Any]:
    """Under the installation lock, decrypt old key versions in bounded batches and rewrap with the current key.

    Credential and provider version identifiers are preserved as-is. After completion, count rows still referencing
    historical keys. Retiring a historical key requires all three credential inventories to be current.
    """
    validate_rekey_request(services_stopped=services_stopped, limit=limit)
    alias = orm_alias(db.settings)
    # The standalone CLI initializes the app only when a command first needs the database, so model imports must come
    # after installation alias registration.
    # pylint: disable=import-outside-toplevel
    from srv.ai.models import AiProviderRow
    from srv.credentials.models import CredentialVersionRow
    from srv.credentials.service import EVIDENCE_CONNECTION_PURPOSE, configured_keyring
    from srv.quality.models import EvidenceConnectionRow

    # Keep the lazy import exception local to the transaction dependencies.
    # pylint: enable=import-outside-toplevel

    editor = audit_actor()
    active_key = settings.master_key_id.encode()

    def rewrap() -> dict[str, Any]:
        """Select rows to process by the raw bytes of the physical key identifier.

        Any unsealing or write failure rolls back the whole batch through the installation transaction.
        """
        pending = []
        for model, purpose in (
            (CredentialVersionRow, "veriq-credential-v1"),
            (AiProviderRow, "veriq-ai-provider-v1"),
            (EvidenceConnectionRow, EVIDENCE_CONNECTION_PURPOSE),
        ):
            rows = (
                model.objects.using(alias)
                .filter(key_id__isnull=False)
                .alias(
                    key_bytes=Func(
                        F("key_id"), template="BINARY %(expressions)s", output_field=BinaryField()
                    )
                )
                .exclude(key_bytes=active_key)
            )
            pending.append((rows, purpose))
        processed = 0
        for rows, purpose in pending:
            if processed == limit:
                break
            ring = configured_keyring(settings, purpose=purpose)
            batch = rows.select_for_update().order_by("business_id")[: limit - processed]
            for row in batch:
                assert row.key_id and row.nonce and row.ciphertext
                if isinstance(row, CredentialVersionRow):
                    reference, version = row.secret_ref, row.business_id
                elif isinstance(row, EvidenceConnectionRow):
                    assert row.credential_version
                    reference, version = row.business_id, row.credential_version
                else:
                    reference, version = row.business_id, row.key_version
                value = ring.decrypt(
                    row.workspace_id,
                    reference,
                    version,
                    EncryptedValue(row.key_id, bytes(row.nonce), bytes(row.ciphertext)),
                )
                sealed = ring.encrypt(row.workspace_id, reference, version, value)
                row.key_id, row.nonce, row.ciphertext = (
                    sealed.key_id,
                    sealed.nonce,
                    sealed.ciphertext,
                )
                row.updated_by = editor
                row.save(using=alias, update_fields=["key_id", "nonce", "ciphertext", "updated_by"])
                processed += 1
        return {
            "processedCount": processed,
            "hasMore": any(rows.exists() for rows, _ in pending),
            "activeKeyId": settings.master_key_id,
        }

    return await run_orm_transaction(alias, rewrap, lock_installation=True)

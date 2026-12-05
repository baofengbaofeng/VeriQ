"""Manage credential versions and revocation within a workspace.

Writes use the current master key; version projections expose only references and state so the admin can choose versions
for later execution.
"""

from srv.config.settings import Settings
from srv.credentials.crypto import Keyring

EVIDENCE_CONNECTION_PURPOSE = "veriq-evidence-connection-v1"


def configured_keyring(settings: Settings, *, purpose: str = "veriq-credential-v1") -> Keyring:
    """Assemble a Keyring containing historical master keys from Settings, so admin writes.

    Attempt resolution share the same purpose. configured_keyring touches credential material: the admin must never
    return plaintext, and logs and audits may keep only digests or reference identifiers.
    """
    return Keyring(
        settings.master_key_id,
        {
            **{
                key: bytes.fromhex(value.get_secret_value())
                for key, value in settings.previous_master_keys.items()
            },
            settings.master_key_id: bytes.fromhex(settings.master_key.get_secret_value()),
        },
        purpose=purpose,
    )

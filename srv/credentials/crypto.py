"""Credential values are encoded as canonical JSON and encrypted with AES-GCM.

Additional authenticated data binds the purpose, workspace, key reference, and version, and decryption uses the saved
key identifier.
"""

from dataclasses import dataclass
import json
import os
from typing import Any

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from srv.core.contracts import canonical_bytes


@dataclass(frozen=True)
class EncryptedValue:
    """A sealed key material tuple that records the used key_id, random nonce, and AES-GCM ciphertext body.

    The three fields suffice to rebuild all material needed by AESGCM.decrypt. EncryptedValue touches credential
    material: the admin must never return plaintext,

    logs and audits may keep only digests or reference identifiers.
    """

    key_id: str
    nonce: bytes
    ciphertext: bytes


class Keyring:
    """Workspace credential AES-GCM keyring. It builds AAD from purpose and reference path.

    Supports decryption with active and historical keys; purpose enters AAD to prevent ciphertext from being
    misdecrypted across purposes. Keyring touches credential material: the admin must never return plaintext, and logs
    and audits may keep only digests or reference identifiers.
    """

    def __init__(
        self, active_key_id: str, keys: dict[str, bytes], *, purpose: str = "veriq-credential-v1"
    ):
        """Load the 32-byte master-key mapping and lock the active_key_id used for current writes.

        Initialization is rejected on a key length mismatch; active_key_id must exist in keys, and each key must be
        exactly 32 bytes. __init__ touches credential material: the admin must never return plaintext, and logs and
        audits may keep only digests or reference identifiers.
        """
        self.purpose = purpose
        if active_key_id not in keys or any(len(key) != 32 for key in keys.values()):
            raise ValueError("INVALID_KEYRING")
        self.active_key_id = active_key_id
        self._keys = dict(keys)

    def _aad(self, workspace_id: str, secret_ref: str, version_id: str) -> bytes:
        return canonical_bytes([self.purpose, workspace_id, secret_ref, version_id])

    def encrypt(
        self, workspace_id: str, secret_ref: str, version_id: str, value: Any
    ) -> EncryptedValue:
        """Encrypt portable JSON plaintext with the active key, with AAD binding the Workspace and secret version path.

        The nonce is used once per call as 12 random bytes, satisfying GCM uniqueness. encrypt must uphold Workspace
        ownership and member authorization, and nested resource references must not be implicitly allowed across spaces.
        encrypt touches credential material: the admin must never return plaintext, and logs and audits may keep only
        digests or reference identifiers.
        """
        nonce = os.urandom(12)
        ciphertext = AESGCM(self._keys[self.active_key_id]).encrypt(
            nonce, canonical_bytes(value), self._aad(workspace_id, secret_ref, version_id)
        )
        return EncryptedValue(self.active_key_id, nonce, ciphertext)

    def decrypt(
        self, workspace_id: str, secret_ref: str, version_id: str, value: EncryptedValue
    ) -> Any:
        """Select a historical or active key by the key_id carried in the ciphertext.

        A missing key maps to KEY_UNAVAILABLE; json.loads restores the canonical plaintext, and failure propagates the
        encryption library exception. decrypt must uphold Workspace ownership and member authorization, and nested
        resource references must not be implicitly allowed across spaces. decrypt touches credential material: the admin
        must never return plaintext, and logs and audits may keep only digests or reference identifiers.
        """
        key = self._keys.get(value.key_id)
        if key is None:
            raise ValueError("KEY_UNAVAILABLE")
        return json.loads(
            AESGCM(key).decrypt(
                value.nonce, value.ciphertext, self._aad(workspace_id, secret_ref, version_id)
            )
        )

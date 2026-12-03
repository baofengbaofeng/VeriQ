"""Use two generations of synthetic master keys to verify randomized encryption and workspace/version binding.

Check that ciphertext carrying an old key identifier can still be read after rotation.
"""

from importlib import import_module

import pytest
from cryptography.exceptions import InvalidTag


def keyring():
    """Build a synthetic keyring with a single active key.

    Provide fixed key material for comparing two encryptions of the same input and the pre-rotation
    ciphertext.
    """
    module = import_module("srv.credentials.crypto")
    return module.Keyring("current", {"current": bytes.fromhex("ab" * 32)})


def test_encrypted_value_roundtrip_random_nonce_and_bound_identity():
    """Encrypt the same credential twice and check that the ciphertexts differ.

    Then replace the workspace, credential reference, and version identifier one at a time, requiring
    authentication-tag verification to fail.
    """
    ring = keyring()
    value = {"password": "synthetic-protected-password", "username": "demo"}
    first = ring.encrypt("workspace-a", "business", "version-a", value)
    second = ring.encrypt("workspace-a", "business", "version-a", value)
    assert first.ciphertext != second.ciphertext
    assert b"synthetic-protected-password" not in first.ciphertext
    assert ring.decrypt("workspace-a", "business", "version-a", first) == value
    for identity in [
        ("workspace-b", "business", "version-a"),
        ("workspace-a", "fixture", "version-a"),
        ("workspace-a", "business", "version-b"),
    ]:
        with pytest.raises(InvalidTag):
            ring.decrypt(*identity, first)


def test_key_rotation_preserves_old_key_reads_and_uses_active_key():
    """After rotation, decrypt the historical record with the retained old key.

    Then wrap the same plaintext with the new active key.
    After removing the old key, reading the original record must be refused.
    """
    old = keyring()
    encrypted = old.encrypt("ws", "ref", "version", {"token": "synthetic"})
    module = import_module("srv.credentials.crypto")
    rotated = module.Keyring(
        "next", {"current": bytes.fromhex("ab" * 32), "next": bytes.fromhex("cd" * 32)}
    )
    assert rotated.decrypt("ws", "ref", "version", encrypted) == {"token": "synthetic"}
    replacement = rotated.encrypt(
        "ws", "ref", "version", rotated.decrypt("ws", "ref", "version", encrypted)
    )
    assert replacement.key_id == "next"
    assert rotated.decrypt("ws", "ref", "version", replacement) == {"token": "synthetic"}
    with pytest.raises(ValueError, match="KEY_UNAVAILABLE"):
        module.Keyring("next", {"next": bytes.fromhex("cd" * 32)}).decrypt(
            "ws", "ref", "version", encrypted
        )

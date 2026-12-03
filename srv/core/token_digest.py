"""Persist digests of credentials and random tokens."""

import hashlib


def digest(value: str) -> str:
    """Compute a SHA-256 hex digest of a plaintext token or installation key; the database only persists the digest.

    Never stores plaintext back.
    """
    return hashlib.sha256(value.encode()).hexdigest()

"""Provide Argon2 password hashing and verification for employee login and password changes.

Expensive computation is offloaded to caller-awaitable background threads.
"""

import asyncio
import secrets

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError

from srv.core.problem import Problem

password_hasher = PasswordHasher()
# The placeholder digest for empty accounts is pre-generated from random input, only to incur the
# same Argon2 verification work as a real account.
# This process re-derives the digest only when platform defaults change; launching other CLI
# commands does not have to pay this password computation cost again.
dummy_hash = (
    "$argon2id$v=19$m=65536,t=3,p=4$fA6lnXiGCBmC4d4l5ASLmQ$"
    "hXCGKuhCOqhBjyGFmYVY1FmImDMy6+FkP65Lonp6wV8"
)
if password_hasher.check_needs_rehash(dummy_hash):
    dummy_hash = password_hasher.hash(secrets.token_urlsafe(32))


async def hash_password(password: str) -> str:
    """After validating length, hash the password asynchronously with Argon2 in a thread pool.

    Too-short or too-long passwords are always rejected with WEAK_PASSWORD.
    """
    if len(password) < 12 or len(password) > 1024:
        raise Problem(400, "WEAK_PASSWORD", "Password must contain 12 to 1024 characters")
    return await asyncio.to_thread(password_hasher.hash, password)


async def verify(password_hash: str, password: str) -> bool:
    """Verify the Argon2 digest in a thread pool.

    VerificationError is normalized to False without leaking hash details.
    """
    try:
        return await asyncio.to_thread(password_hasher.verify, password_hash, password)
    except VerificationError:
        return False

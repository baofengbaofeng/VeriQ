"""Sign report cursors and notification read watermarks with purpose and expiration."""

import base64
import hmac
import time
from collections.abc import Callable


def _signature(secret: str, payload: bytes) -> bytes:
    return hmac.digest(secret.encode(), payload, "sha256").hex().encode("ascii")


def _field(value: bytes) -> bytes:
    return str(len(value)).encode("ascii") + b":" + value + b"|"


def sign_value(
    secret: str, name: str, value: str | bytes, *, clock: Callable[[], float] = time.time
) -> bytes:
    """Protect the cursor purpose, issue time, and content with a SHA-256 HMAC."""
    payload = value.encode() if isinstance(value, str) else value
    signed = b"2|" + b"".join(
        _field(part)
        for part in (
            b"0",
            str(int(clock())).encode("ascii"),
            name.encode("ascii"),
            base64.b64encode(payload),
        )
    )
    return signed + _signature(secret, signed)


def _take_field(value: bytes) -> tuple[bytes, bytes]:
    size, _, payload = value.partition(b":")
    if not size.isdigit():
        raise ValueError("Invalid signed field length")
    length = int(size)
    if payload[length : length + 1] != b"|":
        raise ValueError("Invalid signed field delimiter")
    return payload[:length], payload[length + 1 :]


def verify_value(
    secret: str,
    name: str,
    value: str | bytes,
    *,
    max_age_days: int,
    clock: Callable[[], float] = time.time,
) -> bytes | None:
    """Accept only v2 cursors with the specified name, valid signature, and valid lifetime.

    Return no result on failure.
    """
    try:
        raw = value.encode() if isinstance(value, str) else value
        if not raw.startswith(b"2|"):
            return None
        key_version, rest = _take_field(raw[2:])
        timestamp, rest = _take_field(rest)
        bound_name, rest = _take_field(rest)
        encoded, signature = _take_field(rest)
        int(key_version)
        expected = _signature(secret, raw[: len(raw) - len(signature)])
        if not hmac.compare_digest(signature, expected) or bound_name != name.encode("ascii"):
            return None
        if int(timestamp) < clock() - max_age_days * 86400:
            return None
        return base64.b64decode(encoded, validate=True)
    except ValueError:
        return None

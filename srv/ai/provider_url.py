"""Check the operator-approved scheme, host, effective port, and full path.

The check runs before sending model content or disclosing existing generation results.
"""

from ipaddress import ip_address
import re
from typing import Any
from urllib.parse import unquote_to_bytes

import httpx

# Validate the raw scheme and authority separately so the parser cannot ignore empty credentials, an
# empty port, an empty query, or a fragment and make malformed input equal an authorized address.
_ENDPOINT = re.compile(
    r"https?://(?:\[[0-9a-f:.]+\]|[^:@%/?#\\\[\]]+)(?::[0-9]+)?(?P<path>/[^?#\\]*)?",
    re.ASCII | re.IGNORECASE,
)
_DNS_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
_INVALID_ESCAPE = re.compile(r"%(?![a-fA-F0-9]{2})")
_ESCAPE = re.compile(rb"%[a-fA-F0-9]{2}")


def _valid_path(path: str) -> bool:
    """Reject encoding errors, control bytes, dot path segments, and hidden separators.

    Ordinary percent encoding still matches the path the client actually sends.
    """
    if _INVALID_ESCAPE.search(path):
        return False
    for part in path.split("/"):
        decoded = unquote_to_bytes(part)
        if decoded in {b".", b".."} or b"/" in decoded or b"\\" in decoded:
            return False
        if any(byte < 32 or byte == 127 for byte in decoded):
            return False
    return True


def _allowed_host(url: httpx.URL, development: bool) -> str | None:
    """Validate the domain or address using the client's already internationalized hostname.

    Only development configurations may use an explicitly listed loopback plaintext endpoint.
    """
    host = url.raw_host.decode("ascii")
    if ":" in host:
        host = ip_address(host).compressed
    elif len(host) > 254 or not all(
        _DNS_LABEL.fullmatch(label) for label in host.removesuffix(".").split(".")
    ):
        return None
    if url.scheme == "http" and not (
        development and (host == "localhost" or ip_address(host).is_loopback)
    ):
        return None
    return host


def endpoint_key(value: object, development: bool) -> tuple[str, str, int, bytes] | None:
    """Normalize the host and effective port with the same parser as the model client.

    Paths keep their case, and path folding that would change the target is rejected.
    """
    if not isinstance(value, str) or len(value) > 2048 or not (match := _ENDPOINT.fullmatch(value)):
        return None
    if not value.isprintable() or any(character.isspace() for character in value):
        return None
    try:
        if not _valid_path(match["path"] or "/"):
            return None
        url = httpx.URL(value)
        host = _allowed_host(url, development)
        port = url.port if url.port is not None else (443 if url.scheme == "https" else 80)
        if not host or not 1 <= port <= 65535:
            return None
    except (ValueError, httpx.InvalidURL):
        return None
    return url.scheme, host, port, _ESCAPE.sub(lambda item: item[0].upper(), url.raw_path)


def public_provider_config(config: dict[str, Any]) -> dict[str, Any]:
    """Keep normal addresses admins can fix and frozen model rates.

    When an old address contains credentials or cannot be parsed safely, only a redaction marker is
    returned.
    """
    public = {key: value for key, value in config.items() if key != "apiKey"}
    if "baseURL" in config and endpoint_key(config["baseURL"], development=True) is None:
        public["baseURL"] = "[REDACTED]"
    return public

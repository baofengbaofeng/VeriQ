"""Read workspace log connections through installation-approved destinations."""

from __future__ import annotations

import asyncio
import os
import re
import stat
import struct
from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager, suppress
from datetime import datetime
from enum import IntEnum
from ipaddress import IPv6Address
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from urllib.parse import urlsplit

import httpx
from cryptography.hazmat.primitives.serialization import load_ssh_public_key

from srv.quality.evidence_process import SSH_FORWARDING_OPTIONS, SSH_PUBLIC_KEY_OPTIONS
from srv.quality.source_paths import exact_source_path
from srv.quality.system_log_sources import (
    SystemLogEvent,
    SystemLogSourceError,
    check_log_indices,
    normalize_log_window,
    open_log_file,
    parse_log_tail,
    read_local_log_tail,
    search_log_events,
)
from srv.reports.services.report import protected_string_variants

_MAX_ENTRIES = 16
_MAX_BYTES = 2 * 1024 * 1024
_MAX_EVENTS = 250
_TIMEOUT = 8
_KEY_TYPES = {
    "ssh-ed25519",
    "ssh-rsa",
    "ecdsa-sha2-nistp256",
    "ecdsa-sha2-nistp384",
    "ecdsa-sha2-nistp521",
}
_INDEX = re.compile(r"[a-z0-9.][a-z0-9._-]{0,254}")
_DNS_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", re.IGNORECASE | re.ASCII)
_USERNAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}")
_API_KEY = re.compile(r"[A-Za-z0-9._~+/=-]{1,4096}")
_UNAVAILABLE = "SYSTEM_LOG_SOURCE_UNAVAILABLE"


def _entries(value: object) -> list[str]:
    if not isinstance(value, list) or not 1 <= len(value) <= _MAX_ENTRIES:
        raise ValueError("Invalid log source entries")
    if any(not isinstance(item, str) or not 1 <= len(item) <= 4096 for item in value):
        raise ValueError("Invalid log source entry")
    if len(set(value)) != len(value):
        raise ValueError("Log source entries must be unique")
    return value


def valid_evidence_host(host: str) -> bool:
    """Accept a single literal DNS name or unscoped IPv6 address."""
    if ":" in host:
        try:
            return "%" not in host and IPv6Address(host).compressed == host
        except ValueError:
            return False
    return len(host) <= 253 and all(_DNS_LABEL.fullmatch(label) for label in host.split("."))


def _https_origin(value: object) -> str:
    if (
        not isinstance(value, str)
        or not value.startswith("https://")
        or any(char.isspace() or char in "\\?#" or ord(char) < 32 for char in value)
    ):
        raise ValueError("Invalid Elasticsearch HTTPS origin")
    url = urlsplit(value)
    host, port = url.hostname, url.port
    if not host or not valid_evidence_host(host) or port == 0 or url.path not in ("", "/"):
        raise ValueError("Invalid Elasticsearch HTTPS origin")
    authority = f"[{host}]" if ":" in host else host
    if port is not None:
        authority += f":{port}"
    if url.netloc.lower() != authority:
        raise ValueError("Invalid Elasticsearch HTTPS origin")
    return f"https://{authority}"


def _ssh_host_key(ssh_hosts: Mapping[str, str], host: str, port: int) -> str:
    authority = f"[{host.lower()}]" if ":" in host else host.lower()
    key_parts = ssh_hosts.get(f"{authority}:{port}", "").split()
    if len(key_parts) < 2 or key_parts[0] not in _KEY_TYPES or len(key_parts[1]) > 8192:
        raise ValueError("SSH destination requires an approved host key")
    key = " ".join(key_parts[:2])
    try:
        load_ssh_public_key(key.encode("ascii"))
    except (UnicodeError, ValueError):
        raise ValueError("Invalid SSH host key") from None
    return key


def _validate_elk_destination(config: dict[str, Any], https_origins: Sequence[str]) -> None:
    origin = _https_origin(config.get("url"))
    if origin not in {item.rstrip("/").lower() for item in https_origins}:
        raise ValueError("Elasticsearch origin is not approved")
    for index in _entries(config.get("indices")):
        if index in {".", ".."} or not _INDEX.fullmatch(index):
            raise ValueError("Elasticsearch requires explicit index names")
    auth, username = config.get("auth", "API_KEY"), config.get("username")
    if auth == "BASIC":
        if (
            not isinstance(username, str)
            or not 1 <= len(username) <= 100
            or not username.isprintable()
            or username.strip() != username
            or ":" in username
        ):
            raise ValueError("Invalid Elasticsearch username")
    elif auth not in {"API_KEY", "NONE"} or "username" in config:
        raise ValueError("Invalid Elasticsearch authentication")


def validate_log_destination(
    kind: str,
    config: dict[str, Any],
    *,
    roots: Sequence[str],
    https_origins: Sequence[str],
    ssh_hosts: Mapping[str, str],
) -> None:
    """Reject destinations outside the current installation policy before any external I/O."""
    if kind == "ELK":
        _validate_elk_destination(config, https_origins)
        return

    if kind not in {"LOCAL", "SSH"}:
        raise ValueError("Unknown log connection kind")
    paths = [exact_source_path(path) for path in _entries(config.get("paths"))]
    if kind == "LOCAL":
        approved = [exact_source_path(root) for root in roots]
        if any(not any(root in path.parents for root in approved) for path in paths):
            raise ValueError("Local file is outside approved log directories")
        return

    host, port, username = config.get("host"), config.get("port"), config.get("username")
    if not isinstance(host, str) or not valid_evidence_host(host):
        raise ValueError("Invalid SSH hostname")
    if not isinstance(port, int) or isinstance(port, bool) or not 1 <= port <= 65535:
        raise ValueError("Invalid SSH port")
    if not isinstance(username, str) or not _USERNAME.fullmatch(username):
        raise ValueError("Invalid SSH username")
    _ssh_host_key(ssh_hosts, host, port)


def valid_elk_credential(config: dict[str, Any], secret: str | None) -> bool:
    """Keep historical optional API Keys while enforcing the selected authentication mode."""
    auth = config.get("auth")
    if auth == "BASIC":
        return bool(secret and secret.strip() and len(secret) <= 4096 and secret.isprintable())
    if secret is None:
        return auth in {None, "NONE"}
    return auth in {None, "API_KEY"} and _API_KEY.fullmatch(secret) is not None


def _connection_secret(kind: str, config: dict[str, Any], secret: str | None) -> str:
    if kind == "LOCAL" and secret is None:
        return ""
    if kind == "ELK" and valid_elk_credential(config, secret):
        return secret or ""
    if kind == "SSH" and secret and len(secret) <= 65536 and "\x00" not in secret:
        if key := secret.strip():
            return key
    raise ValueError("Invalid log connection credential")


def _elk_search_url(config: dict[str, Any]) -> str:
    return f"{_https_origin(config['url'])}/{','.join(config['indices'])}/_search"


def _local_tails(paths: list[str], max_bytes: int) -> list[tuple[bytes, int]]:
    tails = []
    for path in paths:
        with suppress(OSError, SystemLogSourceError):
            tails.append(read_local_log_tail(path, max_bytes=max_bytes))
    if not tails:
        raise SystemLogSourceError(_UNAVAILABLE)
    return tails


def _check_local_files(paths: list[str]) -> None:
    for path in paths:
        with open_log_file(path):
            pass


class _SftpMessage(IntEnum):
    # OpenSSH negotiates SFTP v3. Only the read-only subset is implemented here.
    INIT = 1
    VERSION = 2
    OPEN = 3
    CLOSE = 4
    READ = 5
    LSTAT = 7
    FSTAT = 8
    STATUS = 101
    HANDLE = 102
    DATA = 103
    ATTRS = 105


class _RemoteFileUnavailable(OSError):
    """The SFTP session remains usable when an individual path could not be read."""


def _sftp_string(data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + data


def _sftp_payload(data: bytes) -> bytes:
    if len(data) < 4 or struct.unpack_from(">I", data)[0] != len(data) - 4:
        raise SystemLogSourceError(_UNAVAILABLE)
    return data[4:]


class _SftpClient:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.reader = reader
        self.writer = writer
        self.request_id = 0

    async def exchange(self, message: _SftpMessage, payload: bytes) -> tuple[int, bytes]:
        """Send one framed message and read its bounded SFTP reply."""
        self.writer.write(struct.pack(">IB", 1 + len(payload), message) + payload)
        await self.writer.drain()
        length = struct.unpack(">I", await self.reader.readexactly(4))[0]
        if not 5 <= length <= 64 * 1024:
            raise SystemLogSourceError(_UNAVAILABLE)
        response = await self.reader.readexactly(length)
        return response[0], response[1:]

    async def initialize(self) -> None:
        """Negotiate version 3 with the remote file subsystem."""
        message, payload = await self.exchange(_SftpMessage.INIT, struct.pack(">I", 3))
        if message != _SftpMessage.VERSION or struct.unpack_from(">I", payload)[0] != 3:
            raise SystemLogSourceError(_UNAVAILABLE)

    async def request(self, sent: _SftpMessage, payload: bytes, expected: _SftpMessage) -> bytes:
        """Verify the reply identifier, status and expected message type."""
        self.request_id += 1
        identifier = struct.pack(">I", self.request_id)
        received, response = await self.exchange(sent, identifier + payload)
        if response[:4] != identifier:
            raise SystemLogSourceError(_UNAVAILABLE)
        content = response[4:]
        if received == _SftpMessage.STATUS:
            if len(content) < 4:
                raise SystemLogSourceError(_UNAVAILABLE)
            if struct.unpack_from(">I", content)[0] != 0:
                raise _RemoteFileUnavailable()
        if received != expected:
            raise SystemLogSourceError(_UNAVAILABLE)
        return content

    async def regular_size(self, operation: _SftpMessage, value: bytes) -> int:
        """Read the size only after verifying regular-file attributes."""
        attributes = await self.request(operation, value, _SftpMessage.ATTRS)
        flags = struct.unpack_from(">I", attributes)[0]
        # v3 orders size, owner/group, then permissions. Both size and file type are required.
        if flags & 0x05 != 0x05:
            raise _RemoteFileUnavailable()
        size = int(struct.unpack_from(">Q", attributes, 4)[0])
        mode = struct.unpack_from(">I", attributes, 20 if flags & 0x02 else 12)[0]
        if not stat.S_ISREG(mode):
            raise _RemoteFileUnavailable()
        return size

    async def tail(self, path: str, max_bytes: int) -> tuple[bytes, int]:
        """Read the bounded tail through a read-only SFTP handle."""
        filename = _sftp_string(path.encode("utf-8"))
        await self.regular_size(_SftpMessage.LSTAT, filename)
        # SSH_FXF_READ alone. Opening a writable remote handle is outside this reader's protocol.
        reply = await self.request(
            _SftpMessage.OPEN, filename + struct.pack(">II", 1, 0), _SftpMessage.HANDLE
        )
        value = _sftp_payload(reply)
        if not 1 <= len(value) <= 256:
            raise SystemLogSourceError(_UNAVAILABLE)
        handle = _sftp_string(value)
        try:
            size = await self.regular_size(_SftpMessage.FSTAT, handle)
            start = max(0, size - max_bytes)
            data = bytearray()
            while start + len(data) < size:
                offset = start + len(data)
                amount = min(size - offset, 32 * 1024)
                request = handle + struct.pack(">QI", offset, amount)
                chunk = _sftp_payload(
                    await self.request(_SftpMessage.READ, request, _SftpMessage.DATA)
                )
                if not 1 <= len(chunk) <= amount:
                    raise SystemLogSourceError(_UNAVAILABLE)
                data.extend(chunk)
        except _RemoteFileUnavailable:
            await self.request(_SftpMessage.CLOSE, handle, _SftpMessage.STATUS)
            raise
        # Network or framing failures can leave a reply outstanding. The session owner kills
        # SSH in that case, so cleanup never waits for more packets after the deadline.
        await self.request(_SftpMessage.CLOSE, handle, _SftpMessage.STATUS)
        return bytes(data), start


@asynccontextmanager
async def _ssh_files(
    config: dict[str, Any], secret: str, ssh_hosts: Mapping[str, str]
) -> AsyncIterator[_SftpClient]:
    host, port = config["host"].lower(), config["port"]
    key = _ssh_host_key(ssh_hosts, host, port)
    with TemporaryDirectory(prefix="veriq-sftp-") as directory:
        identity = Path(directory) / "identity"
        descriptor = os.open(identity, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as key_file:
            key_file.write(secret + "\n")
        known_hosts = Path(directory) / "known_hosts"
        label = host if port == 22 else f"[{host}]:{port}"
        known_hosts.write_text(f"{label} {key}\n", encoding="ascii")
        process = await asyncio.create_subprocess_exec(
            "ssh",
            "-F",
            "/dev/null",
            "-s",
            "-T",
            "-a",
            "-x",
            "-i",
            str(identity),
            "-l",
            config["username"],
            "-p",
            str(port),
            *SSH_PUBLIC_KEY_OPTIONS,
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            f"UserKnownHostsFile={known_hosts}",
            "-o",
            "GlobalKnownHostsFile=/dev/null",
            *SSH_FORWARDING_OPTIONS,
            "-o",
            "EscapeChar=none",
            "-o",
            "ConnectTimeout=4",
            "--",
            host,
            "sftp",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        assert process.stdin is not None and process.stdout is not None
        try:
            client = _SftpClient(process.stdout, process.stdin)
            await client.initialize()
            yield client
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
            # Drain the bounded pipe after terminating SSH so a stalled reader cannot block reaping it.
            await process.communicate()


def _ssh_redactions(key: str) -> list[str]:
    # Key files may be reflected in multiline logs or as individual base64 lines.
    return protected_string_variants({key, *(line for line in key.splitlines() if len(line) >= 16)})


async def _file_tails(
    kind: str, config: dict[str, Any], key: str, ssh_hosts: Mapping[str, str]
) -> tuple[list[tuple[bytes, int]], list[str]]:
    paths = config["paths"]
    max_bytes = _MAX_BYTES // len(paths)
    if kind == "LOCAL":
        tails = await asyncio.to_thread(_local_tails, paths, max_bytes)
        protected = []
    else:
        async with _ssh_files(config, key, ssh_hosts) as sftp:
            tails = []
            for path in paths:
                with suppress(_RemoteFileUnavailable):
                    tails.append(await sftp.tail(path, max_bytes))
        if not tails:
            raise SystemLogSourceError(_UNAVAILABLE)
        protected = _ssh_redactions(key)
    return tails, protected


# Configured readers accept the same keyword policy and window at the service and reader boundaries.
# pylint: disable-next=too-many-arguments
async def read_configured_logs(
    kind: str,
    config: dict[str, Any],
    secret: str | None,
    *,
    roots: Sequence[str],
    https_origins: Sequence[str],
    ssh_hosts: Mapping[str, str],
    run_id: str,
    start: datetime,
    end: datetime,
    ca_bundle: str | None = None,
) -> list[SystemLogEvent]:
    """Read bounded, redacted observations from a single workspace connection."""
    window = normalize_log_window(run_id, start, end)
    try:
        validate_log_destination(
            kind, config, roots=roots, https_origins=https_origins, ssh_hosts=ssh_hosts
        )
        key = _connection_secret(kind, config, secret)
        async with asyncio.timeout(_TIMEOUT):
            if kind == "ELK":
                events = await search_log_events(
                    _elk_search_url(config),
                    key,
                    window,
                    ca_bundle=ca_bundle,
                    username=config.get("username"),
                )
            else:
                tails, protected = await _file_tails(kind, config, key, ssh_hosts)
                events = [
                    event
                    for raw, offset in tails
                    for event in parse_log_tail(raw, offset, window, protected)
                ]
    except (httpx.HTTPError, OSError, EOFError, ValueError, RecursionError, struct.error):
        raise SystemLogSourceError(_UNAVAILABLE) from None
    return sorted(events, key=lambda event: event.event_at)[-_MAX_EVENTS:]


# The connection check accepts the policy keywords shared with the configured log reader.
# pylint: disable-next=too-many-arguments
async def check_configured_log(
    kind: str,
    config: dict[str, Any],
    secret: str | None,
    *,
    roots: Sequence[str],
    https_origins: Sequence[str],
    ssh_hosts: Mapping[str, str],
    ca_bundle: str | None = None,
) -> None:
    """Verify access to every configured file or index without returning evidence content."""
    try:
        validate_log_destination(
            kind, config, roots=roots, https_origins=https_origins, ssh_hosts=ssh_hosts
        )
        key = _connection_secret(kind, config, secret)
        async with asyncio.timeout(_TIMEOUT):
            if kind == "ELK":
                await check_log_indices(
                    _elk_search_url(config),
                    key,
                    ca_bundle=ca_bundle,
                    username=config.get("username"),
                )
            elif kind == "LOCAL":
                await asyncio.to_thread(_check_local_files, config["paths"])
            else:
                async with _ssh_files(config, key, ssh_hosts) as sftp:
                    for path in config["paths"]:
                        await sftp.tail(path, 0)
    except (httpx.HTTPError, OSError, EOFError, ValueError, RecursionError, struct.error):
        raise SystemLogSourceError(_UNAVAILABLE) from None

"""Read bounded system log observations through exact installation-approved sources."""

from __future__ import annotations

import asyncio
import json
import os
import re
import ssl
import stat
from base64 import b64encode
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Any, Literal, NamedTuple
from urllib.parse import urlsplit
from uuid import UUID

import httpx
from pydantic import BaseModel, ConfigDict, Field, SecretStr, StringConstraints, model_validator

from srv.core.clock import stamp
from srv.core.log_format import redact_log_text
from srv.core.outbound import outbound
from srv.quality.source_paths import exact_source_path, open_source_directory
from srv.reports.services.report import protected_string_variants

if TYPE_CHECKING:
    from srv.config.settings import Settings


_MAX_BYTES = 2 * 1024 * 1024
_MAX_LINE_BYTES = 64 * 1024
_MAX_TAIL_LINES = 8192
_MAX_EVENTS = 250
_SEARCH_PATH = re.compile(r"/[a-z0-9.][a-z0-9._-]{0,254}/_search")
_AUTH_VALUE = re.compile(r"[A-Za-z0-9._~+/=-]{1,4096}")
_UNSAFE_TEXT = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff]+")
_LOOPBACK = {"127.0.0.1", "::1"}

SystemLogSourceKey = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$")]


class SystemLogSource(BaseModel):
    """Immutable operator selection of an exact file or Elasticsearch index search endpoint."""

    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)
    kind: Literal["LOCAL", "ELK"]
    address: str = Field(min_length=1, max_length=4096)
    api_key: SecretStr | None = None

    @model_validator(mode="after")
    def validate_address(self) -> SystemLogSource:
        """Reject aliases, glob patterns, URL credentials and arbitrary request components."""
        if _UNSAFE_TEXT.search(self.address):
            raise ValueError("Invalid system log source address")
        if self.kind == "LOCAL":
            exact_source_path(self.address)
            if self.api_key is not None:
                raise ValueError("LOCAL does not use an API key")
            return self

        try:
            url = urlsplit(self.address)
            port = url.port
        except ValueError:
            raise ValueError("Invalid ELK index search URL") from None
        valid_origin = (
            url.scheme in {"https", "http"}
            and self.address.startswith(f"{url.scheme}://")
            and url.hostname
            and port != 0
            and (url.username, url.password) == (None, None)
        )
        insecure_remote = url.scheme == "http" and url.hostname not in _LOOPBACK
        if (
            not valid_origin
            or any(c.isspace() or c in "\\?#" for c in self.address)
            or not _SEARCH_PATH.fullmatch(url.path)
            or url.path.split("/")[1] in {".", ".."}
            or insecure_remote
        ):
            raise ValueError(
                "ELK requires an exact HTTPS index search URL or a development loopback"
            )
        if self.api_key is not None and not _AUTH_VALUE.fullmatch(self.api_key.get_secret_value()):
            raise ValueError("Invalid ELK API key format")
        return self

    @property
    def development_only(self) -> bool:
        """Identify a synthetic HTTP source that is forbidden on production installations."""
        return self.kind == "ELK" and self.address.startswith("http://")


@dataclass(frozen=True)
class SystemLogEvent:
    """The permitted event fields, with a naive UTC timestamp aligned to MySQL."""

    event_at: datetime
    level: str
    service: str
    message: str


class SystemLogSourceError(Exception):
    """Return a stable code without mentioning source addresses, credentials or response content."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _utc(value: datetime) -> datetime:
    return value if value.tzinfo is None else value.astimezone(UTC).replace(tzinfo=None)


def _nested(row: dict[str, object], parent: str, key: str) -> object:
    value = row.get(parent)
    return value.get(key) if isinstance(value, dict) else None


def _text(value: object, maximum: int, protected: list[str]) -> str:
    if not isinstance(value, str):
        return ""
    for secret in protected:
        value = value.replace(secret, "[REDACTED]")
    return _UNSAFE_TEXT.sub(" ", redact_log_text(value)).strip()[:maximum]


def _event_time(row: dict[str, object], start: datetime, end: datetime) -> datetime | None:
    timestamp = row.get("@timestamp", row.get("timestamp"))
    if not isinstance(timestamp, str) or len(timestamp) > 64:
        return None
    try:
        zoned = datetime.fromisoformat(timestamp)
        if zoned.tzinfo is None:
            return None
        event_at = _utc(zoned)
    except (ValueError, OverflowError):
        return None
    if event_at < start or event_at > end:
        return None
    return event_at


def _event(
    row: object, run_id: str, start: datetime, end: datetime, protected: list[str]
) -> SystemLogEvent | None:
    if not isinstance(row, dict):
        return None
    run_fields = (
        row.get("veriqRunId"),
        row.get("labels.veriq_run_id"),
        _nested(row, "labels", "veriq_run_id"),
    )
    bindings = [value for value in run_fields if value is not None]
    if not bindings or any(value != run_id for value in bindings):
        return None
    event_at = _event_time(row, start, end)
    if event_at is None:
        return None
    message = _text(row.get("message"), 4096, protected)
    if not message:
        return None
    level = row.get("log.level") or _nested(row, "log", "level") or row.get("level")
    service = row.get("service.name") or _nested(row, "service", "name") or row.get("service")
    return SystemLogEvent(
        event_at,
        _text(level, 16, protected).upper()[:16] or "UNKNOWN",
        _text(service, 100, protected) or "unknown",
        message,
    )


@contextmanager
def open_log_file(address: str) -> Iterator[tuple[int, int]]:
    """Open an exact regular file and return its descriptor and current length."""
    path = Path(address)
    with open_source_directory(path.parent) as directory:
        descriptor = os.open(
            path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory
        )
        try:
            info = os.fstat(descriptor)
            if not stat.S_ISREG(info.st_mode):
                raise SystemLogSourceError("SYSTEM_LOG_SOURCE_UNAVAILABLE")
            yield descriptor, info.st_size
        finally:
            os.close(descriptor)


class LogWindow(NamedTuple):
    """One exact online run and the UTC interval admitted for collection."""

    run_id: str
    start: datetime
    end: datetime


def parse_log_tail(
    raw: bytes, offset: int, window: LogWindow, protected: list[str]
) -> list[SystemLogEvent]:
    """Project exact Run observations from a bounded tail of JSON lines."""
    lines = raw.rsplit(b"\n", _MAX_TAIL_LINES)
    if offset or len(lines) > _MAX_TAIL_LINES:
        del lines[0]
    events = []
    for line in reversed(lines):
        if not line or len(line) > _MAX_LINE_BYTES:
            continue
        try:
            row = json.loads(line.decode("utf-8"))
        except (ValueError, RecursionError):
            continue
        if event := _event(row, *window, protected):
            events.append(event)
            if len(events) == _MAX_EVENTS:
                break
    return events


def read_local_log_tail(address: str, *, max_bytes: int) -> tuple[bytes, int]:
    """Return at most the requested bytes from the end of an exact regular file."""
    with open_log_file(address) as (descriptor, size):
        offset = max(0, size - max_bytes)
        return os.pread(descriptor, max_bytes, offset), offset


def _tail(address: str, window: LogWindow) -> list[SystemLogEvent]:
    raw, offset = read_local_log_tail(address, max_bytes=_MAX_BYTES)
    return parse_log_tail(raw, offset, window, [])


def _search_body(window: LogWindow, field: str) -> dict[str, object]:
    run_fields = (
        "veriqRunId",
        "veriqRunId.keyword",
        "labels.veriq_run_id",
        "labels.veriq_run_id.keyword",
    )
    bounds = {"gte": stamp(window.start), "lte": stamp(window.end)}
    bindings = {
        "bool": {
            "should": [{"term": {field: window.run_id}} for field in run_fields],
            "minimum_should_match": 1,
        }
    }
    clauses = {"filter": [bindings, {"range": {field: bounds}}]}
    if field == "timestamp":
        clauses["must_not"] = [{"exists": {"field": "@timestamp"}}]
    return {
        "size": _MAX_EVENTS,
        "timeout": "3s",
        "track_total_hits": False,
        "_source": [
            "veriqRunId",
            "labels.veriq_run_id",
            "@timestamp",
            "timestamp",
            "log.level",
            "level",
            "service.name",
            "service",
            "message",
        ],
        "query": {"bool": clauses},
        "sort": [{field: {"order": "desc", "unmapped_type": "date"}}],
    }


async def search_log_events(
    address: str,
    key: str,
    window: LogWindow,
    *,
    ca_bundle: str | None = None,
    username: str | None = None,
) -> list[SystemLogEvent]:
    """Search an admitted Elasticsearch destination and verify every returned event."""
    secrets = {key} if key else set()
    if username is not None:
        secrets.add(f"{username}:{key}")
    protected = protected_string_variants(secrets)
    events = []
    remaining = _MAX_BYTES
    async with asyncio.timeout(8):
        for field in ("@timestamp", "timestamp"):
            hits, consumed = await _search_log_indices(
                address,
                _log_authorization(key, username),
                _search_body(window, field),
                ca_bundle=ca_bundle,
                max_bytes=remaining,
            )
            remaining -= consumed
            for hit in hits:
                raw = hit.get("_source") if isinstance(hit, dict) else None
                if not isinstance(raw, dict) or ("@timestamp" in raw) != (field == "@timestamp"):
                    continue
                event = _event(raw, *window, protected)
                if event is not None:
                    events.append(event)
    return sorted(events, key=lambda item: (item.event_at, item.service, item.level, item.message))[
        -_MAX_EVENTS:
    ]


async def check_log_indices(
    address: str, key: str, *, ca_bundle: str | None = None, username: str | None = None
) -> None:
    """Check the admitted index search permissions without retrieving log events."""
    await _search_log_indices(
        address,
        _log_authorization(key, username),
        {"size": 0, "timeout": "3s", "track_total_hits": False, "query": {"match_none": {}}},
        ca_bundle=ca_bundle,
    )


def _log_authorization(key: str, username: str | None) -> str | None:
    if username is not None:
        return "Basic " + b64encode(f"{username}:{key}".encode()).decode("ascii")
    return f"ApiKey {key}" if key else None


async def _search_log_indices(
    address: str,
    authorization: str | None,
    body: dict[str, Any],
    *,
    ca_bundle: str | None,
    max_bytes: int = _MAX_BYTES,
) -> tuple[list[object], int]:
    headers = {"accept": "application/json", "accept-encoding": "identity"}
    if authorization:
        headers["authorization"] = authorization

    verify: bool | ssl.SSLContext = True
    if ca_bundle is not None:
        verify = ssl.create_default_context()
        verify.load_verify_locations(cafile=ca_bundle)

    raw = bytearray()
    with outbound(
        "http", "quality.system_log_search", uri="quality.system_log_search", method="POST"
    ) as call:
        async with (
            asyncio.timeout(8),
            httpx.AsyncClient(
                timeout=4, verify=verify, follow_redirects=False, trust_env=False
            ) as client,
            client.stream("POST", address, json=body, headers=headers) as response,
        ):
            call.status = response.status_code
            response.raise_for_status()
            if response.headers.get("content-encoding", "identity").lower() != "identity":
                raise SystemLogSourceError("SYSTEM_LOG_SOURCE_UNAVAILABLE")
            async for chunk in response.aiter_raw(chunk_size=64 * 1024):
                if len(raw) + len(chunk) > max_bytes:
                    raise SystemLogSourceError("SYSTEM_LOG_SOURCE_UNAVAILABLE")
                raw.extend(chunk)
        payload = json.loads(raw.decode("utf-8"))
        if (
            not isinstance(payload, dict)
            or payload.get("timed_out", False) is not False
            or _nested(payload, "_shards", "failed") not in (None, 0)
        ):
            raise SystemLogSourceError("SYSTEM_LOG_SOURCE_UNAVAILABLE")
        hits = _nested(payload, "hits", "hits")
        if not isinstance(hits, list) or len(hits) > body["size"]:
            raise SystemLogSourceError("SYSTEM_LOG_SOURCE_UNAVAILABLE")
    return hits, len(raw)


def normalize_log_window(run_id: str, start: datetime, end: datetime) -> LogWindow:
    """Validate the exact Run filter and convert timestamps to naive UTC."""
    try:
        run_id = str(UUID(run_id))
        start, end = _utc(start), _utc(end)
    except (ValueError, OverflowError):
        raise SystemLogSourceError("SYSTEM_LOG_INVALID_WINDOW") from None
    if start > end:
        raise SystemLogSourceError("SYSTEM_LOG_INVALID_WINDOW")
    return LogWindow(run_id, start, end)


async def fetch_system_logs(
    settings: Settings, source: str, run_id: str, start: datetime, end: datetime
) -> list[SystemLogEvent]:
    """Read only the approved source and return safe observations sorted by UTC time."""
    spec = settings.quality_log_sources.get(source)
    if spec is None:
        raise SystemLogSourceError("SYSTEM_LOG_SOURCE_UNKNOWN")
    if spec.development_only and settings.environment != "development":
        raise SystemLogSourceError("SYSTEM_LOG_SOURCE_UNAVAILABLE")
    window = normalize_log_window(run_id, start, end)

    try:
        if spec.kind == "LOCAL":
            events = await asyncio.to_thread(_tail, spec.address, window)
        else:
            key = spec.api_key.get_secret_value() if spec.api_key is not None else ""
            events = await search_log_events(
                spec.address, key, window, ca_bundle=settings.quality_elk_ca_bundle
            )
    except (httpx.HTTPError, OSError, ValueError, RecursionError):
        raise SystemLogSourceError("SYSTEM_LOG_SOURCE_UNAVAILABLE") from None
    return sorted(events, key=lambda item: item.event_at)

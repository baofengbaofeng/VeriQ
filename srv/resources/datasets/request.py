"""The server builds one request target and signature bytes from the approved connection.

Pages share the total deadline, network budget, and concurrency slot; failure returns no partial
rows.
"""

import asyncio
import errno
import hmac
import json
import logging
import re
import ssl
import time
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlencode, urlsplit

import httpx
from jsonschema import Draft202012Validator

from srv.core.contracts import canonical_bytes, validate_schema
from srv.core.logging_context import trace_headers
from srv.core.outbound import OutboundCall, outbound
from srv.core.problem import Problem
from srv.resources.datasets.mapping import (
    MappingBudget,
    complete_rows,
    invalid,
    map_response,
    pointer,
)
from srv.resources.datasets.policy import BoundDataset, SecretResolver, unavailable
from srv.resources.datasets.signing import auth_header, query_bytes

MAX_BYTES = 2 * 1024 * 1024
SLOTS = asyncio.Semaphore(4)
_WIRE_ACTIVE = ContextVar("dataset_wire_active", default=False)


def _hide_wire_record(_record: logging.LogRecord) -> bool:
    return not _WIRE_ACTIVE.get()


# HTTP stack debug events include upstream response headers; mask only the current dataset read
# context, while other async tasks keep their original log level.
for _name in ("httpcore.http11", "httpcore.connection"):
    logging.getLogger(_name).addFilter(_hide_wire_record)


def _limit() -> Problem:
    return Problem(422, "DATASET_RESPONSE_LIMIT", "Dataset response exceeds the budget")


def _incomplete() -> Problem:
    return Problem(422, "DATASET_PAGINATION_INCOMPLETE", "Dataset pagination did not complete")


def _argument_strings(source: dict[str, Any], args: dict[str, Any]) -> dict[str, str]:
    types = source["parameters"]
    if (
        set(args) != set(types)
        or validate_schema("JsonObject", args)
        or len(canonical_bytes(args)) > 65536
    ):
        raise unavailable()
    if any(not Draft202012Validator.TYPE_CHECKER.is_type(v, types[k]) for k, v in args.items()):
        raise unavailable()
    # Queries and expressions use the same typed argument projection: strings keep their original
    # text, other JSON types are normalized first, then the selected transport encoding runs.
    return {k: v if isinstance(v, str) else canonical_bytes(v).decode() for k, v in args.items()}


@dataclass
class _RequestInput:
    source: dict[str, Any]
    args: dict[str, Any]
    strings: dict[str, str]

    def value(self, node: str | dict[str, str]) -> str:
        """Resolve a literal or a typed parameter to request text."""
        return self.strings[node["parameter"]] if isinstance(node, dict) else node

    def ordered(self, entries: list[dict[str, Any]]) -> list[tuple[str, str]]:
        """Keep the declared ordering and duplicate query or form names."""
        return [(pair["name"], self.value(pair["value"])) for pair in entries]

    def query(self, page_number: int, cursor: str | None) -> list[tuple[str, str]]:
        """Append the current pagination position before signing."""
        # Pagination parameters are part of this request and must join the ordered sequence before
        # signing, so each page digest covers the pagination position actually sent.
        pairs = self.ordered(self.source["query"])
        paging = self.source.get("pagination")
        if paging:
            token = str(page_number) if paging["kind"] == "PAGE" else cursor
            if token is not None:
                pairs.append((paging["parameter"], token))
        return pairs

    def content(self) -> tuple[bytes, str]:
        """Encode exactly the bytes sent on the wire and their media type."""
        body = self.source["body"] or {}
        media = "application/json"
        if "raw" in body:
            content = self.value(body["raw"]).encode()
            media = "text/plain; charset=utf-8"
        elif "form" in body:
            content = urlencode(self.ordered(body["form"])).encode("ascii")
            media = "application/x-www-form-urlencoded"
        elif body:
            content = canonical_bytes(
                self.args[body["parameter"]] if "parameter" in body else body["json"]
            )
        else:
            content = b""
        return content, media


def _request_headers(
    request: _RequestInput, host: str, timestamp: str, media: str
) -> dict[str, str]:
    headers = {"Host": host, "Accept-Encoding": "identity"}
    for header, template in request.source["headers"].items():
        resolved = re.sub(
            r"\{\{(.*?)\}\}",
            lambda m: timestamp if m[1] == "request.timestamp" else request.strings[m[1][4:]],
            template,
        )
        if len(resolved) > 4096 or any(not 32 <= ord(c) <= 126 for c in resolved):
            raise unavailable()
        headers[header] = resolved
    if request.source["body"]:
        headers["Content-Type"] = media
    return headers


@dataclass
class _RequestBytes:
    pairs: list[tuple[str, str]]
    query: bytes
    content: bytes
    path: bytes

    def sign(
        self,
        request: _RequestInput,
        resolver: SecretResolver,
        timestamp: str,
        headers: dict[str, str],
    ) -> None:
        """Add the configured authentication header from the final request bytes."""
        auth = request.source["auth"]
        if auth["kind"] != "NONE":
            wire = {
                "QUERY": self.query,
                "BODY": self.content,
                "PATH": self.path,
                "METHOD": request.source["method"].encode(),
                "TIMESTAMP": timestamp.encode(),
            }
            key, header_value = auth_header(
                auth,
                resolver(auth["secretRef"], auth["secretVersionId"]),
                wire,
                request.strings,
                self.pairs,
            )
            headers[key] = header_value


# Dataset clients and transport tests use these named paging arguments to sign a specific request.
# pylint: disable-next=too-many-arguments
def build_request(
    config: BoundDataset,
    args: dict[str, Any],
    now_utc: datetime,
    key_resolver: SecretResolver,
    *,
    page_number: int = 1,
    cursor: str | None = None,
) -> httpx.Request:
    """The request URL uses the approved numeric address.

    TLS name and Host come from the same deployment source; signatures reuse the finally sent query
    and body.
    """
    request = _RequestInput(
        config.document["source"], args, _argument_strings(config.document["source"], args)
    )
    pairs = request.query(page_number, cursor)
    content, media = request.content()
    wire = _RequestBytes(pairs, query_bytes(pairs), content, request.source["path"].encode("ascii"))
    if len(wire.query) > 8192 or len(content) > 65536:
        raise unavailable()
    origin = urlsplit(config.connection.origin)
    url = httpx.URL(
        scheme="https",
        host=config.connection.address,
        port=origin.port,
        raw_path=wire.path + (b"?" + wire.query if wire.query else b""),
    )
    timestamp = str(int(now_utc.timestamp()))
    headers = _request_headers(request, origin.netloc, timestamp, media)
    wire.sign(request, key_resolver, timestamp, headers)
    if sum(len(name) + len(value) + 4 for name, value in headers.items()) > 16384:
        raise unavailable()
    return httpx.Request(
        request.source["method"],
        url,
        headers=headers,
        content=content,
        extensions={
            "sni_hostname": origin.hostname,
            "timeout": dict.fromkeys(("connect", "read", "write", "pool"), 4.0),
        },
    )


async def _page(
    transport: httpx.AsyncBaseTransport, wire: httpx.Request, remaining: int
) -> tuple[object, int]:
    # The debug filter protects the whole read with task-local state; connection failure and
    # cancellation also restore the caller's original log context.
    token = _WIRE_ACTIVE.set(True)
    try:
        with outbound("http", "dataset.request", uri="dataset.read", method=wire.method) as call:
            # Inject the trace ID only when the header budget allows and it does not overwrite an
            # existing field; remove it after the read, preserving the original signature bytes for
            # later retries.
            headers = trace_headers(call.span)
            size = sum(len(name) + len(value) + 4 for name, value in wire.headers.raw)
            size += sum(len(name) + len(value) + 4 for name, value in headers.items())
            inject = size <= 16384 and not any(header in wire.headers for header in headers)
            if inject:
                wire.headers.update(headers)
            try:
                return await _read_page(transport, wire, remaining, call)
            finally:
                if inject:
                    for header in headers:
                        del wire.headers[header]
    finally:
        _WIRE_ACTIVE.reset(token)


async def _read_page(
    transport: httpx.AsyncBaseTransport, wire: httpx.Request, remaining: int, call: OutboundCall
) -> tuple[object, int]:
    response = await transport.handle_async_request(wire)
    call.status = response.status_code
    try:
        if not 200 <= response.status_code < 300:
            raise Problem(502, "DATASET_UPSTREAM_REJECTED", "Dataset upstream rejected the read")
        if response.headers.get("content-encoding", "identity") != "identity":
            raise invalid()
        # Deduct the remaining budget by raw transport chunks, avoiding memory preallocation from
        # upstream-reported length or discovering oversize only after decompression.
        raw = bytearray()
        async for part in response.aiter_raw():
            if len(raw) + len(part) > remaining:
                raise _limit()
            raw.extend(part)
        try:
            return json.loads(raw), len(raw)
        except (ValueError, UnicodeError, RecursionError):
            raise invalid() from None
    finally:
        await response.aclose()


def verify_signature(
    config: BoundDataset, args: dict[str, Any], secret: SecretResolver, probe: dict[str, str]
) -> dict[str, bool]:
    """Build identical request bytes at a fixed UTC time and compare the signature in constant time.

    Return only the match state and never issue a request for the verification operation.
    """
    auth = config.document["source"]["auth"]
    if auth.get("algorithm") != "HMAC_SHA256":
        raise unavailable()
    # The datetime contract allows lowercase separators and a UTC suffix; normalize case before
    # standard-library parsing to support equivalent spellings of the same instant.
    try:
        at = datetime.fromisoformat(probe["at"].upper())
    except ValueError:
        raise unavailable() from None
    if at.tzinfo is None:
        raise unavailable()
    wire = build_request(config, args, at, secret)
    return {
        "signatureMatches": hmac.compare_digest(wire.headers[auth["header"]], probe["expected"])
    }


def open_transport() -> httpx.AsyncHTTPTransport:
    """Create an independent certificate-validating connection pool for one bounded read.

    It does not read environment proxies or reuse old authorized connections across reads.
    """
    # Explicitly create a TLS client context that validates peer certificates and hostnames; do not
    # enable session-key logging or proxies from environment variables.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_default_certs()
    return httpx.AsyncHTTPTransport(verify=context, trust_env=False, retries=0)


def _retryable_connect(error: BaseException | None) -> bool:
    if isinstance(error, httpx.ConnectTimeout):
        return True
    # Retry only when the exception chain contains a clear transient socket error; certificate
    # failures and connection errors with unknown causes must not be masked by retries.
    for _ in range(8):
        if error is None:
            break
        if isinstance(error, ssl.SSLError):
            return False
        if isinstance(error, OSError) and error.errno in {
            errno.ECONNRESET,
            errno.ECONNREFUSED,
            errno.ETIMEDOUT,
            errno.EHOSTUNREACH,
            errno.ENETUNREACH,
            errno.EAGAIN,
        }:
            return True
        error = error.__cause__ or error.__context__
    return False


async def _read_with_retry(
    client: httpx.AsyncBaseTransport,
    wire: httpx.Request,
    budget: int,
    allow_retry: bool,
    recheck: Callable[[], Awaitable[None]] | None,
) -> tuple[object, int]:
    try:
        return await _page(client, wire, budget)
    except (httpx.ConnectError, httpx.ConnectTimeout) as fault:
        # Reuse the signed GET request only when connection establishment failed;
        # never resend an already-sent request or a POST without declared
        # idempotency.
        if not allow_retry or not _retryable_connect(fault):
            raise
        if recheck:
            await recheck()
        return await _page(client, wire, budget)


def _next_page(
    paging: dict[str, Any] | None, page: object, seen: set[str]
) -> tuple[bool, str | None]:
    if not paging:
        return True, None
    token = pointer(page, paging["next"])
    if paging["kind"] == "PAGE":
        if not isinstance(token, bool):
            raise _incomplete()
        if not token:
            return True, None
    else:
        if token is None:
            return True, None
        if not isinstance(token, str) or not token or len(token) > 1024 or token in seen:
            raise _incomplete()
        seen.add(token)
        return False, token
    return False, None


@dataclass
class _PageReader:
    config: BoundDataset
    args: dict[str, Any]
    resolver: SecretResolver
    client: httpx.AsyncBaseTransport
    recheck: Callable[[], Awaitable[None]] | None

    async def fetch(self, mapped: MappingBudget) -> list[dict[str, Any]]:
        """Read the frozen pages under one mapping budget, rechecking access for each additional request."""
        rows = []
        seen: set[str] = set()
        budget = MAX_BYTES
        source = self.config.document["source"]
        paging = source.get("pagination")
        cursor = None
        for number in range(1, (paging["maxPages"] if paging else 1) + 1):
            if number > 1 and self.recheck:
                await self.recheck()
            wire = build_request(
                self.config,
                self.args,
                datetime.now(UTC),
                self.resolver,
                page_number=number,
                cursor=cursor,
            )
            page, size = await _read_with_retry(
                self.client,
                wire,
                budget,
                self.config.connection.retry_reads and source["method"] == "GET",
                self.recheck,
            )
            budget -= size
            rows.extend(map_response(self.config.document, page, budget=mapped))
            if time.monotonic() >= mapped.deadline:
                raise TimeoutError
            finished, cursor = _next_page(paging, page, seen)
            if finished:
                return complete_rows(rows)
        raise _incomplete()


async def fetch_rows(
    config: BoundDataset,
    args: dict[str, Any],
    key_resolver: SecretResolver,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
    recheck: Callable[[], Awaitable[None]] | None = None,
) -> list[dict[str, Any]]:
    """One logical read occupies one concurrency slot.

    Only a deployment-allowed GET connection failure retries once, sharing the ten-second deadline
    for paging and retries.
    """
    if SLOTS.locked():
        raise Problem(429, "DATASET_BUSY", "Dataset request capacity exhausted")
    deadline = time.monotonic() + 10
    async with SLOTS:
        try:
            async with asyncio.timeout(10), transport or open_transport() as client:
                return await _PageReader(config, args, key_resolver, client, recheck).fetch(
                    MappingBudget(deadline=deadline)
                )
        except (TimeoutError, httpx.TimeoutException):
            raise Problem(504, "DATASET_REQUEST_TIMEOUT", "Dataset read timed out") from None
        except httpx.HTTPError:
            raise Problem(
                502, "DATASET_TRANSPORT_FAILED", "Dataset upstream is unavailable"
            ) from None
        except (UnicodeError, ValueError, RecursionError):
            raise invalid() from None


def masked_preview(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Preview exposes the row count and the declared field names actually present in the first ten rows.

    Even row keys may carry business information, so keys and values are kept out of management
    responses.
    """
    return {
        "rowCount": len(rows),
        "sample": [{"fields": sorted(row["values"])} for row in rows[:10]],
    }

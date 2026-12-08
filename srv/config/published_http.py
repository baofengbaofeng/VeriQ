"""Django static publishing only serves the validated inventory and registered frontend pages."""

from collections.abc import AsyncIterator
from typing import BinaryIO
from uuid import uuid4
import mimetypes
import os
import re

from asgiref.sync import sync_to_async
from django.http import (
    HttpRequest,
    HttpResponse,
    HttpResponseBase,
    JsonResponse,
    StreamingHttpResponse,
)
from django.utils.cache import get_conditional_response
from django.utils.http import http_date, parse_http_date_safe

from srv.config.published_site import PublishedSite, _published_file
from srv.core.logging_context import inbound_trace, trace_headers
from srv.release_support import TRACE_VIEWER_DOCUMENTS

_TRACE_VIEWER_CSP = "; ".join(
    (
        "default-src 'none'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self' blob:",
        "frame-src 'self' data:",
        "frame-ancestors 'self'",
        "worker-src 'self' blob:",
        "manifest-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
    )
)
_GUIDE_CSP = "; ".join(
    (
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "connect-src 'self'",
        "frame-src 'self'",
        "frame-ancestors 'self'",
        "base-uri 'none'",
        "form-action 'none'",
    )
)


def _headers(request: HttpRequest) -> dict[str, str]:
    trace = inbound_trace(request.headers, str(uuid4()))
    assert trace.request_id is not None
    return {
        "X-Request-Id": trace.request_id,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Accept-CH": "Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version",
        **trace_headers(trace),
    }


def routing_error(request: HttpRequest, *, status: int) -> JsonResponse:
    """Return the standard error when the public path is unregistered or the method is not open."""
    if status == 404:
        code, message = "NOT_FOUND", "API endpoint not found"
    else:
        code, message = "METHOD_NOT_ALLOWED", "Method not allowed"
    headers = _headers(request)
    return JsonResponse(
        {"code": code, "message": message, "details": {}, "requestId": headers["X-Request-Id"]},
        status=status,
        headers=headers,
    )


class _FileBody:
    def __init__(self, stream: BinaryIO, remaining: int) -> None:
        self.stream, self.remaining = stream, remaining

    async def __aiter__(self) -> AsyncIterator[bytes]:
        read = sync_to_async(self.stream.read, thread_sensitive=False)
        while self.remaining:
            chunk = await read(min(self.remaining, 64 * 1024))
            if not chunk:
                break
            self.remaining -= len(chunk)
            yield chunk

    def close(self) -> None:
        """Release the file descriptor held by a static response; called when the response completes for a full send.

        End of a byte range, or mid-stream close.
        """
        self.stream.close()


def _bounds(header: str, size: int) -> tuple[int, int] | None:
    matched = re.fullmatch(r"bytes=([0-9]{0,20})-([0-9]{0,20})", header)
    if matched is None:
        return None
    first, last = matched.groups()
    if not first and not last:
        return None
    if first:
        start = int(first)
        end = min(size, int(last) + 1) if last else size
    else:
        start = max(0, size - int(last))
        end = size
    if start >= end:
        raise ValueError("Unsatisfiable range")
    return (start, end) if (start, end) != (0, size) else None


def _asset_headers(
    request: HttpRequest, site: PublishedSite, relative: str, modified: int, etag: str
) -> dict[str, str]:
    """Build conditional caching and document policy headers for an inventoried asset."""
    headers = _headers(request)
    if relative in TRACE_VIEWER_DOCUMENTS:
        headers["Content-Security-Policy"] = _TRACE_VIEWER_CSP
    elif relative in site.guide_documents:
        headers["Content-Security-Policy"] = _GUIDE_CSP
    hashed = re.fullmatch(r"assets/.+-[A-Za-z0-9_-]{8,}\.[^/]+", relative)
    headers.update(
        {
            "Cache-Control": "public, max-age=31536000, immutable" if hashed else "no-cache",
            "Accept-Ranges": "bytes",
            "Last-Modified": http_date(modified),
            "ETag": etag,
        }
    )
    return headers


def _range_response(
    request: HttpRequest,
    stream: BinaryIO,
    relative: str,
    headers: dict[str, str],
    length: int,
    *,
    error_status: int | None = None,
) -> HttpResponseBase:
    """Deliver the requested byte range, releasing the descriptor immediately for HEAD."""
    status = error_status or (206 if "Content-Range" in headers else 200)
    media_type, encoding = mimetypes.guess_type(relative)
    if encoding == "gzip":
        media_type = "application/gzip"
    elif encoding is not None:
        media_type = "application/octet-stream"
    if request.method == "HEAD":
        stream.close()
        return HttpResponse(
            status=status,
            headers=headers,
            content_type=media_type or "application/octet-stream",
        )
    return StreamingHttpResponse(
        _FileBody(stream, length),
        status=status,
        headers=headers,
        content_type=media_type or "application/octet-stream",
    )


def _request_range(
    request: HttpRequest, length: int, etag: str, modified: int
) -> tuple[int, int] | None:
    """Apply the byte range only when its validator matches the current asset."""
    if_range = request.headers.get("If-Range")
    since = parse_http_date_safe(if_range) if if_range else None
    can_range = not if_range or if_range == etag or (since is not None and modified <= since)
    return _bounds(request.headers.get("Range", ""), length) if can_range else None


def _conditional_response(
    request: HttpRequest, etag: str, modified: int, headers: dict[str, str]
) -> HttpResponseBase | None:
    """Return only a conditional HTTP response that replaces delivery of the actual file."""
    conditional = get_conditional_response(
        request, etag=etag, last_modified=modified, response=HttpResponse(headers=headers)
    )
    if conditional is not None and conditional.status_code != 200:
        for name, value in headers.items():
            conditional.headers.setdefault(name, value)
        return conditional
    return None


def _file_response(
    request: HttpRequest, site: PublishedSite, relative: str, *, error_status: int | None = None
) -> HttpResponseBase:
    if request.method not in {"GET", "HEAD"}:
        return routing_error(request, status=405)
    if relative not in site.public_files:
        return routing_error(request, status=404)
    try:
        path = _published_file(site.root, relative)
        # The streaming response owns the descriptor after this function returns.
        # pylint: disable-next=consider-using-with
        stream = open(path, "rb", opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW))
    except (OSError, ValueError):
        return routing_error(request, status=404)

    try:
        facts = os.fstat(stream.fileno())
        length, modified = facts.st_size, int(facts.st_mtime)
        if error_status is not None:
            headers = {**_headers(request), "Content-Length": str(length)}
            return _range_response(
                request, stream, relative, headers, length, error_status=error_status
            )
        etag = '"' + site.public_digests[relative] + '"'
        headers = _asset_headers(request, site, relative, modified, etag)
        conditional = _conditional_response(request, etag, modified, headers)
        if conditional is not None:
            stream.close()
            return conditional

        try:
            bounds = _request_range(request, length, etag, modified)
        except ValueError:
            stream.close()
            return HttpResponse(
                status=416, headers={**headers, "Content-Range": f"bytes */{length}"}
            )

        if bounds is not None:
            start, end = bounds
            headers["Content-Range"] = f"bytes {start}-{end - 1}/{length}"
            stream.seek(start)
            length = end - start
        headers["Content-Length"] = str(length)
        return _range_response(request, stream, relative, headers, length)
    except BaseException:
        stream.close()
        raise


async def respond_published(
    request: HttpRequest, site: PublishedSite, relative: str, *, error_status: int | None = None
) -> HttpResponseBase:
    """Open the approved file outside the request thread, then serve the response as an ASGI byte stream."""
    return await sync_to_async(_file_response)(request, site, relative, error_status=error_status)

"""Propagate trace and span identifiers between inbound requests, business logs.

Downstream calls via task-local context so concurrent requests do not pollute each other.
"""

from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
import re
import secrets

_TRACE_HEADER = "x-trace-id"
_SPAN_HEADER = "x-cspanid"


@dataclass(frozen=True, slots=True)
class TraceContext:
    """Immutable context carrying trace and current span identifiers; inbound requests also store a public request ID.

    Later child calls can continue correlating with the original request.
    """

    trace_id: str
    span_id: str
    request_id: str | None = None


_current_trace: ContextVar[TraceContext | None] = ContextVar("veriq_trace", default=None)


def _identifier(value: str, width: int) -> str:
    if len(value) == width and re.fullmatch("[0-9a-fA-F]+", value) and int(value, 16):
        return value.lower()
    generated = secrets.token_hex(width // 2)
    while generated == "0" * width:
        generated = secrets.token_hex(width // 2)
    return generated


def current_trace() -> TraceContext | None:
    """Read the request or background correlation context bound to the current async task.

    Return nothing outside a binding scope, leaving the caller to decide whether to create one.
    """
    return _current_trace.get()


def new_trace() -> TraceContext:
    """Create non-zero hexadecimal trace and span identifiers for an independent background job without a public.

    Request ID, for calls that have no inbound request.
    """
    return TraceContext(_identifier("", 32), _identifier("", 16))


def inbound_trace(headers: Mapping[str, str], request_id: str) -> TraceContext:
    """Validate the length and non-zero hexadecimal format of the inbound trace and span separately.

    Regenerate invalid fields independently, and attach the server-side public request ID.
    """
    return TraceContext(
        _identifier(headers.get(_TRACE_HEADER, ""), 32),
        _identifier(headers.get(_SPAN_HEADER, ""), 16),
        request_id,
    )


@contextmanager
def use_trace(trace: TraceContext) -> Iterator[None]:
    """Bind the trace context to the current async task on entering the scope.

    Restore the caller's original context via the token on normal completion or exceptional exit.
    """
    token = _current_trace.set(trace)
    try:
        yield
    finally:
        _current_trace.reset(token)


def child_span() -> TraceContext:
    """Create an independent span for a downstream call and inherit the existing trace and public request ID.

    Establish a new background trace context when there is no parent.
    """
    trace = current_trace()
    if trace is None:
        return new_trace()
    return TraceContext(trace.trace_id, _identifier("", 16), trace.request_id)


def trace_headers(trace: TraceContext) -> dict[str, str]:
    """Map the confirmed trace and span identifiers to fixed header fields for reuse by inbound responses.

    Downstream requests, without outputting the public request ID.
    """
    return {_TRACE_HEADER: trace.trace_id, _SPAN_HEADER: trace.span_id}

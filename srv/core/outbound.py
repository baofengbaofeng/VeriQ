"""Share result logging and parent-child span correlation at the server downstream transport boundary.

Uniformly handle success, exceptions, and cancellation, and isolate diagnostic output failures.
"""

import asyncio
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field
from logging import ERROR
import smtplib
from time import monotonic
from typing import Any, Literal

from botocore.exceptions import ClientError

from srv.core.log import log
from srv.core.logging_context import TraceContext, child_span, current_trace, new_trace, use_trace

Transport = Literal["http", "mysql", "smtp"]


@dataclass
class OutboundCall:  # pylint: disable=too-many-instance-attributes
    """Carry transport metadata and trace state until the downstream operation settles."""

    transport: Transport
    event: str
    fields: dict[str, str]
    failure_event: str | None = None
    status: int | None = None
    parent: TraceContext = field(init=False)
    span: TraceContext = field(init=False)
    started: float = field(default_factory=monotonic, init=False)
    finished: bool = field(default=False, init=False)

    def __post_init__(self) -> None:
        self.parent = current_trace() or new_trace()
        with use_trace(self.parent):
            self.span = child_span()

    def finish(self, error: BaseException | None = None) -> None:
        """Idempotently record the final result and duration of a downstream call.

        Correlate the child call identifier via the parent span, and avoid duplicate records on repeated completion or
        stream close.
        """
        if self.finished:
            return
        self.finished = True
        fields: dict[str, Any] = {
            **self.fields,
            "cspanid": self.span.span_id,
            "proc_time": monotonic() - self.started,
        }
        # When log output is unavailable, the transport call's original result or exception must be preserved, so
        # suppress errors from the diagnostic output itself within the parent span scope.
        with suppress(Exception), use_trace(self.parent):
            if error is not None or (self.status is not None and self.status >= 300):
                error_type = type(error).__name__ if error is not None else "HTTPStatusError"
                code: int | str = error_type
                if self.status is not None and self.status >= 300:
                    code = self.status
                elif isinstance(error, smtplib.SMTPResponseException):
                    code = error.smtp_code
                elif self.transport == "mysql" and error is not None and error.args:
                    # Do not interpret a boolean exception argument as an error number.
                    if type(error.args[0]) is int:  # pylint: disable=unidiomatic-typecheck
                        code = error.args[0]
                log(
                    f"_com_{self.transport}_failure",
                    self.failure_event or self.event,
                    level=ERROR,
                    errno=code,
                    errmsg=error_type,
                    **fields,
                )
            else:
                log(f"_com_{self.transport}_success", self.event, **fields)


@contextmanager
def outbound(
    transport: Transport,
    event: str,
    *,
    failure_event: str | None = None,
    **fields: str,
) -> Iterator[OutboundCall]:
    """Bind an independent child span during a downstream operation.

    Record a single result on the parent span on exit; exceptions and async cancellation are recorded and still
    propagated to the caller.
    """
    call = OutboundCall(transport, event, fields, failure_event)
    try:
        with use_trace(call.span):
            yield call
    except (Exception, asyncio.CancelledError) as error:
        call.finish(error)
        raise
    call.finish()


@contextmanager
def s3_operation(event: str) -> Iterator[None]:
    """Wrap the object-store call and the caller's reading of the response stream within the scope.

    Pass status codes from service errors to the unified downstream result log.
    """

    with outbound("http", event, uri=event) as call:
        try:
            yield
        except ClientError as error:
            status = error.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
            # Exclude booleans when recognizing a numeric response status.
            if type(status) is int:  # pylint: disable=unidiomatic-typecheck
                call.status = status
            raise

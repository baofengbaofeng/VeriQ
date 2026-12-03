"""Uniformly render server and dependency logs to the diagnostic stream, correlate the current trace.

Isolate raw messages and exception contents of sensitive dependencies.
"""

from datetime import UTC, datetime
import logging
import os
import re
from typing import Any

from srv.core.log_format import render_log
from srv.core.logging_context import current_trace

NOTICE = logging.INFO
STRACE = 27
TRACE = 15

_LEVELS = {
    "FATAL": logging.CRITICAL,
    "ERROR": logging.ERROR,
    "WARNING": logging.WARNING,
    "STRACE": STRACE,
    "NOTICE": NOTICE,
    "TRACE": TRACE,
    "DEBUG": logging.DEBUG,
}
_LEVEL_NAMES = {value: name for name, value in _LEVELS.items()}
_SENSITIVE_SOURCES = {
    "aiosmtplib",
    "anthropic",
    "boto3",
    "botocore",
    "django",
    "httpcore",
    "httpx",
    "mcp",
    "openai",
    "s3transfer",
    "starlette",
    "urllib3",
    "uvicorn",
}
_EVENT_NAME = re.compile(r"[a-z][a-z0-9_]{0,63}(?:\.[a-z][a-z0-9_]{0,63}){0,3}")
_logger = logging.getLogger("veriq")
_logger.setLevel(NOTICE)


def _trace_fields() -> dict[str, str]:
    trace = current_trace()
    if trace is None:
        return {}
    fields = {"traceid": trace.trace_id, "spanid": trace.span_id}
    if trace.request_id is not None:
        fields["request_id"] = trace.request_id
    return fields


def log(tag: str, event: str, *, level: int = NOTICE, **fields: Any) -> None:
    """Emit structured fields pre-filtered by the caller; trace identifiers come from the current task context.

    The business call site is preserved as the log source location.
    """
    if _logger.isEnabledFor(level):
        context = _trace_fields()
        for key in ("traceid", "spanid", "request_id"):
            fields.pop(key, None)
        child = fields.pop("cspanid", None)
        if child is not None:
            context["cspanid"] = child
        _logger.log(
            level,
            event,
            stacklevel=2,
            extra={"veriq_tag": tag, "veriq_fields": {**context, "event": event, **fields}},
        )


class LogFormatter(logging.Formatter):
    """Render business logs and dependency diagnostics under a unified protocol.

    Sensitive dependencies retain only the source and exception type to prevent leaking raw requests or error details.
    """

    def format(self, record: logging.LogRecord) -> str:
        level = _LEVEL_NAMES.get(record.levelno, "NOTICE")
        fields = getattr(record, "veriq_fields", None)
        if fields is None:
            fields = {**_trace_fields(), "source": record.name}
            if record.exc_info and record.exc_info[0]:
                fields["error_type"] = record.exc_info[0].__name__
            sensitive = record.name.partition(".")[0] in _SENSITIVE_SOURCES
            event = getattr(record, "event", None)
            if not sensitive and isinstance(event, str) and _EVENT_NAME.fullmatch(event):
                fields["event"] = event
            fields["_msg"] = (
                "dependency diagnostic" if sensitive else self._dependency_message(record)
            )
        return render_log(
            level,
            datetime.fromtimestamp(record.created, UTC),
            f"{record.filename}:{record.lineno}" if record.filename and record.lineno else "",
            getattr(record, "veriq_tag", "_undef"),
            fields,
        )

    @staticmethod
    def _dependency_message(record: logging.LogRecord) -> str:
        try:
            return record.getMessage()
        except (TypeError, ValueError):
            return "dependency diagnostic unavailable"


def configure_logging() -> None:
    """Configure the standard error diagnostic stream and unified renderer for standalone service processes.

    Default to NOTICE and above, and merge dependencies' own handlers.
    """
    level = _LEVELS.get(os.environ.get("LOG_LEVEL", "").strip().upper(), NOTICE)
    handler = logging.StreamHandler()
    handler.setLevel(level)
    handler.setFormatter(LogFormatter())
    logging.basicConfig(handlers=[handler], level=level, force=True)
    # The standard logging handler's debug error output echoes raw messages and arguments; disable that bypass here so
    # diagnostics still go through the unified renderer.
    logging.raiseExceptions = False
    _logger.setLevel(level)
    # Dependencies that already had their own handlers at import time must also pass through the redaction boundary;
    # walk the registry directly to cover dotted-name loggers whose parents are not yet created.
    for dependency in logging.Logger.manager.loggerDict.copy().values():
        if not isinstance(dependency, logging.Logger):
            continue
        for existing in dependency.handlers[:]:
            dependency.removeHandler(existing)
        dependency.propagate = True

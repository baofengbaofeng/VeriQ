"""Provide UTC time aligned with MySQL DATETIME and public time formats."""

from datetime import UTC, datetime


def now() -> datetime:
    """Return a naive UTC wall-clock time stripped of tzinfo, strictly aligned with DATETIME(fsp=6) columns.

    The stamp() serialization convention.
    """
    return datetime.now(UTC).replace(tzinfo=None)


def stamp(value: datetime) -> str:
    """Format a naive UTC time as ISO8601 with microsecond precision and append a Z suffix for API.

    Email expiration display.
    """
    return value.isoformat(timespec="microseconds") + "Z"

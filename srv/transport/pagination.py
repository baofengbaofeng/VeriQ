"""Collection queries perform search, stable sorting, counting.

Page locating within the current authorization scope and a consistent snapshot; the response total never includes
excluded subjects or conditions.
"""

import re
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any, Protocol

from srv.core.contracts import validate_schema
from srv.core.problem import Problem
from srv.transport.sorting import FIELDS, parse_sort


# Pagination needs only the repeated values for each requested key.
class QueryArguments(Protocol):  # pylint: disable=too-few-public-methods
    """Allow Django and legacy transport to read the same repeated and exact query parameters as-is.

    Shared by business validation.
    """

    def get_query_arguments(self, name: str, strip: bool = True) -> list[str]:
        """Return all submitted values in order, optionally stripping outer whitespace."""
        ...


def argument(handler: QueryArguments, name: str) -> str | None:
    """All single-value query conditions reject duplicate parameters and read raw text for business validation.

    Avoiding different interpretations of the same request by different clients or proxies.
    """
    values = handler.get_query_arguments(name, strip=False)
    if len(values) > 1:
        raise Problem(400, "INVALID_FILTER", f"{name} must appear only once")
    return values[0] if values else None


def date_filter(handler: QueryArguments, name: str) -> date | None:
    """Read a calendar day in the supported database range."""
    value = argument(handler, name)
    if value is None:
        return None
    try:
        if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value) is None:
            raise ValueError
        parsed = date.fromisoformat(value)
        if parsed.year < 1000:
            raise ValueError
        return parsed
    except ValueError:
        raise Problem(400, "INVALID_FILTER", f"Invalid {name} date") from None


def identifier_filter(handler: QueryArguments, name: str) -> str | None:
    """Optional UUIDs follow the Id contract of persistent entities; absence is allowed, while explicit empty.

    Duplicate, or whitespace-containing values are uniformly rejected.
    """
    value = argument(handler, name)
    if value is not None and validate_schema("Id", value):
        raise Problem(400, "INVALID_FILTER", f"Invalid {name}")
    return value


def instant_filter(handler: QueryArguments, name: str) -> datetime | None:
    """Read an RFC 3339 instant and normalize it to the UTC database clock."""
    value = argument(handler, name)
    if value is None:
        return None
    try:
        if not re.fullmatch(
            r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-5][0-9]:[0-5][0-9]"
            r"(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-5][0-9])",
            value,
        ):
            raise ValueError
        parsed = datetime.fromisoformat(value).astimezone(UTC).replace(tzinfo=None)
        if parsed.year < 1000:
            raise ValueError
        return parsed
    except (OverflowError, ValueError):
        raise Problem(400, "INVALID_FILTER", f"Invalid {name} instant") from None


def identifiers_filter(handler: QueryArguments, name: str, maximum: int = 100) -> tuple[str, ...]:
    """Validate a bounded comma-separated selection of persistent UUIDs."""
    value = argument(handler, name)
    if value is None:
        return ()
    if len(value) > maximum * 37 - 1:
        raise Problem(400, "INVALID_FILTER", f"Invalid {name}")
    values = value.split(",", maximum)
    if len(values) > maximum or any(validate_schema("Id", item) for item in values):
        raise Problem(400, "INVALID_FILTER", f"Invalid {name}")
    return tuple(dict.fromkeys(values))


def text_filter(
    handler: QueryArguments,
    name: str,
    *,
    key: bool = False,
    secret: bool = False,
    maximum: int = 160,
) -> str | None:
    """Exact text conditions preserve the original value and reject duplicate, empty, and overlong input; resource keys.

    Secret references follow their respective write syntax.
    """
    value = argument(handler, name)
    if value is None:
        return None
    invalid_length = not value or len(value) > maximum
    if (
        invalid_length
        or (key and bool(validate_schema("Key", value)))
        or (secret and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]{0,159}", value) is None)
    ):
        raise Problem(400, "INVALID_FILTER", f"Invalid {name}")
    return value


def enums(
    handler: QueryArguments, name: str, choices: set[str], *, multiple: bool = False
) -> list[str]:
    """Enum conditions are validated before entering the database.

    Comma multi-select is only open to conditions that explicitly declare multi-select support, and invalid literals
    cannot be silently ignored.
    """
    raw = argument(handler, name)
    if raw is None:
        return []
    values = raw.split(",") if multiple else [raw]
    if any(value not in choices for value in values):
        raise Problem(400, "INVALID_FILTER", f"Invalid {name} filter")
    return values


@dataclass(frozen=True)
class Page:
    """Save validated page number, size, and search conditions; database counting.

    Results use a request-specific repeatable-read transaction, and newly committed data remains observable across
    requests.
    """

    page: int = 1
    size: int = 25
    q: str = ""
    sort: tuple[str, ...] = ()

    def ordering(self, *fallback: str) -> tuple[str, ...]:
        """Finish ties deterministically, including when many records share a creation time."""
        included = {field.lstrip("-") for field in self.sort}
        return self.sort + tuple(
            name
            for name in (fallback or ("-created_at", "-id"))
            if name.lstrip("-") not in included
        )

    @classmethod
    def read(cls, handler: QueryArguments, table: str = "") -> "Page":
        """By default read page one with twenty-five items, rejecting legacy cursors, duplicate parameters.

        Page numbers containing signs, whitespace, or decimals; the page size must not exceed one hundred.
        """
        if any(
            handler.get_query_arguments(key, strip=False) for key in ("limit", "cursor", "after")
        ):
            raise Problem(400, "INVALID_PAGE", "Use page and size for list queries")
        numbers = []
        for name, default in (("page", "1"), ("size", "25")):
            value = argument(handler, name)
            value = default if value is None else value
            if not value.isascii() or not value.isdecimal() or len(value) > 16:
                raise Problem(400, "INVALID_PAGE", f"{name} must be a positive integer")
            number = int(value)
            if number < 1 or (name == "size" and number > 100) or number > 9007199254740991:
                raise Problem(400, "INVALID_PAGE", f"{name} is outside the supported range")
            numbers.append(number)
        term = argument(handler, "q") or ""
        if len(term) > 254:
            raise Problem(400, "INVALID_FILTER", "Search query is limited to 254 characters")
        sort = parse_sort(argument(handler, "sort"), FIELDS[table] if table else {})
        return cls(numbers[0], numbers[1], term.strip(), sort)

    def result(self, items: list[Any], total: int) -> dict[str, Any]:
        """Assemble pagination metadata for the current conditions.

        Out-of-range requests preserve the original page number and true matching total, and an empty set has zero total
        pages rather than a fictitious matching page.
        """
        return {
            "items": items,
            "page": self.page,
            "size": self.size,
            "total": total,
            "totalPages": (total + self.size - 1) // self.size,
        }


def boolean_filter(handler: QueryArguments, name: str) -> bool | None:
    """Read an optional boolean query parameter; absent means None, and an invalid literal raises INVALID_FILTER."""
    value = argument(handler, name)
    if value is None:
        return None
    if value not in {"true", "false"}:
        raise Problem(400, "INVALID_FILTER", f"{name} must be true or false")
    return value == "true"

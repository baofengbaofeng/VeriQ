"""Controlled temporary tables execute SQL queries through a shared working copy; the revision lock gives edits, counts.

Page results the same data identity.
"""

import asyncio
from hashlib import sha256
from logging import ERROR
from datetime import timedelta
from typing import Any

from django.db import DatabaseError

from srv.config.settings import Settings
from srv.core.clock import now
from srv.core.contracts import canonical_bytes
from srv.core.log import log
from srv.core.problem import Problem
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.resources.services import editor_choices

# Business bodies are still independently limited to ten MiB; transport reserves space for UUIDs, positions, and JSON
# wrapping, and must not shrink the existing queryable draft range.
TABLE_QUERY_BYTES = 64 * 1024 * 1024
TABLE_QUERY_BODY_LIMIT = TABLE_QUERY_BYTES + 4096
TABLE_QUERY_TTL = timedelta(minutes=30)
PACKED_DATASET = "DATASET_ROWS_PACKED"
DRAFT_DATASET = "DATASET_DRAFT_ROWS"
TABLE_QUERY_KINDS = {
    "DATASET_FIELDS",
    "DATASET_ROWS",
    "IMPORT_MAPPING",
    "MESSAGE_TABLE",
    "EDITOR_CHOICES",
    "FORM_ROWS",
    "V1_UNDECLARED_FIELDS",
}


def _search_value(kind: str, value: Any) -> str:
    """Each table kind matches only its explicitly declared display fields.

    Clients cannot change the database query structure by passing column names or expressions.
    """
    try:
        if kind == "FORM_ROWS":
            if (
                not isinstance(value, dict)
                or not isinstance(value.get("terms"), list)
                or set(value) - {"id", "index", "type", "terms", "exact"}
                or (value.get("exact") is not None and not isinstance(value["exact"], bool))
            ):
                raise ValueError
            values = value["terms"]
        elif kind == "V1_UNDECLARED_FIELDS":
            values = [value["name"]]
        elif kind == "DATASET_FIELDS":
            if not isinstance(value, list) or len(value) != 2:
                raise ValueError
            values = [value[0], value[1]["type"]]
        elif kind == "DATASET_ROWS":
            values = [value["row"]["key"]]
            if (not isinstance(value["index"], int) or isinstance(value["index"], bool)) or value[
                "index"
            ] < 0:
                raise ValueError
        elif kind == "IMPORT_MAPPING":
            values = [value["header"], value["field"], value["type"]]
        else:
            values = [cell["text"] for cell in value["cells"]]
        if not all(isinstance(item, str) for item in values):
            raise ValueError
        return "\n".join(values).lower()
    except (KeyError, TypeError, ValueError):
        raise Problem(
            400, "INVALID_REQUEST", "Table row does not match its declared kind"
        ) from None


def prepare_temporary_rows(
    kind: str, rows: list[dict[str, Any]]
) -> tuple[list[dict[str, Any]], int]:
    """Accept only bounded portable JSON and unique stable row identifiers.

    Failure does not replace part of an existing working copy.
    """
    if kind not in TABLE_QUERY_KINDS or not isinstance(rows, list) or len(rows) > 500000:
        raise Problem(400, "INVALID_REQUEST", "Invalid temporary table kind or rows")
    try:
        size = len(canonical_bytes(rows))
    except (ValueError, TypeError, RecursionError):
        raise Problem(400, "INVALID_REQUEST", "Table rows must be portable JSON") from None
    if size > TABLE_QUERY_BYTES:
        raise Problem(413, "BODY_TOO_LARGE", "Temporary table exceeds its size limit")
    if kind == "V1_UNDECLARED_FIELDS":
        rows, size = _prepare_private_fields(rows, size)
    if kind == "EDITOR_CHOICES":
        return editor_choices.project(rows, size, TABLE_QUERY_BYTES)
    prepared, seen = [], set()
    for position, item in enumerate(rows):
        if not isinstance(item, dict) or set(item) != {"id", "value"}:
            raise Problem(400, "INVALID_REQUEST", "A table row requires id and value")
        identifier = item["id"]
        if not isinstance(identifier, str) or not 1 <= len(identifier) <= 160 or identifier in seen:
            raise Problem(400, "INVALID_REQUEST", "Table row identifiers must be unique")
        seen.add(identifier)
        search_text = _search_value(kind, item["value"])
        if len(search_text.encode("utf-8")) > 16777215:
            raise Problem(413, "BODY_TOO_LARGE", "Temporary row search text exceeds its size limit")
        prepared.append(
            {
                "row_id": identifier,
                "position": position,
                "value": item["value"],
                "search_text": search_text,
            }
        )
    if kind == "IMPORT_MAPPING":
        prepared.sort(key=lambda row: (bool(row["value"].get("_known")), row["position"]))
        for position, row in enumerate(prepared):
            row["position"] = position
    return prepared, size


def _prepare_private_fields(
    rows: list[dict[str, Any]], size: int
) -> tuple[list[dict[str, Any]], int]:
    """Validate the frozen private field projection and account for the expanded storage size."""
    if (
        len(rows) != 1
        or not isinstance(rows[0], dict)
        or set(rows[0]) != {"id", "value"}
        or rows[0]["id"] != "source"
    ):
        raise Problem(400, "INVALID_REQUEST", "Invalid private field projection")
    source = rows[0].get("value")
    if (
        not isinstance(source, dict)
        or set(source) != {"declared", "keys"}
        or any(
            not isinstance(names, list)
            or len(names) > 500000
            or any(not isinstance(name, str) for name in names)
            or len(set(names)) != len(names)
            for names in source.values()
        )
    ):
        raise Problem(400, "INVALID_REQUEST", "Invalid private field names")
    declared = set(source["declared"])
    rows = [
        {"id": sha256(name.encode()).hexdigest(), "value": {"name": name}}
        for name in source["keys"]
        if name not in declared
    ]
    size = max(size, len(canonical_bytes(rows)))
    if size > TABLE_QUERY_BYTES:
        raise Problem(413, "BODY_TOO_LARGE", "Field projection exceeds capacity")
    return rows, size


def prepare_http_sample(
    binding: str,
    sample: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], int]:
    """Register preview field names and an irreversible scope fingerprint, without saving server return values."""
    prepared = [{"row_id": "binding", "position": 0, "value": binding, "search_text": ""}]
    for index, row in enumerate(sample):
        prepared.append(
            {
                "row_id": str(index),
                "position": index + 1,
                "value": row,
                "search_text": "\n".join(row["fields"]).lower(),
            }
        )
    return prepared, len(canonical_bytes(prepared))


def pack_dataset_rows(
    kind: str, rows: list[dict[str, Any]], size: int
) -> tuple[str, list[dict[str, Any]]]:
    """Write medium-sized large datasets as one snapshot, preserving validated IDs, original values.

    Search projections, avoiding per-row index creation blocking the first screen.
    """
    if kind != "DATASET_ROWS" or len(rows) < 4096 or size > 16 * 1024 * 1024:
        return kind, rows
    return PACKED_DATASET, [
        {
            "row_id": "rows",
            "position": 0,
            "value": [[row["row_id"], row["value"], row["search_text"]] for row in rows],
            "search_text": "",
        }
    ]


def delete_table_query_values(alias: str, identifiers: list[str]) -> None:
    """Delete working-copy data rows within the context scope already locked by the caller."""
    # The module also offers pure table preparation before the Django model registry exists.
    # pylint: disable-next=import-outside-toplevel
    from srv.table_queries.models import TableQueryValueRow

    TableQueryValueRow.objects.using(alias).filter(query_id__in=identifiers).delete()


def cleanup_table_queries(alias: str, *, owner: str | None = None) -> int:
    """Acquire locks on at most one hundred expired context rows per batch, skip contexts being renewed.

    Atomically delete attached data.
    """
    # The cleanup callback reaches Django models after the installation alias has been initialized.
    # pylint: disable-next=import-outside-toplevel
    from srv.table_queries.models import TableQueryContextRow

    expired = TableQueryContextRow.objects.using(alias).filter(expires_at__lte=now())
    if owner is not None:
        expired = expired.filter(user_id=owner)
    identifiers = list(
        expired.select_for_update(skip_locked=True)
        .order_by("expires_at", "business_id")
        .values_list("business_id", flat=True)[:100]
    )
    if identifiers:
        delete_table_query_values(alias, identifiers)
        expired.filter(business_id__in=identifiers).delete()
    return len(identifiers)


class TableQuerySweeper:
    """After the application starts, continuously reclaim expired temporary contexts; close stops scheduling first.

    Then waits for the current batch, avoiding background tasks using a closed database connection pool.
    """

    def __init__(self, config: Settings):
        """Each node competes for row locks on expired contexts and reclaims the batch it obtains."""
        self.alias = orm_alias(config)
        self._stop = asyncio.Event()
        self._scheduler: asyncio.Task[None] | None = None

    def is_running(self) -> bool:
        """Report whether the scheduler still has a live task."""
        return self._scheduler is not None and not self._scheduler.done()

    def start(self) -> None:
        """Start or reuse the current node's periodic reclaimer.

        Expiration is still verified immediately by each request and does not rely on timer precision.
        """
        if not self.is_running():
            self._stop.clear()
            self._scheduler = asyncio.create_task(self._schedule())

    async def _schedule(self) -> None:
        while not self._stop.is_set():
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=60)
            except TimeoutError:
                await self._tick()

    async def _tick(self) -> None:
        """Reclaim only one hundred expired temporary contexts each time; when the database is temporarily unavailable.

        Log only the exception type and retry on the next round.
        """
        try:
            await run_orm_transaction(
                self.alias, lambda: cleanup_table_queries(self.alias), read_committed=True
            )
        except DatabaseError as error:
            log(
                "_undef", "table_query.cleanup_failed", level=ERROR, error_type=type(error).__name__
            )

    async def close(self) -> None:
        """After stopping scheduling, wait for already-started batches to finish.

        Ensuring the database connection pool can be safely released by the existing application shutdown flow.
        """
        self._stop.set()
        if self._scheduler is not None:
            await self._scheduler

"""Return arrays mapped by declared JSON pointers.

Missing fields and empty values are independent, and tree structure must be checked after all pages
are joined.
"""

import time
from dataclasses import dataclass
from typing import Any

from jsonschema import Draft202012Validator

from srv.core.contracts import canonical_bytes, validate_schema
from srv.core.problem import Problem

MISSING = object()


def invalid() -> Problem:
    """Mapping errors expose only stable categories.

    Raw row keys, response fragments, or upstream error messages never return to the editor through
    the exception body.
    """
    return Problem(422, "DATASET_RESPONSE_INVALID", "Dataset response is invalid or incomplete")


@dataclass
class MappingBudget:
    """Track canonical bytes and remaining rows across pages after projection.

    Also check CPU mapping time to prevent response-alias amplification or synchronous computation
    timeout.
    """

    remaining: int = 2 * 1024 * 1024 - 2
    rows: int = 10000
    deadline: float = float("inf")

    def charge(self, size: int) -> None:
        """Deduct actual canonical bytes before each row or field write.

        The limit triggers before constructing a full oversized result; the caller must abandon this
        read.
        """
        self.remaining -= size
        if self.remaining < 0 or self.rows < 0:
            raise Problem(422, "DATASET_RESPONSE_LIMIT", "Dataset response exceeds the budget")
        if time.monotonic() >= self.deadline:
            raise TimeoutError


def _array_index(key: str) -> bool:
    return (
        key.isascii()
        and key.isdecimal()
        and len(key) <= 9
        and (key == "0" or not key.startswith("0"))
    )


def pointer(document: Any, path: str) -> Any:
    """Decode JSON pointers segment by segment.

    Choose a dictionary key or canonical array index by the actual container; an explicit null is
    still a successfully fetched value.
    """
    value = document
    for token in path.split("/")[1:]:
        key = token.replace("~1", "/").replace("~0", "~")
        if isinstance(value, dict) and key in value:
            value = value[key]
        elif isinstance(value, list) and _array_index(key) and int(key) < len(value):
            value = value[int(key)]
        else:
            return MISSING
    return value


def map_response(
    dataset: dict[str, Any], document: object, *, budget: MappingBudget | None = None
) -> list[dict[str, Any]]:
    """Map the current page and validate required fields, nulls, field types, and the row contract.

    Unselected response fields are ignored and the raw document is not retained.
    """
    budget = budget or MappingBudget()
    mapping = dataset["source"]["mapping"]
    items = pointer(document, mapping["rows"])
    if not isinstance(items, list):
        raise invalid()
    # Row count and mapped bytes accumulate across pages; a very short response may project the
    # same large object into several fields, so the network limit cannot replace the result limit.
    budget.rows -= len(items)
    budget.charge(0)
    rows = []
    for item in items:
        row = {"key": pointer(item, mapping["key"]), "values": {}}
        if dataset["shape"] == "TREE":
            row.update((key, pointer(item, mapping[key])) for key in ("order", "parentKey"))
        if validate_schema("TreeDataRowV2" if dataset["shape"] == "TREE" else "DataRowV1", row):
            raise invalid()
        budget.charge(len(canonical_bytes(row)) + 1)
        for name, path in mapping["values"].items():
            value = pointer(item, path)
            field = dataset["fields"][name]
            if value is MISSING:
                if field["required"]:
                    raise invalid()
            elif (value is None and not field["nullable"]) or (
                value is not None
                and not Draft202012Validator.TYPE_CHECKER.is_type(value, field["type"])
            ):
                raise invalid()
            else:
                budget.charge(len(canonical_bytes(value)) + len(canonical_bytes(name)) + 2)
                row["values"][name] = value
        rows.append(row)
    return rows


def complete_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """After aggregation, verify global row-key uniqueness and parent relations.

    Tree data may have children on an earlier page and parents on a later page.
    """
    # Join all pages before building the global key index; this allows tree parents on a later page
    # while rejecting cross-page duplicates, orphans, or cycles.
    by_key = {row["key"]: row for row in rows}
    if len(by_key) != len(rows):
        raise invalid()
    depths: dict[str, int] = {}
    for row in rows:
        key = row["key"]
        chain: dict[str, None] = {}
        while key is not None and key not in depths:
            if key in chain or key not in by_key or len(chain) >= 100:
                raise invalid()
            chain[key] = None
            key = by_key[key].get("parentKey")
        depth = depths.get(key, 0)
        for key in reversed(chain):
            depth += 1
            if depth > 100:
                raise invalid()
            depths[key] = depth
    return rows

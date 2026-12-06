"""Convert the editor working copy into immutable options with step scopes.

Database reads filter and compute the match total from them.
"""

from collections.abc import Callable
from hashlib import sha256
from typing import Any

from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem

FIELDS = {
    "parameters",
    "bindings",
    "checkpoints",
    "pages",
    "afterPages",
    "network",
    "requests",
    "responses",
    "sources",
}


def _read_source(
    rows: list[dict[str, Any]], invalid: Problem
) -> tuple[dict[str, Any], dict[str, Any]]:
    if len(rows) != 1 or not isinstance(rows[0], dict) or rows[0].get("id") != "editor":
        raise invalid
    source = rows[0].get("value")
    if not isinstance(source, dict):
        raise invalid
    parameters = {}
    if set(source) == {"parameters"}:
        if not isinstance(source["parameters"], dict):
            raise invalid
        parameters = source["parameters"]
        source = {"fields": {}, "variables": {}, "steps": []}
    if set(source) != {"fields", "variables", "steps"}:
        raise invalid
    if not isinstance(source["steps"], list):
        raise invalid
    return parameters, source


def _step_choices(
    steps: list[dict[str, Any]], add: Callable[[str, int, Any], None], invalid: Problem
) -> None:
    for index, step in enumerate(steps):
        if not isinstance(step, dict) or not isinstance(step.get("observers", []), list):
            raise invalid
        add("checkpoints", index, step.get("id"))
        for observer in step.get("observers", []):
            if not isinstance(observer, dict):
                raise invalid
            if observer.get("kind") == "newPage":
                add("page", index, observer.get("pageKey"))
            elif "kind" not in observer and isinstance(observer.get("id"), str) and observer["id"]:
                add("network", index, observer["id"])
                add("requests", index, "request:" + observer["id"])
                add("responses", index, "response:" + observer["id"])


def project(
    rows: list[dict[str, Any]], raw_size: int, capacity: int
) -> tuple[list[dict[str, Any]], int]:
    """Register candidates from original declarations and steps in edit order.

    A repeated page stores only its first declaration position, and network sources inside a step
    deduplicate independently.
    """
    invalid = Problem(400, "INVALID_REQUEST", "Invalid editor choice source")
    parameters, source = _read_source(rows, invalid)
    prepared: list[dict[str, Any]] = []
    seen: set[tuple[str, int, str]] = set()
    size = 0

    def add(category: str, index: int, label: Any) -> None:
        nonlocal size
        if not isinstance(label, str) or not label:
            return
        key = (category, -1 if category in {"page", "checkpoints"} else index, label)
        if key in seen:
            return
        seen.add(key)
        encoded = canonical_bytes([category, index, label])
        term = label.lower()
        size += len(encoded) + len(term.encode()) + 64
        if size > capacity or len(prepared) >= 500000 or len(term.encode()) > 16777215:
            raise Problem(413, "BODY_TOO_LARGE", "Temporary editor choices exceed capacity")
        prepared.append(
            {
                "row_id": sha256(canonical_bytes(list(key))).hexdigest(),
                "position": len(prepared),
                "value": [category, index, label],
                "search_text": term,
            }
        )

    for parameter in parameters:
        add("parameters", -1, parameter)
    for source_key, prefix in (("fields", "data"), ("variables", "vars")):
        declarations = source[source_key]
        if not isinstance(declarations, dict):
            raise invalid
        for name in declarations:
            add("bindings", -1, "{{" + prefix + "." + name + "}}")
    _step_choices(source["steps"], add, invalid)
    # A step may temporarily lack an ID or repeat a name; revision bounds must come from the
    # original array length, never inferred from candidate names.
    prepared.append(
        {
            "row_id": "editor",
            "position": len(prepared),
            "value": len(source["steps"]),
            "search_text": "",
        }
    )
    return prepared, max(raw_size, size)


def scope_filters(field: str | None, index: int | None) -> tuple[tuple[str, ...], str]:
    """Share editor source classification and step scopes; query backends map them to fixed storage columns."""
    if (
        field is None
        or field not in FIELDS
        or ((field in {"bindings", "checkpoints", "parameters"}) != (index is None))
    ):
        raise Problem(400, "INVALID_FILTER", "Invalid editor choice scope")
    if field == "pages":
        return ("page",), "lt"
    if field == "afterPages":
        return ("page",), "lte"
    if field == "sources":
        return ("requests", "responses"), "exact"
    return (field,), "exact"

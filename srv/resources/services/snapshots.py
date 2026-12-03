"""Execution snapshot initial-variable validation ensures Run variables match CASE declared types and required keys.

Failure returns 422, and this module comment describes its dedicated invariants and failure semantics.
A JsonObject contract check runs first, then a schema built from declarations validates value types.
"""

from collections.abc import Iterator
from typing import Any

from jsonschema import Draft202012Validator

from srv.core.contracts import validate_schema
from srv.core.problem import Problem


def case_step_lists(document: dict[str, Any]) -> Iterator[tuple[str, list[dict[str, Any]]]]:
    """Enumerate prepare, main steps, and each cleanup branch along the case step paths used by the compiler.

    Dependency freezing and protected events share the same positions.
    """
    lifecycle = document.get("lifecycle", {})
    if "prepare" in lifecycle:
        yield "lifecycle/prepare", lifecycle["prepare"]
    yield "steps", document["steps"]
    for index, branch in enumerate(lifecycle.get("cleanup", [])):
        yield f"lifecycle/cleanup/{index}/steps", branch["steps"]


def validate_initial_variables(declarations: dict[str, str], values: dict[str, Any]) -> None:
    """Validate that values match declarations.

    A mismatch maps to INITIAL_VARIABLE_INVALID, and the validate_initial_variables path must obey
    Workspace scope.
    """
    schema = {
        "type": "object",
        "properties": {key: {"type": kind} for key, kind in declarations.items()},
        "required": list(declarations),
    }
    if validate_schema("JsonObject", values) or not Draft202012Validator(schema).is_valid(values):
        raise Problem(
            422, "INITIAL_VARIABLE_INVALID", "Initial variables do not match CASE declarations"
        )


def dataset_matrix_rows(document: dict[str, Any]) -> list[dict[str, Any]]:
    """Read frozen matrix rows from a verified asset, compatible with the body level of older rows.

    An empty reference set may be published independently but cannot produce an empty execution
    selection. Frozen array order is preserved and row projection is deferred, so the matrix
    cardinality check need not first copy every row.
    """
    if document.get("source", {}).get("kind") == "HTTP":
        raise Problem(422, "DATASET_HTTP_MATRIX", "HTTP datasets cannot drive a run matrix")
    rows: list[dict[str, Any]] = (
        document["rows"] if document["schemaVersion"] == "1.0" else document["source"]["rows"]
    )
    if not rows:
        raise Problem(422, "DATASET_EMPTY_MATRIX", "A matrix dataset requires at least one row")
    return rows


def selected_dataset_rows(document: dict[str, Any], keys: list[str]) -> list[dict[str, Any]]:
    """Require the selection list to contain one to one thousand unique, existing frozen row keys.

    Return order follows the static matrix, not the caller's input order.
    """
    key_set = set(keys)
    rows = [row for row in dataset_matrix_rows(document) if row["key"] in key_set]
    if not 1 <= len(keys) <= 1000 or len(key_set) != len(keys) or len(rows) != len(keys):
        raise Problem(422, "INVALID_DATA_ROW_SELECTION", "Row keys must identify frozen rows")
    return rows


def execution_data_row(row: dict[str, Any]) -> dict[str, Any]:
    """Execution snapshots store key and values uniformly across both dataset versions.

    Tree parents and ordering belong only to the full asset document and must not enter row identity.
    """
    return {"key": row["key"], "values": row["values"]}

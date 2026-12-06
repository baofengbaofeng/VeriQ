"""Import candidates are independently validated on the server for fields, the full row set, and tree parent chains.

The browser's file decoding result cannot substitute for business preflight.
"""

from typing import Any

from jsonschema import Draft202012Validator

from srv.core.contracts import canonical_bytes, validate_schema
from srv.resources.services.resource import DATASET_DOCUMENT_LIMIT


class _Diagnostics:
    """Retain at most one hundred import errors in source order."""

    def __init__(self) -> None:
        self.issues: list[dict[str, Any]] = []

    @property
    def full(self) -> bool:
        """Stop validating later rows once the response reaches its limit."""
        return len(self.issues) == 100

    def fail(self, row: int, field: str, code: str) -> None:
        """Record the first errors with their original row and column."""
        if not self.full:
            self.issues.append({"row": row, "field": field, "code": code})


def _static_rows(source: Any) -> bool:
    return (
        isinstance(source, dict)
        and source.get("kind") == "STATIC"
        and isinstance(source.get("rows"), list)
    )


def _check_header(dataset: dict[str, Any], errors: _Diagnostics) -> None:
    try:
        if len(canonical_bytes({"kind": "DATASET", "document": dataset})) > DATASET_DOCUMENT_LIMIT:
            errors.fail(1, "JSON", "DATASET_SIZE_LIMIT")
    except (TypeError, ValueError, RecursionError):
        errors.fail(1, "JSON", "INVALID_JSON")
    if (
        dataset.get("schemaVersion") != "2.0"
        or not isinstance(dataset.get("shape"), str)
        or dataset.get("shape") not in {"TABLE", "TREE"}
        or not isinstance(dataset.get("fields"), dict)
        or not _static_rows(dataset.get("source"))
    ):
        errors.fail(1, "row", "SCHEMA_VIOLATION")
    if errors.issues:
        return
    header = {**dataset, "source": {**dataset["source"], "rows": []}}
    if validate_schema("ResourceDocumentV1", {"kind": "DATASET", "document": header}):
        errors.fail(1, "row", "SCHEMA_VIOLATION")
        return


def _check_columns(
    fields: dict[str, Any], columns: list[dict[str, str]], errors: _Diagnostics
) -> None:
    for name, definition in fields.items():
        if validate_schema("Key", name) or validate_schema("DataFieldV2", definition):
            errors.fail(1, name, "SCHEMA_VIOLATION")
        if errors.full:
            break
    headers_seen, fields_seen = set(), set()
    for column in columns:
        if column["header"] in headers_seen or column["field"] in fields_seen:
            errors.fail(1, column["field"], "DUPLICATE_COLUMN")
        headers_seen.add(column["header"])
        fields_seen.add(column["field"])
        if column["field"] not in fields or fields[column["field"]].get("type") != column["type"]:
            errors.fail(1, column["field"], "DATASET_UNKNOWN_FIELD")


def _check_values(
    number: int,
    values: dict[str, Any],
    fields: dict[str, Any],
    required: list[str],
    diagnostics: _Diagnostics,
) -> None:
    for name, value in values.items():
        field = fields.get(name)
        if field is None:
            diagnostics.fail(number, name, "DATASET_UNKNOWN_FIELD")
        elif value is None:
            if not field["nullable"]:
                diagnostics.fail(number, name, "DATASET_FIELD_NULL_FORBIDDEN")
        elif not Draft202012Validator.TYPE_CHECKER.is_type(value, field["type"]):
            diagnostics.fail(number, name, "DATASET_FIELD_TYPE_MISMATCH")
        if diagnostics.full:
            break
    missing = next((name for name in required if name not in values), None)
    if missing is not None:
        diagnostics.fail(number, missing, "DATASET_REQUIRED_FIELD_MISSING")


def _check_rows(
    rows: list[dict[str, Any]], fields: dict[str, Any], tree: bool, diagnostics: _Diagnostics
) -> dict[str, int]:
    required = [name for name, field in fields.items() if field["required"]]
    indexes: dict[str, int] = {}
    for index, row in enumerate(rows):
        errors = validate_schema("TreeDataRowV2" if tree else "DataRowV1", row)
        if errors:
            for error in errors[: 100 - len(diagnostics.issues)]:
                field = (
                    error["path"].rsplit("/", maxsplit=1)[-1].replace("~1", "/").replace("~0", "~")
                )
                diagnostics.fail(index + 1, field or "row", error["code"])
        else:
            if row["key"] in indexes:
                diagnostics.fail(index + 1, "key", "DATASET_DUPLICATE_ROW_KEY")
            else:
                indexes[row["key"]] = index
            _check_values(index + 1, row["values"], fields, required, diagnostics)
        if diagnostics.full:
            break
    return indexes


def _check_tree(
    rows: list[dict[str, Any]], indexes: dict[str, int], diagnostics: _Diagnostics
) -> None:
    depths: dict[int, int] = {}
    for start in indexes.values():
        if start in depths:
            continue
        chain: dict[int, None] = {}
        current = start
        while current not in depths:
            if current in chain:
                diagnostics.fail(current + 1, "parentKey", "DATASET_TREE_CYCLE")
                break
            parent = rows[current]["parentKey"]
            if parent is None:
                depths[current] = 1
                break
            chain[current] = None
            if parent not in indexes:
                diagnostics.fail(current + 1, "parentKey", "DATASET_ORPHAN_NODE")
                break
            current = indexes[parent]
        depth = depths.get(current, 0)
        for index in reversed(chain):
            if depth:
                depth += 1
                if depth > 100:
                    diagnostics.fail(index + 1, "parentKey", "DATASET_TREE_DEPTH_LIMIT")
                    depth = 0
            depths[index] = depth
        if diagnostics.full:
            break


def preflight_dataset(dataset: dict[str, Any], columns: list[dict[str, str]]) -> dict[str, Any]:
    """Return at most one hundred locating diagnostics.

    Any error rejects the entire candidate batch, and no permanent draft is written and no published
    version is created.
    """
    errors = _Diagnostics()
    _check_header(dataset, errors)
    if not errors.issues:
        fields, rows = dataset["fields"], dataset["source"]["rows"]
        _check_columns(fields, columns, errors)
        if not errors.issues:
            tree = dataset["shape"] == "TREE"
            indexes = _check_rows(rows, fields, tree, errors)
            if tree and not errors.issues:
                _check_tree(rows, indexes, errors)
    return {"issues": errors.issues}

"""Import candidates are independently validated on the server for fields, the full row set, and tree parent chains.

The browser's file decoding result cannot substitute for business preflight.
"""

from typing import Any

from jsonschema import Draft202012Validator

from srv.core.contracts import canonical_bytes, validate_schema
from srv.resources.services.resource import DATASET_DOCUMENT_LIMIT


def preflight_dataset(dataset: dict[str, Any], columns: list[dict[str, str]]) -> dict[str, Any]:
    """Return at most one hundred locating diagnostics.

    Any error rejects the entire candidate batch, and no permanent draft is written and no published
    version is created.
    """
    issues: list[dict[str, Any]] = []

    def fail(row: int, field: str, code: str) -> None:
        if len(issues) < 100:
            issues.append({"row": row, "field": field, "code": code})

    try:
        if len(canonical_bytes({"kind": "DATASET", "document": dataset})) > DATASET_DOCUMENT_LIMIT:
            fail(1, "JSON", "DATASET_SIZE_LIMIT")
    except (TypeError, ValueError, RecursionError):
        fail(1, "JSON", "INVALID_JSON")
    if (
        dataset.get("schemaVersion") != "2.0"
        or not isinstance(dataset.get("shape"), str)
        or dataset.get("shape") not in {"TABLE", "TREE"}
        or not isinstance(dataset.get("fields"), dict)
        or not isinstance(dataset.get("source"), dict)
        or dataset["source"].get("kind") != "STATIC"
        or not isinstance(dataset["source"].get("rows"), list)
    ):
        fail(1, "row", "SCHEMA_VIOLATION")
    if issues:
        return {"issues": issues}
    header = {**dataset, "source": {**dataset["source"], "rows": []}}
    if validate_schema("ResourceDocumentV1", {"kind": "DATASET", "document": header}):
        fail(1, "row", "SCHEMA_VIOLATION")
        return {"issues": issues}
    fields, rows = dataset["fields"], dataset["source"]["rows"]
    for name, definition in fields.items():
        if validate_schema("Key", name) or validate_schema("DataFieldV2", definition):
            fail(1, name, "SCHEMA_VIOLATION")
        if len(issues) == 100:
            break
    headers_seen, fields_seen = set(), set()
    for column in columns:
        if column["header"] in headers_seen or column["field"] in fields_seen:
            fail(1, column["field"], "DUPLICATE_COLUMN")
        headers_seen.add(column["header"])
        fields_seen.add(column["field"])
        if column["field"] not in fields or fields[column["field"]].get("type") != column["type"]:
            fail(1, column["field"], "DATASET_UNKNOWN_FIELD")
    if issues:
        return {"issues": issues}
    required = [name for name, field in fields.items() if field["required"]]
    indexes: dict[str, int] = {}
    tree = dataset["shape"] == "TREE"
    for index, row in enumerate(rows):
        errors = validate_schema("TreeDataRowV2" if tree else "DataRowV1", row)
        if errors:
            for error in errors[: 100 - len(issues)]:
                field = error["path"].split("/")[-1].replace("~1", "/").replace("~0", "~")
                fail(index + 1, field or "row", error["code"])
        else:
            if row["key"] in indexes:
                fail(index + 1, "key", "DATASET_DUPLICATE_ROW_KEY")
            else:
                indexes[row["key"]] = index
            for name, value in row["values"].items():
                field = fields.get(name)
                if field is None:
                    fail(index + 1, name, "DATASET_UNKNOWN_FIELD")
                elif value is None:
                    if not field["nullable"]:
                        fail(index + 1, name, "DATASET_FIELD_NULL_FORBIDDEN")
                elif not Draft202012Validator.TYPE_CHECKER.is_type(value, field["type"]):
                    fail(index + 1, name, "DATASET_FIELD_TYPE_MISMATCH")
                if len(issues) == 100:
                    break
            missing = next((name for name in required if name not in row["values"]), None)
            if missing is not None:
                fail(index + 1, missing, "DATASET_REQUIRED_FIELD_MISSING")
        if len(issues) == 100:
            break
    if tree and not issues:
        depths: dict[int, int] = {}
        for start in indexes.values():
            if start in depths:
                continue
            chain: dict[int, None] = {}
            current = start
            while current not in depths:
                if current in chain:
                    fail(current + 1, "parentKey", "DATASET_TREE_CYCLE")
                    break
                parent = rows[current]["parentKey"]
                if parent is None:
                    depths[current] = 1
                    break
                chain[current] = None
                if parent not in indexes:
                    fail(current + 1, "parentKey", "DATASET_ORPHAN_NODE")
                    break
                current = indexes[parent]
            depth = depths.get(current, 0)
            for index in reversed(chain):
                if depth:
                    depth += 1
                    if depth > 100:
                        fail(index + 1, "parentKey", "DATASET_TREE_DEPTH_LIMIT")
                        depth = 0
                depths[index] = depth
            if len(issues) == 100:
                break
    return {"issues": issues}

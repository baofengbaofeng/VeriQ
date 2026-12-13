"""Load the platform-v1 contract and compute canonical hashes for resource snapshots.

At runtime this module does not depend on Node or the checkout tree; wheels embed _schemas, and editable installs
fall back to packages/contracts. It validates portable JSON and rejects NaN/Infinity and numbers beyond the JS
safe integer range so cross-language contracts stay byte-identical to the rfc8785 canonical form.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Callable, Iterator
from functools import cache
from importlib.resources import files
from pathlib import Path
from typing import Any, TypedDict, cast

import rfc8785
from jsonschema import Draft202012Validator, FormatChecker, ValidationError
from jsonschema.validators import extend

MAX_SAFE_INTEGER = 9_007_199_254_740_991


class ValidationIssue(TypedDict):
    """A single contract validation issue: contains a JSON Pointer path, a stable error code.

    An English message for callers.
    """

    path: str
    code: str
    message: str


@cache
def _schema() -> dict[str, Any]:
    """Load the full platform-v1.schema.json: prefer the resource inside the installed package.

    Falling back to the source-tree contracts path for development-time validation when missing.
    """
    resource = files("srv").joinpath("_schemas/platform-v1.schema.json")
    if resource.is_file():
        return json.loads(resource.read_text(encoding="utf-8"))  # type: ignore[no-any-return]
    # Canonical resources inside the installed package take precedence; only fall back to the checkout's contracts
    # directory when the resource is missing, so editable installs read the same specification.
    path = (
        Path(__file__).resolve().parents[2] / "packages/contracts/schemas/platform-v1.schema.json"
    )
    return json.loads(path.read_text(encoding="utf-8"))  # type: ignore[no-any-return]


@cache
def _validator(schema_name: str) -> Draft202012Validator:
    """Build a Draft 2020-12 validator with FormatChecker by $defs name.

    Cached by name to avoid recompiling the schema.
    """
    definitions = _schema()["$defs"]
    if schema_name not in definitions:
        raise ValueError(f"Unknown contract schema: {schema_name}")
    return _FastValidator(
        {"$ref": f"#/$defs/{schema_name}", "$defs": definitions}, format_checker=FormatChecker()
    )


def _pointer(parts: Any) -> str:
    """Encode an absolute path tuple as an RFC6901 JSON Pointer for issue ordering and display; the input validation.

    Error return, and caller contract for this symbol follow this file's implementation.
    """
    return "".join("/" + str(part).replace("~", "~0").replace("/", "~1") for part in parts)


def _string_key(key: object) -> bool:
    """Require a native JSON key, excluding Python string subclasses."""
    # Reject string subclasses at the canonical JSON boundary.
    return type(key) is str  # pylint: disable=unidiomatic-typecheck


def _portable_json(value: Any, ancestors: set[int]) -> bool:
    """Determine whether a value is cross-language portable JSON: finite numbers, safe integers, no cyclic references.

    All keys are strings; the input validation, error return, and caller contract for this symbol follow this file's
    implementation.
    """
    if value is None or type(value) in (str, bool):
        return True
    # Native JSON encoding excludes user-defined Python scalar subclasses.
    if type(value) is int:  # pylint: disable=unidiomatic-typecheck
        return abs(value) <= MAX_SAFE_INTEGER
    # Only native floating point values follow this numeric conversion.
    if type(value) is float:  # pylint: disable=unidiomatic-typecheck
        return math.isfinite(value) and (not value.is_integer() or abs(value) <= MAX_SAFE_INTEGER)
    if type(value) not in (dict, list) or id(value) in ancestors:
        return False
    ancestors.add(id(value))
    try:
        if isinstance(value, dict):
            return all(
                _string_key(key) and _portable_json(item, ancestors) for key, item in value.items()
            )
        return all(_portable_json(item, ancestors) for item in value)
    finally:
        ancestors.remove(id(value))


_JSON_VALUE_BRANCHES = [
    {"type": "null"},
    {"type": "boolean"},
    {"type": "string"},
    {"type": "integer", "minimum": -9007199254740991, "maximum": 9007199254740991},
    {"type": "number", "not": {"type": "integer"}},
    {"type": "array", "items": {"$ref": "#/$defs/JsonValue"}, "minItems": 0},
    {"type": "object", "additionalProperties": {"$ref": "#/$defs/JsonValue"}},
]


def _portable_any_of(
    validator: Any, alternatives: list[dict[str, Any]], instance: Any, schema: dict[str, Any]
) -> Iterator[ValidationError]:
    """Use linear traversal only for fully equivalent JsonValue branches; other constraints.

    Invalid values still keep the original validation and error paths.
    """
    if (
        set(schema) <= {"anyOf", "description", "title", "$comment"}
        and alternatives == _JSON_VALUE_BRANCHES
        and _portable_json(instance, set())
    ):
        return
    matching = _matching_alternatives(validator, alternatives, instance)
    if matching is not None and any(
        next(validator.descend(instance, branch), None) is None for branch in matching
    ):
        return
    yield from Draft202012Validator.VALIDATORS["anyOf"](validator, alternatives, instance, schema)


def _schema_resolver(validator: Any) -> Any:
    """Use jsonschema’s active resolver to preserve relative and dynamically scoped references."""
    # Use the same reference scope as the validator for nested schema checks.
    return validator._resolver  # pylint: disable=protected-access


def _matching_alternatives(
    validator: Any, alternatives: list[Any], instance: Any
) -> list[Any] | None:
    """Exclude only branches whose string const/enum already fail to match.

    Failure paths still generate all diagnostics through the original validator.
    """
    if not isinstance(instance, dict):
        return None
    matching = []
    for branch in alternatives:
        resolved, resolver = branch, _schema_resolver(validator)
        for _ in range(8):
            if not isinstance(resolved, dict) or "$ref" not in resolved:
                break
            target = resolver.lookup(resolved["$ref"])
            resolved, resolver = target.contents, target.resolver
        properties = resolved.get("properties", {}) if isinstance(resolved, dict) else {}
        excluded = False
        for key, rule in properties.items():
            value = instance.get(key)
            if not isinstance(value, str) or not isinstance(rule, dict):
                continue
            if isinstance(rule.get("const"), str) and value != rule["const"]:
                excluded = True
            choices = rule.get("enum")
            if (
                isinstance(choices, list)
                and all(isinstance(item, str) for item in choices)
                and value not in choices
            ):
                excluded = True
        if not excluded:
            matching.append(branch)
    return matching if len(matching) != len(alternatives) else None


def _discriminated_one_of(
    validator: Any, alternatives: list[Any], instance: Any, schema: dict[str, Any]
) -> Iterator[ValidationError]:
    """Locate valid documents by explicit type while still requiring exactly one passing branch.

    Invalid documents keep standard oneOf errors.
    """
    matching = _matching_alternatives(validator, alternatives, instance)
    if (
        matching is not None
        and sum(next(validator.descend(instance, branch), None) is None for branch in matching) == 1
    ):
        return
    yield from Draft202012Validator.VALIDATORS["oneOf"](validator, alternatives, instance, schema)


_TABLE_ROW_SCHEMA = {
    "type": "object",
    "properties": {
        "id": {"type": "string", "minLength": 1, "maxLength": 160},
        "value": {"$ref": "#/components/schemas/JsonValue"},
    },
    "required": ["id", "value"],
    "additionalProperties": False,
}


def _table_row_items(
    validator: Any, items: Any, instance: Any, schema: dict[str, Any]
) -> Iterator[ValidationError]:
    """Parse the same reference only once for batch private rows.

    When the contract adds constraints or any value is invalid, still use full validation and the original error paths.
    """
    if items == {"$ref": "#/components/schemas/TableQueryRow"} and isinstance(instance, list):
        row = _schema_resolver(validator).lookup(items["$ref"])
        shape = {
            k: v for k, v in row.contents.items() if k not in {"description", "title", "$comment"}
        }
        literal = row.resolver.lookup("#/components/schemas/JsonValue")
        while set(literal.contents) == {"$ref"}:
            literal = literal.resolver.lookup(literal.contents["$ref"])
        if (
            shape == _TABLE_ROW_SCHEMA
            and set(literal.contents) <= {"anyOf", "description", "title", "$comment"}
            and literal.contents.get("anyOf") == _JSON_VALUE_BRANCHES
            and all(
                isinstance(value, dict)
                and set(value) == {"id", "value"}
                and isinstance(value["id"], str)
                and 1 <= len(value["id"]) <= 160
                and _portable_json(value["value"], set())
                for value in instance
            )
        ):
            return
    yield from Draft202012Validator.VALIDATORS["items"](validator, items, instance, schema)


def _portable_properties(
    validator: Any, additional: Any, instance: Any, schema: dict[str, Any]
) -> Iterator[ValidationError]:
    """Traverse a portable value object's values once to avoid re-resolving the same JSON reference for every scalar.

    Other field constraints run as usual.
    """
    if (
        additional in ({"$ref": "#/$defs/JsonValue"}, {"$ref": "#/components/schemas/JsonValue"})
        and isinstance(instance, dict)
        and _portable_json(instance, set())
    ):
        literal = _schema_resolver(validator).lookup(additional["$ref"])
        for _ in range(4):
            if not isinstance(literal.contents, dict):
                break
            if set(literal.contents) == {"$ref"}:
                literal = literal.resolver.lookup(literal.contents["$ref"])
                continue
            if (
                set(literal.contents) <= {"anyOf", "description", "title", "$comment"}
                and literal.contents.get("anyOf") == _JSON_VALUE_BRANCHES
            ):
                return
            break
    yield from Draft202012Validator.VALIDATORS["additionalProperties"](
        validator, additional, instance, schema
    )


type _ValidatorExtension = Callable[
    [type[Draft202012Validator], dict[str, Callable[..., Iterator[ValidationError]]]],
    type[Draft202012Validator],
]

_FastValidator = cast(_ValidatorExtension, extend)(
    Draft202012Validator,
    {
        "anyOf": _portable_any_of,
        "oneOf": _discriminated_one_of,
        "items": _table_row_items,
        "additionalProperties": _portable_properties,
    },
)


def validate_schema(schema_name: str, value: Any) -> list[ValidationIssue]:
    """Run the portability check first and then the schema; return issues sorted by path.

    With an empty list meaning validation passed.
    """
    validator = _validator(schema_name)
    if not _portable_json(value, set()):
        return [
            {"path": "", "code": "INVALID_JSON", "message": "Expected finite, portable JSON values"}
        ]
    return [
        {
            "path": _pointer(error.absolute_path),
            "code": "SCHEMA_VIOLATION",
            "message": error.message,
        }
        for error in sorted(
            validator.iter_errors(value), key=lambda error: _pointer(error.absolute_path)
        )
    ]


def validate_case_schema(value: Any) -> list[ValidationIssue]:
    """Validate the CaseDslV1 document structure, so draft saving.

    The pre-publish contract gate reuse the same rule set.
    """
    return validate_schema("CaseDslV1", value)


def serialize_contract(schema_name: str, value: Any) -> str:
    """After validation passes, serialize the contract object as compact JSON text with allow_nan=False.

    Rejecting non-finite numbers.
    """
    issues = validate_schema(schema_name, value)
    if issues:
        raise ValueError(issues)
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def parse_contract(schema_name: str, text: str) -> Any:
    """Parse JSON text and validate the named contract while rejecting non-standard JSON constants such as Infinity.

    NaN.
    """

    def reject_constant(constant: str) -> None:
        raise ValueError(f"Non-JSON constant: {constant}")

    value = json.loads(text, parse_constant=reject_constant)
    issues = validate_schema(schema_name, value)
    if issues:
        raise ValueError(issues)
    return value


def _canonical_members(value: Any, ancestors: set[int]) -> bool:
    """Visit every child even after a non-native member requires RFC 8785 encoding."""
    native = True
    if isinstance(value, dict):
        for key, item in value.items():
            if not _string_key(key):
                raise ValueError("Expected portable JSON")
            if not key.isascii():
                native = False
            if not _native_canonical(item, ancestors):
                native = False
    else:
        for item in value:
            if not _native_canonical(item, ancestors):
                native = False
    return native


def _native_canonical(value: Any, ancestors: set[int]) -> bool:
    """Check portability and native encoding conditions in a single traversal to avoid revisiting every field of large.

    Snapshots.
    """
    kind = type(value)
    if value is None or kind in (str, bool):
        return True
    if kind is int:
        if abs(value) > MAX_SAFE_INTEGER:
            raise ValueError("Expected portable JSON")
        return True
    if kind is float:
        if not math.isfinite(value) or (value.is_integer() and abs(value) > MAX_SAFE_INTEGER):
            raise ValueError("Expected portable JSON")
        return False
    identity = id(value)
    if kind not in (dict, list) or identity in ancestors:
        raise ValueError("Expected portable JSON")
    ancestors.add(identity)
    try:
        return _canonical_members(value, ancestors)
    finally:
        ancestors.remove(identity)


def canonical_bytes(value: Any) -> bytes:
    """Use rfc8785 to produce canonical bytes as content-addressed hash input; reject non-portable values outright."""
    if _native_canonical(value, set()):
        try:
            return json.dumps(
                value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
            ).encode("utf-8")
        except UnicodeEncodeError:
            # Keep the existing error type of the canonical implementation for isolated surrogate characters.
            pass
    return rfc8785.dumps(value)


def asset_source_hash(snapshot: dict[str, Any]) -> str:
    """Canonically hash the key fields of the execution snapshot.

    Sort authAdapters by versionId before including them in the digest.
    """
    return hashlib.sha256(
        canonical_bytes(
            {
                key: (
                    sorted(snapshot[key], key=lambda item: item["versionId"])
                    if key == "authAdapters"
                    else snapshot[key]
                )
                for key in (
                    "schemaVersion",
                    "workspaceId",
                    "engineVersion",
                    "entryCaseVersionIds",
                    "assets",
                    *(["authAdapters"] if "authAdapters" in snapshot else []),
                )
            }
        )
    ).hexdigest()

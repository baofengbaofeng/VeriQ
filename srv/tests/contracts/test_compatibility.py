"""Shared contract fixtures constrain both Python and Node validation results.

Separately check recursive values, non-portable numbers, and serialization boundaries.
"""

import importlib
import importlib.util
import json
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = json.loads((ROOT / "packages/contracts/fixtures/compatibility.json").read_text())


def contracts():
    """Dynamically load the server contract-validation module and assert when the implementation is missing.

    Shared fixtures must therefore pass through the validation entry point the project actually provides.
    """
    spec = importlib.util.find_spec("srv.core.contracts")
    assert spec is not None, "Missing shared schema validation implementation"
    return importlib.import_module("srv.core.contracts")


@pytest.mark.parametrize("sample", FIXTURES, ids=lambda sample: sample["name"])
def test_shared_fixture(sample):
    """Read each cross-language positive and negative fixture.

    Map whether the validation issue list is empty to the validity declared by the fixture.
    """
    issues = contracts().validate_schema(sample["schema"], sample["value"])
    assert (issues == []) is sample["valid"], issues


def test_case_interface():
    """Submit the shared fixtures' valid document and unknown action through the case-specific validation entry point.

    Requiring an empty issue list and explicit validation issues respectively.
    """
    validator = contracts()
    valid = FIXTURES[0]["value"]
    invalid = next(x["value"] for x in FIXTURES if x["name"] == "unknown-action")
    assert validator.validate_case_schema(valid) == []
    assert validator.validate_case_schema(invalid)


def test_literal_evidence_is_distinct_from_interpolated_dsl():
    """Serialize an observed value containing double braces and read it back verbatim.

    Check that the step input expression rejects content containing a function call.
    """
    validator = contracts()
    observed = {"present": True, "value": {"text": "{{customer.name}}"}}
    assert (
        validator.parse_contract(
            "ActualValueV1", validator.serialize_contract("ActualValueV1", observed)
        )
        == observed
    )
    assert validator.validate_schema(
        "StepV1", {"id": "fill", "action": "fill", "target": "input", "value": "{{evil()}}"}
    )


def test_python_and_node_agree():
    """Invoke an independent Node process to validate the same fixtures item by item.

    The output fixture names, order, and pass status must match Python exactly.
    """
    validator = contracts()
    expected = [
        {"name": row["name"], "valid": not validator.validate_schema(row["schema"], row["value"])}
        for row in FIXTURES
    ]
    result = subprocess.run(
        [
            "node",
            "--import",
            "./packages/contracts/node_modules/tsx/dist/loader.mjs",
            "packages/contracts/tests/validate-fixtures.ts",
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    )
    assert json.loads(result.stdout) == expected


@pytest.mark.parametrize(
    "value",
    [
        float("nan"),
        float("inf"),
        {"n": float("-inf")},
        {"n": 2**53},
        10**1000,
        (1, 2),
        {1: "value"},
    ],
)
def test_nonportable_json_rejected(value):
    """Submit non-finite numbers, integers outside the safe range, tuples.

    Non-string keys to the general JSON contract; each fixture must produce validation issues.
    """
    assert contracts().validate_schema("JsonValue", value)


def test_cycles_are_rejected():
    """Construct a self-containing list and submit it to the general JSON value validator.

    The recursive reference must be returned to the caller as a validation issue.
    """
    value = []
    value.append(value)
    assert contracts().validate_schema("JsonValue", value)


def test_real_serialization():
    """Round-trip the shared case through the formal encode and decode entry points.

    Then verify that non-finite input and an object missing the case structure raise exceptions.
    """
    validator = contracts()
    value = FIXTURES[0]["value"]
    encoded = validator.serialize_contract("CaseDslV1", value)
    assert validator.parse_contract("CaseDslV1", encoded) == value
    with pytest.raises(ValueError):
        validator.parse_contract("CaseDslV1", '{"schemaVersion":"1.0","number":NaN}')
    with pytest.raises(ValueError):
        validator.serialize_contract("CaseDslV1", {"action": "evaluate"})


def test_all_schemas_are_valid():
    """Check that the shared directory provides at least one schema file.

    Validate each one against the JSON Schema 2020-12 meta-schema.
    """
    from jsonschema import Draft202012Validator

    paths = list((ROOT / "packages/contracts/schemas").glob("*.schema.json"))
    assert paths, "Missing shared JSON Schemas"
    for path in paths:
        Draft202012Validator.check_schema(json.loads(path.read_text()))

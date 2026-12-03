"""Multiple requests and different components of the same installation share the specification.

Source and wheel layouts use the same reference resolution.
"""

import shutil
from copy import deepcopy
from time import perf_counter
from collections import Counter
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest.mock import Mock

import pytest
from jsonschema import ValidationError

from srv.core import validation


def test_bulk_table_validation_fits_the_query_creation_budget():
    """Structural validation of five thousand nested rows must complete within a linear budget.

    This avoids repeated resolution of the same row batch's references.
    """
    rows = [
        {
            "id": str(i),
            "value": {
                "row": {
                    "key": f"district_{i}",
                    "parentKey": None,
                    "order": i,
                    "values": {
                        "id": i,
                        "nbsc": "110000000000",
                        "type": 1,
                        "name": "北京",
                        "parent": 100,
                        "lat": 0,
                        "lng": 0,
                        "fl": "",
                        "py": "",
                        "sort": 0,
                    },
                },
                "index": i,
            },
        }
        for i in range(5000)
    ]
    start = perf_counter()
    validation.validate_api("TableQueryCreate", {"kind": "DATASET_ROWS", "rows": rows})
    assert perf_counter() - start < 0.5


@pytest.mark.parametrize(
    "value",
    [None, True, "{{literal}}", 9007199254740991, 1.5, [], {"a": [1, False, {"x": "北京"}]}],
)
def test_bulk_json_values_keep_contract_semantics(value):
    """Literal values in bulk queries match the general JSON contract.

    Expressions are not executed and nested values are not dropped.
    """
    validation.validate_api(
        "TableQueryCreate", {"kind": "MESSAGE_TABLE", "rows": [{"id": "row", "value": value}]}
    )


@pytest.mark.parametrize(
    "row",
    [
        {"id": "", "value": 1},
        {"id": "x" * 161, "value": 1},
        {"id": "row"},
        {"id": "row", "value": 9007199254740992},
        {"id": "row", "value": {"nested": [9007199254740992]}},
    ],
)
def test_bulk_json_validation_preserves_rejections(row):
    """After optimization, invalid identities, missing values, and nested unsafe integers are still rejected."""
    with pytest.raises(ValidationError):
        validation.validate_api("TableQueryCreate", {"kind": "MESSAGE_TABLE", "rows": [row]})


def test_portable_literal_fast_path_does_not_bypass_other_anyof_constraints():
    """The business branch for non-JSON literal values still performs the original contract validation."""
    with pytest.raises(ValidationError):
        validation.validate_api("TableQueryReplace", {"revision": 0, "rows": []})
    validator = validation._FastValidator(
        {"anyOf": validation._JSON_VALUE_BRANCHES, "maxLength": 2}
    )
    assert not validator.is_valid("abc")


@pytest.mark.parametrize("changed", ["row", "literal"])
def test_bulk_row_shortcut_keeps_new_contract_constraints(changed):
    """When the referenced row or JSON contract gains a rule.

    The fast path must fall back to full structural validation.
    """
    row = deepcopy(validation._TABLE_ROW_SCHEMA)
    literal = {"anyOf": validation._JSON_VALUE_BRANCHES}
    if changed == "row":
        row["maxProperties"] = 1
    else:
        literal["maxLength"] = 2
    validator = validation._FastValidator(
        {
            "type": "array",
            "items": {"$ref": "#/components/schemas/TableQueryRow"},
            "components": {"schemas": {"TableQueryRow": row, "JsonValue": literal}},
        }
    )
    assert not validator.is_valid([{"id": "row", "value": "abc"}])


@pytest.fixture(name="isolated_validation")
def _isolated_validation():
    """Call the formal validation entry point in an isolated module so each layout starts from a fresh component cache.

    Preserving the process cache used by other tests.
    """
    spec = spec_from_file_location("srv.core.isolated_validation", validation.__file__)
    assert spec and spec.loader
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("installed", [False, True], ids=["source", "wheel-layout"])
def test_repeated_validation_loads_each_resource_once(
    tmp_path, monkeypatch, installed, isolated_validation
):
    """Load the same contracts from the source tree and installed package respectively.

    Alternately submit valid and invalid requests, and confirm each contract is read only once.
    """
    original = Path(validation.__file__).resolve().parents[2] / "packages/contracts"
    counts = Counter()
    read = Path.read_text
    if installed:
        package = tmp_path / "package"
        (package / "_schemas").mkdir(parents=True)
        shutil.copyfile(original / "openapi/platform.yaml", package / "_openapi.json")
        shutil.copyfile(
            original / "schemas/platform-v1.schema.json",
            package / "_schemas/platform-v1.schema.json",
        )
        monkeypatch.setattr(
            isolated_validation, "__file__", str(tmp_path / "a/b/c/d/validation.py")
        )
        monkeypatch.setattr(isolated_validation, "files", lambda unused: package)

    def count(path, *args, **kwargs):
        """Accumulate actual text-read counts by resource filename and call the original read method.

        Source-tree and installed-package layouts can then check cache hits.
        """
        counts[path.name] += 1
        return read(path, *args, **kwargs)

    construct = Mock(wraps=isolated_validation._FastValidator)
    monkeypatch.setattr(isolated_validation, "_FastValidator", construct)
    monkeypatch.setattr(Path, "read_text", count)
    for _ in range(3):
        isolated_validation.validate_api("ReportStreamRequest", {})
        with pytest.raises(ValidationError):
            isolated_validation.validate_api("SetupRequest", {})
    assert counts == {
        "_openapi.json" if installed else "platform.yaml": 1,
        "platform-v1.schema.json": 1,
    }
    assert construct.call_count == 2

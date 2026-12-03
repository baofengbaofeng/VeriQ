"""Large-data drafts preserve canonical bytes and validation semantics.

The same path also bounds synchronous processing time.
"""

from time import perf_counter

import pytest
import rfc8785

from srv.core.contracts import canonical_bytes, validate_schema


@pytest.mark.parametrize(
    "value",
    [
        {
            "name": "北京😀",
            "escaped": "".join(chr(i) for i in range(32)),
            "values": [None, True, False, -1, 9007199254740991],
        },
        {"😀": 1, "\ue000": 2, "a": 3},
        {"number": -0.0},
        {"numbers": [1.0, 1e-7, 5e-324, -1.5, 0.002, 9007199254740991.0]},
        {"rows": [{"id": i, "name": "中国行政区划"} for i in range(2000)]},
    ],
)
def test_canonical_encoding_retains_exact_rfc8785_bytes(value):
    """Fast encoding must not change the hash input.

    With floating-point or non-ASCII keys it must still match the authoritative implementation byte
    for byte.
    """
    assert canonical_bytes(value) == rfc8785.dumps(value)


def test_static_draft_contract_validation_does_not_block_the_request_loop():
    """One thousand nested rows must pass structural validation within half a second.

    This prevents a real forty-thousand-row draft from blocking the server for tens of seconds.
    """
    document = {
        "schemaVersion": "2.0",
        "shape": "TREE",
        "fields": {
            f"name_{i}": {"type": "string", "required": True, "nullable": False} for i in range(5)
        },
        "source": {
            "kind": "STATIC",
            "rows": [
                {
                    "key": f"row_{i}",
                    "parentKey": None,
                    "order": i,
                    "values": {f"name_{j}": "中国行政区划" for j in range(5)},
                }
                for i in range(1000)
            ],
        },
    }
    started = perf_counter()
    assert validate_schema("DatasetDocument", document) == []
    assert perf_counter() - started < 0.5


@pytest.mark.parametrize("prefix", [1.5, {"中文": "key"}, []])
def test_canonical_fallback_checks_every_nested_value(prefix):
    """When the native fast path no longer applies, safety checks for subsequent values must still not be skipped."""
    with pytest.raises(ValueError, match="Expected portable JSON"):
        canonical_bytes([prefix, {"bad": float("nan")}])
    with pytest.raises(ValueError, match="Expected portable JSON"):
        canonical_bytes([prefix, {"bad": 9007199254740992}])
    cycle = [prefix]
    cycle.append(cycle)
    with pytest.raises(ValueError, match="Expected portable JSON"):
        canonical_bytes(cycle)

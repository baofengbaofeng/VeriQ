"""大数据草稿保留规范字节与校验语义，同时限制同步处理的耗时。"""

from time import perf_counter

import pytest
import rfc8785

from veriq_server.contracts import canonical_bytes, validate_schema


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
    """快速编码不得改变哈希输入，含浮点或非 ASCII 键时也与权威实现逐字节一致。"""
    assert canonical_bytes(value) == rfc8785.dumps(value)


def test_static_draft_contract_validation_does_not_block_the_request_loop():
    """一千条嵌套行须在半秒内通过结构校验，避免真实四万行草稿阻塞服务端数十秒。"""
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
    """原生快路径已经不适用时，也不能跳过后续值的安全检查。"""
    with pytest.raises(ValueError, match="Expected portable JSON"):
        canonical_bytes([prefix, {"bad": float("nan")}])
    with pytest.raises(ValueError, match="Expected portable JSON"):
        canonical_bytes([prefix, {"bad": 9007199254740992}])
    cycle = [prefix]
    cycle.append(cycle)
    with pytest.raises(ValueError, match="Expected portable JSON"):
        canonical_bytes(cycle)

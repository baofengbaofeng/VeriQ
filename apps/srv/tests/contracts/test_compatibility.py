"""共享契约样例同时约束 Python 和 Node 的校验结果，另行检查递归值、不可移植数值及序列化边界。"""

import importlib
import importlib.util
import json
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[4]
FIXTURES = json.loads((ROOT / "packages/contracts/fixtures/compatibility.json").read_text())


def contracts():
    """动态加载服务端契约校验模块，缺少实现时给出断言，使共享样例必须经过项目实际提供的校验入口。"""
    spec = importlib.util.find_spec("veriq_server.contracts")
    assert spec is not None, "Missing shared schema validation implementation"
    return importlib.import_module("veriq_server.contracts")


@pytest.mark.parametrize("sample", FIXTURES, ids=lambda sample: sample["name"])
def test_shared_fixture(sample):
    """逐条读取跨语言共用的正反样例，把校验问题列表是否为空与夹具声明的有效性逐项对应起来。"""
    issues = contracts().validate_schema(sample["schema"], sample["value"])
    assert (issues == []) is sample["valid"], issues


def test_case_interface():
    """通过用例专用校验入口提交共享夹具中的合法文档和未知动作，分别要求空问题列表和明确的校验问题。"""
    validator = contracts()
    valid = FIXTURES[0]["value"]
    invalid = next(x["value"] for x in FIXTURES if x["name"] == "unknown-action")
    assert validator.validate_case_schema(valid) == []
    assert validator.validate_case_schema(invalid)


def test_literal_evidence_is_distinct_from_interpolated_dsl():
    """将含双花括号的观察值序列化后原样读回，同时检查步骤的输入表达式会拒绝包含函数调用的内容。"""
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
    """调用独立 Node 进程逐项校验同一批样例，输出的样例名称、顺序和通过状态应与 Python 完全一致。"""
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
    """向通用 JSON 契约提交非有限数、超出安全范围的整数、元组和非字符串键，每个样例都须产生校验问题。"""
    assert contracts().validate_schema("JsonValue", value)


def test_cycles_are_rejected():
    """构造包含自身的列表向通用 JSON 值校验器提交，递归引用应作为校验问题返回给调用方。"""
    value = []
    value.append(value)
    assert contracts().validate_schema("JsonValue", value)


def test_real_serialization():
    """将共享用例通过正式编码和解码入口往返，随后分别验证非有限数输入与缺少用例结构的对象会引发异常。"""
    validator = contracts()
    value = FIXTURES[0]["value"]
    encoded = validator.serialize_contract("CaseDslV1", value)
    assert validator.parse_contract("CaseDslV1", encoded) == value
    with pytest.raises(ValueError):
        validator.parse_contract("CaseDslV1", '{"schemaVersion":"1.0","number":NaN}')
    with pytest.raises(ValueError):
        validator.serialize_contract("CaseDslV1", {"action": "evaluate"})


def test_all_schemas_are_valid():
    """检查共享目录至少提供一份模式文件，并按 JSON Schema 2020-12 元模式逐一验证其内容。"""
    from jsonschema import Draft202012Validator

    paths = list((ROOT / "packages/contracts/schemas").glob("*.schema.json"))
    assert paths, "Missing shared JSON Schemas"
    for path in paths:
        Draft202012Validator.check_schema(json.loads(path.read_text()))

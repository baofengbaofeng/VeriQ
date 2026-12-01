"""同一安装的多个请求和不同组件共享规范；源码与 wheel 布局使用相同的引用解析。"""

import shutil
from copy import deepcopy
from time import perf_counter
from collections import Counter
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest.mock import Mock

import pytest
from jsonschema import ValidationError

from veriq_server import validation


def test_bulk_table_validation_fits_the_query_creation_budget():
    """五千条嵌套行的结构校验须在线性预算内完成，避免重复解析同一批行的引用。"""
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
    """批量查询中的字面值与通用 JSON 契约一致，不执行表达式，也不丢弃嵌套值。"""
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
    """优化后仍拒绝非法身份、缺失值和嵌套不安全整数。"""
    with pytest.raises(ValidationError):
        validation.validate_api("TableQueryCreate", {"kind": "MESSAGE_TABLE", "rows": [row]})


def test_portable_literal_fast_path_does_not_bypass_other_anyof_constraints():
    """非 JSON 字面值的业务分支仍执行原有契约校验。"""
    with pytest.raises(ValidationError):
        validation.validate_api("TableQueryReplace", {"revision": 0, "rows": []})
    validator = validation._FastValidator(
        {"anyOf": validation._JSON_VALUE_BRANCHES, "maxLength": 2}
    )
    assert not validator.is_valid("abc")


@pytest.mark.parametrize("changed", ["row", "literal"])
def test_bulk_row_shortcut_keeps_new_contract_constraints(changed):
    """被引用的行或 JSON 契约增加规则时，快速路径必须退回完整结构校验。"""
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
    """在独立模块中调用正式校验入口，使每种布局从全新的组件缓存开始，同时保留其它测试使用的进程缓存。"""
    spec = spec_from_file_location("veriq_server.isolated_validation", validation.__file__)
    assert spec and spec.loader
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("installed", [False, True], ids=["source", "wheel-layout"])
def test_repeated_validation_loads_each_resource_once(
    tmp_path, monkeypatch, installed, isolated_validation
):
    """分别从源码树和安装包加载相同的契约，交替提交合法与非法请求，确认每份契约只被读取一次。"""
    original = Path(validation.__file__).resolve().parents[4] / "packages/contracts"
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
        """按资源文件名累计实际文本读取次数并调用原读取方法，供源码树与安装包布局核对缓存命中情况。"""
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

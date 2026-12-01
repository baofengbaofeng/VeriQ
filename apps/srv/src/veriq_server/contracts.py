"""从打包 schema 或源码树加载 platform-v1 契约，校验可移植 JSON，并计算资源快照的规范哈希与序列化输出。

本模块运行时不依赖 Node 与检出树；wheel 内嵌 _schemas，可编辑安装回退到 packages/contracts。拒绝 NaN/Infinity 与超出 JS
安全整数的数值，保证跨语言契约与 rfc8785
规范字节一致。
"""

from __future__ import annotations

import json
import math
from collections.abc import Iterator
from functools import cache
from importlib.resources import files
from pathlib import Path
from typing import Any, TypedDict, cast

from jsonschema import Draft202012Validator, FormatChecker, ValidationError
from jsonschema.validators import extend

MAX_SAFE_INTEGER = 9_007_199_254_740_991


class ValidationIssue(TypedDict):
    """单条契约校验问题：包含 JSON Pointer 路径、稳定错误码以及面向调用方的英文说明消息，ValidationIssue
    的失败路径返回稳定错误。
    ValidationIssue 实现于 apps/srv/src/veriq_server/contracts.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """

    path: str
    code: str
    message: str


@cache
def _schema() -> dict[str, Any]:
    """加载完整 platform-v1.schema.json：优先已安装包内资源，缺失时回退到源码树 contracts 路径以便开发态校验。"""
    resource = files("veriq_server").joinpath("_schemas/platform-v1.schema.json")
    if resource.is_file():
        return json.loads(resource.read_text(encoding="utf-8"))  # type: ignore[no-any-return]
    # 已安装包内的规范资源优先，只有资源缺失时才回退至检出树的契约目录，供可编辑安装读取同一份规范。
    path = (
        Path(__file__).resolve().parents[4] / "packages/contracts/schemas/platform-v1.schema.json"
    )
    return json.loads(path.read_text(encoding="utf-8"))  # type: ignore[no-any-return]


@cache
def _validator(schema_name: str) -> Draft202012Validator:
    """按 $defs 名称构造带 FormatChecker 的 Draft 2020-12 校验器，并按名称缓存以避免重复编译 schema。"""
    definitions = _schema()["$defs"]
    if schema_name not in definitions:
        raise ValueError(f"Unknown contract schema: {schema_name}")
    return cast(
        Draft202012Validator,
        _FastValidator(
            {"$ref": f"#/$defs/{schema_name}", "$defs": definitions}, format_checker=FormatChecker()
        ),
    )


def _pointer(parts: Any) -> str:
    """将绝对路径元组编码为 RFC6901 JSON Pointer，供问题排序与展示；该符号的输入校验、错误返回与调用方契约以本文件实现为
    准。
    """
    return "".join("/" + str(part).replace("~", "~0").replace("/", "~1") for part in parts)


def _portable_json(value: Any, ancestors: set[int]) -> bool:
    """判断值是否为可跨语言移植的 JSON：有限数、安全整数、无环引用且键均为字符串；该符号的输入校验、
    错误返回与调用方契约以本文件实现为准。
    """
    if value is None or type(value) in (str, bool):
        return True
    if type(value) is int:
        return abs(value) <= MAX_SAFE_INTEGER
    if type(value) is float:
        return math.isfinite(value) and (not value.is_integer() or abs(value) <= MAX_SAFE_INTEGER)
    if type(value) not in (dict, list) or id(value) in ancestors:
        return False
    ancestors.add(id(value))
    try:
        if isinstance(value, dict):
            return all(
                type(key) is str and _portable_json(item, ancestors) for key, item in value.items()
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
    """只对完全等价的 JsonValue 分支使用线性遍历；其它约束及非法值仍保留原校验与错误路径。"""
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


def _matching_alternatives(
    validator: Any, alternatives: list[Any], instance: Any
) -> list[Any] | None:
    """仅排除字符串 const/enum 已经不匹配的分支；失败路径仍由原校验器生成全部诊断。"""
    if not isinstance(instance, dict):
        return None
    matching = []
    for branch in alternatives:
        resolved, resolver = branch, validator._resolver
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
    """合法文档按明确类型定位，仍要求仅一个分支通过，非法文档保留标准 oneOf 错误。"""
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
    """批量私有行只解析一次相同引用；契约增加约束或任一值非法时仍使用完整校验与原错误路径。"""
    if items == {"$ref": "#/components/schemas/TableQueryRow"} and isinstance(instance, list):
        row = validator._resolver.lookup(items["$ref"])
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
    """可移植值对象一次遍历其值，避免为每个标量重复解析相同 JSON 引用；其它字段约束照常执行。"""
    if (
        additional in ({"$ref": "#/$defs/JsonValue"}, {"$ref": "#/components/schemas/JsonValue"})
        and isinstance(instance, dict)
        and _portable_json(instance, set())
    ):
        literal = validator._resolver.lookup(additional["$ref"])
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


_FastValidator = extend(
    Draft202012Validator,
    {
        "anyOf": _portable_any_of,
        "oneOf": _discriminated_one_of,
        "items": _table_row_items,
        "additionalProperties": _portable_properties,
    },
)


def validate_schema(schema_name: str, value: Any) -> list[ValidationIssue]:
    """先做可移植性检查再运行 schema，返回按路径排序的问题列表，空列表表示校验通过，validate_schema
    的失败路径返回稳定错误。
    validate_schema 实现于 apps/srv/src/veriq_server/contracts.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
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
    """校验 CaseDslV1 文档结构，供草稿保存与发布前的契约门禁流程复用同一套规则，validate_case_schema
    的失败路径返回稳定错误。
    validate_case_schema 实现于 apps/srv/src/veriq_server/contracts.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """
    return validate_schema("CaseDslV1", value)


def serialize_contract(schema_name: str, value: Any) -> str:
    """校验通过后以紧凑且 allow_nan=False 的 JSON 文本序列化契约对象，拒绝非有限数值，serialize_contract
    的失败路径返回稳定错误。
    serialize_contract 实现于 apps/srv/src/veriq_server/contracts.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """
    issues = validate_schema(schema_name, value)
    if issues:
        raise ValueError(issues)
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def parse_contract(schema_name: str, text: str) -> Any:
    """解析 JSON 文本并校验命名契约，同时拒绝 Infinity 与 NaN 等非标准 JSON 常量，parse_contract
    的失败路径返回稳定错误。
    parse_contract 实现于 apps/srv/src/veriq_server/contracts.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """

    def reject_constant(constant: str) -> None:
        raise ValueError(f"Non-JSON constant: {constant}")

    value = json.loads(text, parse_constant=reject_constant)
    issues = validate_schema(schema_name, value)
    if issues:
        raise ValueError(issues)
    return value


def _native_canonical(value: Any, ancestors: set[int]) -> bool:
    """一次遍历同时检查可移植性和原生编码条件，避免大快照重复访问每个字段。"""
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
        native = True
        if kind is dict:
            for key, item in value.items():
                if type(key) is not str:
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
    finally:
        ancestors.remove(identity)


def canonical_bytes(value: Any) -> bytes:
    """使用 rfc8785 生成规范字节作为内容寻址哈希输入；遇到不可移植值时直接拒绝，canonical_bytes 的失败路径返回稳定错误。
    canonical_bytes 实现于 apps/srv/src/veriq_server/contracts.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """
    import rfc8785

    if _native_canonical(value, set()):
        try:
            return json.dumps(
                value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
            ).encode("utf-8")
        except UnicodeEncodeError:
            # 使用规范实现保留孤立代理字符的既有错误类型。
            pass
    return rfc8785.dumps(value)


def asset_source_hash(snapshot: dict[str, Any]) -> str:
    """对执行快照关键字段做规范哈希；authAdapters 按 versionId 排序后再纳入摘要计算，asset_source_hash
    的失败路径返回稳定错误。
    asset_source_hash 实现于 apps/srv/src/veriq_server/contracts.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """
    import hashlib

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

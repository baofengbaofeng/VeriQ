"""以部署清单派生 MCP 工具契约，加载时逐项检查操作来源、参数选择、作用类型和允许公开的字段。"""

import json
from collections.abc import Iterable
from copy import deepcopy
from dataclasses import dataclass
from importlib.resources import files
from pathlib import Path

from jsonschema import Draft202012Validator
from pydantic import BaseModel, ConfigDict, Field

from ..contracts import _schema
from ..services.mcp_operations import COMMIT_MCP_OPERATION, BusinessOperation, Effect, JsonObject
from ..validation import api_document

_ERROR = {
    "type": "object",
    "properties": {
        "code": {"type": "string"},
        "message": {"type": "string"},
        "retryable": {"type": "boolean"},
    },
    "required": ["code", "message", "retryable"],
    "additionalProperties": False,
}


class ToolManifest(BaseModel):
    """一个清单项只能选择已经登记的业务操作，并通过契约版本和副作用类别确认部署配置与实现兼容。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    name: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,128}$")
    description: str = Field(min_length=1, max_length=2000)
    operationId: str = Field(min_length=1, max_length=128)
    mode: Effect
    contractVersion: int = Field(default=1, ge=1)
    inputs: list[str]
    outputFields: list[str]
    itemFields: list[str] = Field(default_factory=list)


def _envelope(key: str, schema: JsonObject) -> JsonObject:
    """成功数据和错误详情分别使用封闭对象结构，两类响应均保留请求标识供调用方关联诊断记录。"""
    return {
        "type": "object",
        "properties": {"requestId": {"type": "string"}, key: schema},
        "required": ["requestId", key],
        "additionalProperties": False,
    }


def _selection(fields: list[str], permitted: Iterable[str], kind: str) -> None:
    """清单只允许选择领域契约已公开的字段，重复字段与超范围字段都会在目录加载时使校验失败。"""
    if len(set(fields)) != len(fields) or not set(fields) <= set(permitted):
        raise ValueError(f"Invalid MCP {kind} field selection")


def _select_schema(schema: JsonObject, fields: list[str]) -> JsonObject:
    """从原有定义复制保留字段及其默认值，并同步收紧必填列表和额外属性约束，避免修改共享定义。"""
    return {
        **deepcopy(schema),
        "properties": {key: deepcopy(schema["properties"][key]) for key in fields},
        "required": [key for key in schema.get("required", []) if key in fields],
        "additionalProperties": False,
    }


@dataclass(frozen=True)
class Tool:
    """保存经验证的清单和业务绑定，使工具发现所公布的输入输出结构与分派时使用的投影规则一致。"""

    manifest: ToolManifest
    operation: BusinessOperation
    input_schema: JsonObject
    output_schema: JsonObject

    def project(self, data: JsonObject) -> JsonObject:
        """按清单筛选每次响应的顶层字段，集合返回时再逐行应用字段白名单，并保留领域响应中的缺省字段行为。"""
        result = {key: data[key] for key in self.manifest.outputFields if key in data}
        if self.manifest.itemFields and "items" in result:
            result["items"] = [
                {key: row[key] for key in self.manifest.itemFields if key in row}
                for row in result["items"]
            ]
        return result


def _bind(manifest: ToolManifest, operation: BusinessOperation) -> Tool:
    """绑定前检查契约版本与副作用，确认清单未隐藏必填输入，也未扩大单项结果或集合行的公开范围。"""
    if manifest.mode != operation.effect:
        raise ValueError("MCP tool effect must match its registered operation")
    if manifest.contractVersion != operation.contract_version:
        raise ValueError("MCP tool contract version is incompatible")
    source_input = operation.input_schema
    if operation.effect == "approval" and operation.operation_id != COMMIT_MCP_OPERATION:
        policy = operation.approval
        if policy is None:
            raise ValueError("MCP approval operation requires a preview and commit policy")
        if policy.receipt_schema.get("additionalProperties") is not False:
            raise ValueError("MCP approval receipt must declare its fields")
        Draft202012Validator.check_schema(policy.receipt_schema)
        source_input = {
            **source_input,
            "properties": {
                **source_input["properties"],
                "clientRequestId": _schema()["$defs"]["Id"],
            },
            "required": [*source_input.get("required", []), "clientRequestId"],
        }
    source_output = operation.output_schema
    _selection(manifest.inputs, source_input.get("properties", {}), "input")
    if not set(source_input.get("required", [])) <= set(manifest.inputs):
        raise ValueError("MCP tool hides a required input")
    _selection(manifest.outputFields, operation.allowed_output_fields, "output")
    _selection(manifest.outputFields, source_output.get("properties", {}), "output")
    if operation.effect == "approval" and not set(source_output.get("required", [])) <= set(
        manifest.outputFields
    ):
        raise ValueError("MCP approval tool hides a required output")
    _selection(manifest.itemFields, operation.allowed_item_fields, "output item")
    output = _select_schema(source_output, manifest.outputFields)
    requires_items = "items" in manifest.outputFields and bool(operation.allowed_item_fields)
    if requires_items != bool(manifest.itemFields):
        raise ValueError("MCP collection output requires an explicit item selection")
    if manifest.itemFields:
        items = output["properties"]["items"]
        _selection(manifest.itemFields, items["items"].get("properties", {}), "output item")
        items["items"] = _select_schema(items["items"], manifest.itemFields)
    input_schema = _select_schema(source_input, manifest.inputs)
    output_schema = {
        "type": "object",
        "oneOf": [_envelope("data", output), _envelope("error", _ERROR)],
    }
    Draft202012Validator.check_schema(input_schema)
    Draft202012Validator.check_schema(output_schema)
    return Tool(manifest, operation, input_schema, output_schema)


def load_catalog(
    manifests: Iterable[JsonObject], operations: Iterable[BusinessOperation]
) -> dict[str, Tool]:
    """将清单与受支持的 OpenAPI 操作核对，任何未登记操作、不可公开绑定或重名都会拒绝整个目录。"""
    index: dict[str, BusinessOperation] = {}
    for operation in operations:
        if operation.operation_id in index:
            raise ValueError("MCP catalog has a duplicate business operation")
        index[operation.operation_id] = operation
    rest_ids = {
        operation["operationId"]
        for path in api_document()["paths"].values()
        for operation in path.values()
        if isinstance(operation, dict) and "operationId" in operation
    }
    tools: dict[str, Tool] = {}
    for entry in manifests:
        manifest = ToolManifest.model_validate(entry)
        binding = index.get(manifest.operationId)
        if binding is None or (
            manifest.operationId not in rest_ids and manifest.operationId != COMMIT_MCP_OPERATION
        ):
            raise ValueError("MCP tool must target a registered OpenAPI operation")
        if not binding.mcp_eligible:
            raise ValueError("Business operation is not eligible for MCP")
        if manifest.name in tools:
            raise ValueError(f"Duplicate MCP tool: {manifest.name}")
        tools[manifest.name] = _bind(manifest, binding)
    return tools


def manifest_entries(directory: Path | None = None) -> Iterable[JsonObject]:
    """按文件名顺序读取内置清单或部署目录中的 JSON，逐个限制文件大小并要求顶层为工具条目数组。"""
    root = directory if directory is not None else files("veriq_server").joinpath("mcp_api/tools")
    for entry in sorted(root.iterdir(), key=lambda path: path.name):
        if entry.name.endswith(".json") and entry.is_file():
            with entry.open("rb") as stream:
                payload = stream.read(131073)
            if len(payload) > 131072:
                raise ValueError("MCP manifest exceeds its size limit")
            content = json.loads(payload)
            if not isinstance(content, list):
                raise ValueError("MCP manifest must be an array of tools")
            yield from content

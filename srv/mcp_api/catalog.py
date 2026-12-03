"""Derive MCP tool contracts from the deployment manifest.

At load time each item's operation source, parameter selection, side-effect kind, and public fields
are checked.
"""

import json
from collections.abc import Iterable
from copy import deepcopy
from dataclasses import dataclass
from importlib.resources import files
from pathlib import Path

from jsonschema import Draft202012Validator
from pydantic import BaseModel, ConfigDict, Field

from srv.core.contracts import _schema
from srv.mcp_api.operations import (
    COMMIT_MCP_OPERATION,
    OrmApprovalOperation,
    RegisteredOperation,
    Effect,
    JsonObject,
)
from srv.core.validation import api_document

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
    """A manifest item may select only a registered business operation.

    The contract version and side-effect category confirm deployment configuration and implementation
    compatibility.
    """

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
    """Success data and error details use closed object shapes.

    Both responses keep the request ID so callers can correlate diagnostic records.
    """
    return {
        "type": "object",
        "properties": {"requestId": {"type": "string"}, key: schema},
        "required": ["requestId", key],
        "additionalProperties": False,
    }


def _selection(fields: list[str], permitted: Iterable[str], kind: str) -> None:
    """The manifest may select only fields exposed by the domain contract.

    Duplicate and out-of-range fields fail validation when the catalog loads.
    """
    if len(set(fields)) != len(fields) or not set(fields) <= set(permitted):
        raise ValueError(f"Invalid MCP {kind} field selection")


def _select_schema(schema: JsonObject, fields: list[str]) -> JsonObject:
    """Copy retained fields and their defaults from the original definition.

    Required lists and additional-property constraints are tightened in sync, avoiding changes to the
    shared definition.
    """
    return {
        **deepcopy(schema),
        "properties": {key: deepcopy(schema["properties"][key]) for key in fields},
        "required": [key for key in schema.get("required", []) if key in fields],
        "additionalProperties": False,
    }


@dataclass(frozen=True)
class Tool:
    """Store the validated manifest and business bindings.

    Tool discovery publishes input/output shapes consistent with the projection rules used at
    dispatch.
    """

    manifest: ToolManifest
    operation: RegisteredOperation
    input_schema: JsonObject
    output_schema: JsonObject

    def project(self, data: JsonObject) -> JsonObject:
        """Filter each response's top-level fields by the manifest.

        For collections, the field allowlist applies per row, preserving the domain response's
        default-field behavior.
        """
        result = {key: data[key] for key in self.manifest.outputFields if key in data}
        if self.manifest.itemFields and "items" in result:
            result["items"] = [
                {key: row[key] for key in self.manifest.itemFields if key in row}
                for row in result["items"]
            ]
        return result


def _bind(manifest: ToolManifest, operation: RegisteredOperation) -> Tool:
    """Before binding, check the contract version and side effects.

    The manifest must not hide required input or widen the public scope of a single result or
    collection row.
    """
    if manifest.mode != operation.effect:
        raise ValueError("MCP tool effect must match its registered operation")
    if manifest.contractVersion != operation.contract_version:
        raise ValueError("MCP tool contract version is incompatible")
    source_input = operation.input_schema
    if isinstance(operation, OrmApprovalOperation):
        policy = operation.approval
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
    manifests: Iterable[JsonObject], operations: Iterable[RegisteredOperation]
) -> dict[str, Tool]:
    """Check the manifest against supported OpenAPI operations.

    Any unregistered operation, non-public binding, or duplicate name rejects the entire catalog.
    """
    index: dict[str, RegisteredOperation] = {}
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
    """Read JSON from the built-in manifest or deployment directory in filename order.

    Each file's size is limited, and its top level must be an array of tool entries.
    """
    root = directory if directory is not None else files("srv").joinpath("mcp_api/tools")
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

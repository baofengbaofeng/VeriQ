"""
管理 Workspace 内的模型提供方、脱敏上下文预览与调用预算，记录生成和人工审核的状态。

生成前持久化费用预留，模型返回后重新检查当前权限。接受 CASE 候选只写资源草稿，发布仍走正常资源流程。
"""

from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
from typing import Any, Awaitable, Callable, Protocol

from jsonschema import Draft202012Validator

from srv.core.contracts import canonical_bytes, _schema, validate_schema
from srv.credentials.crypto import EncryptedValue
from srv.credentials.service import configured_keyring
from srv.ai.providers import DraftContext, ModelReply
from srv.core.clock import stamp
from srv.core.problem import Problem
from srv.config.settings import Settings
from srv.ai.provider_url import public_provider_config
from srv.resources.services.resource import asset_references
from srv.ai.services.budget import micros, priced
from srv.ai.services.output_policy import sanitize

AGENT_PURPOSE = "CONVERSATION"
PURPOSE = "veriq-ai-provider-v1"
ADVICE_SCHEMA = {
    "type": "object",
    "properties": {
        "suggestions": {
            "type": "array",
            "maxItems": 30,
            "items": {"type": "string", "maxLength": 2000},
        },
        "basis": {"type": "string", "maxLength": 4000},
    },
    "required": ["suggestions", "basis"],
    "additionalProperties": False,
}


def decode_provider_key(
    settings: Settings,
    workspace_id: str,
    provider_id: str,
    key_version: str,
    value: EncryptedValue,
) -> str:
    """在原工作区、供应商和密钥版本组成的模型加密域内读取已授权供应商的访问密钥，脱密失败时保留可恢复的配置提示。"""
    try:
        result = configured_keyring(settings, purpose=PURPOSE).decrypt(
            workspace_id,
            provider_id,
            key_version,
            value,
        )
        if not isinstance(result, str):
            raise ValueError
        return result
    except Exception:
        raise Problem(
            409, "AI_KEY_UNAVAILABLE", "Provider key is unavailable; configure it again"
        ) from None


def check_generation_output(
    raw_output: Any, key: str, purpose: str, selected_version_ids: list[str]
) -> tuple[Any, list[dict[str, str]]]:
    """验证脱敏后的供应商输出满足可移植性、结构限制及已审阅的版本引用，避免保存不可用的草案。"""
    diagnostics = []
    output = None
    # 模型输出的格式、结构或引用校验失败时记为生成诊断，使已核实的用量随失败结果一并保存。
    # 数据库和授权检查仍在这段内容校验之外。
    try:
        canonical_bytes(raw_output)
        output = sanitize(raw_output, {key})
        canonical_bytes(output)
        if purpose == "CASE_DRAFT":
            if (
                validate_schema("ResourceDocumentV1", output)
                or not isinstance(output, dict)
                or output.get("kind") != "CASE"
            ):
                diagnostics = [
                    {
                        "code": "AI_SCHEMA_INVALID",
                        "message": "Output must be a canonical CASE resource document",
                    }
                ]
            elif any(v not in selected_version_ids for v, _ in asset_references(output)):
                diagnostics = [
                    {
                        "code": "AI_REFERENCE_UNSELECTED",
                        "message": "Output references a version outside reviewed context",
                    }
                ]
        elif not Draft202012Validator(ADVICE_SCHEMA).is_valid(output):
            diagnostics = [
                {
                    "code": "AI_SCHEMA_INVALID",
                    "message": "Advice must contain bounded suggestions and basis",
                }
            ]
    except RecursionError:
        diagnostics = [
            {
                "code": "AI_OUTPUT_NESTING_LIMIT",
                "message": "Model output exceeds supported JSON nesting",
            }
        ]
    except ValueError:
        diagnostics = [
            {
                "code": "AI_OUTPUT_NOT_PORTABLE",
                "message": "Model output must contain portable Unicode JSON",
            }
        ]
    return output, diagnostics


def settled_model_usage(
    reply: ModelReply | None, data: dict[str, Any], config: dict[str, Any]
) -> int | None:
    """仅按原来预留范围内的输入和输出用量结算，用量缺失、超限或格式非法时继续保留整笔预算。"""
    output_bound = data.get("outputTokenBound", config["maxOutputTokens"])
    if (
        reply
        and type(reply.input_tokens) is int
        and type(reply.output_tokens) is int
        and 0 <= reply.input_tokens <= data["inputTokenBound"]
        and 0 <= reply.output_tokens <= output_bound
    ):
        data.update(inputTokens=reply.input_tokens, outputTokens=reply.output_tokens)
        return priced(reply.input_tokens, reply.output_tokens, config)
    return None


def generation_record_data(
    req: dict[str, Any], preview: dict[str, Any], revision: int, config: dict[str, Any]
) -> dict[str, Any]:
    """保存生成结算、人工审阅和来源复核所需的脱敏上下文与当时价格，便于重放同一次模型调用。"""
    data = {
        "context": preview["context"],
        "provenance": preview["provenance"],
        "providerRevision": revision,
        "pricing": {**config, "currency": "USD", "basis": "CONFIGURED_ESTIMATE"},
        "inputTokenBound": preview["inputTokenBound"],
        "selectedVersionIds": [v["versionId"] for v in preview["provenance"] if "versionId" in v],
    }
    if req.get("resourceId"):
        data.update(
            resourceId=req["resourceId"],
            revision=preview["_revision"],
            original=preview["_original"],
        )
    if req.get("runId"):
        data["runId"] = req["runId"]
    return data


def output_schema(purpose: str) -> dict[str, Any]:
    """按生成目的返回期望输出 JSON schema，供模型响应结构校验，output_schema 遵守本文件边界，失败返回稳定 Problem。"""
    if purpose != "CASE_DRAFT":
        return ADVICE_SCHEMA
    definitions = _schema()["$defs"]
    needed: dict[str, Any] = {}

    def visit(value: Any) -> None:
        if isinstance(value, dict):
            if "$ref" in value:
                name = value["$ref"].split("/")[-1]
                if name not in needed:
                    needed[name] = definitions[name]
                    visit(needed[name])
            for v in value.values():
                visit(v)
        elif isinstance(value, list):
            for v in value:
                visit(v)

    result = {
        "type": "object",
        "properties": {"kind": {"const": "CASE"}, "document": {"$ref": "#/$defs/CaseDslV1"}},
        "required": ["kind", "document"],
        "additionalProperties": False,
    }
    visit(result)
    return {**result, "$defs": needed}


class GenerationMetadata(Protocol):
    """生成历史只需要公开标识、当前状态、原供应商引用和已持久化的模型输入输出，不读取密钥。"""

    provider_id: str
    request_id: str
    created_at: datetime
    status: str
    purpose: str
    reserved_micros: int
    data: dict[str, Any]


def generation_representation(
    identifier: str, generation: GenerationMetadata, cost_micros: int | None, *, reveal: bool
) -> dict[str, Any]:
    """使用当前工作区授权投影生成结果，并保留输出已不可恢复时仍允许查看历史计费和受限的失败原因。"""
    result = {
        "id": identifier,
        "providerId": generation.provider_id,
        "requestId": generation.request_id,
        "createdAt": stamp(generation.created_at),
        "status": generation.status,
        "purpose": generation.purpose,
        "reservedUsd": generation.reserved_micros / 1000000,
        "costState": "UNKNOWN" if cost_micros is None else "ESTIMATED",
    }
    if cost_micros is not None:
        result["costUsd"] = cost_micros / 1000000
    data = generation.data
    if data.get("metadataExpiredAt"):
        return {**result, "errorCode": "AI_GENERATION_EXPIRED"}
    fields = {"inputTokens", "outputTokens"}
    if isinstance(pricing := data.get("pricing"), dict):
        result["pricing"] = public_provider_config(pricing)
    if reveal:
        fields |= {
            "output",
            "context",
            "provenance",
            "diagnostics",
            "resourceId",
            "resourceState",
            "revision",
            "original",
        }
        if "errorCode" in data:
            result["errorCode"] = data["errorCode"]
    else:
        result["errorCode"] = "AI_OUTPUT_WITHHELD"
    result.update({key: value for key, value in data.items() if key in fields})
    return result


@dataclass(frozen=True)
class GenerationVersion:
    """将已发布版本、所属资源的当前类型及冻结文档交给生成者，维持引用校验使用的业务身份。"""

    resource_id: str
    kind: str
    status: str
    document_json: dict[str, Any]
    sha256: str


async def build_generation_context(
    req: dict[str, Any],
    configuration: dict[str, Any],
    *,
    candidate: Callable[[str], Awaitable[tuple[dict[str, Any], int]]],
    published: Callable[[str], Awaitable[GenerationVersion]],
    report_input: Callable[[str], Awaitable[tuple[dict[str, Any], list[dict[str, Any]]]]],
    load_key: Callable[[], Awaitable[str]],
) -> tuple[dict[str, Any], DraftContext]:
    """用经过授权、脱敏及预算校验的同一份模型输入支持实际调用，允许核对模型收到的准确候选。"""
    context = {
        "purpose": req["purpose"],
        "requirement": req["prompt"],
        "openapi": req.get("openapi", {}),
        "data": req.get("data", {}),
        "resources": [],
    }
    provenance: list[dict[str, Any]] = []
    original = None
    revision = None
    selected = set(req.get("versionIds", []))
    if req.get("resourceId"):
        original, revision = await candidate(req["resourceId"])
        context["candidate"] = original
        provenance.append({"resourceId": req["resourceId"], "revision": revision})
        selected.update(v for v, _ in asset_references(original))
    if len(selected) > 20:
        raise Problem(413, "AI_CONTEXT_LIMIT", "Selected dependency context exceeds 20 versions")
    for vid in sorted(selected):
        version = await published(vid)
        if version.status == "ARCHIVED" or version.kind not in {
            "ELEMENT_CATALOG",
            "DATASET",
            "FLOW",
            "ASSERTION_TEMPLATE",
            "FIXTURE",
        }:
            raise Problem(422, "AI_SOURCE_KIND", "Selected version kind is not permitted")
        # FIXTURE 的 document 只保留 inputSchema，kind 与外层 versionId 仍进入上下文，执行身份和传输配置留在服务端。
        if version.kind == "FIXTURE":
            value = {
                "kind": "FIXTURE",
                "document": {
                    "inputSchema": version.document_json["document"].get("inputSchema", {})
                },
            }
        else:
            value = version.document_json
        context["resources"].append({"versionId": vid, "content": value})
        provenance.append(
            {
                "versionId": vid,
                "resourceId": version.resource_id,
                "kind": version.kind,
                "sha256": version.sha256,
            }
        )
    if req["purpose"] == "FAILURE_ANALYSIS":
        if not req.get("runId"):
            raise Problem(422, "AI_RUN_REQUIRED", "Choose a Run for sanitized failure analysis")
        context["report"], context["events"] = await report_input(req["runId"])
        provenance.append(
            {
                "runId": req["runId"],
                "projection": "sanitized",
                "attemptLimit": 10,
                "eventsPerAttempt": 30,
            }
        )
    key = await load_key()
    context = sanitize(context, {key})
    if len(canonical_bytes(context)) > 65536:
        raise Problem(
            413, "AI_CONTEXT_LIMIT", "Selected context exceeds 64 KiB; select fewer inputs"
        )
    dc = DraftContext(context, output_schema(req["purpose"]), configuration["maxOutputTokens"])
    bound = dc.input_bound()
    reserve = priced(bound, dc.max_output_tokens, configuration)
    if bound > 262144 or reserve > micros(configuration["maxRequestUsd"]):
        raise Problem(
            422, "AI_REQUEST_LIMIT", "Context and output reservation exceed request limits"
        )
    result = {
        "context": context,
        "contextHash": sha256(canonical_bytes(context)).hexdigest(),
        "inputTokenBound": bound,
        "reservedUsd": reserve / 1000000,
        "provenance": provenance,
    }
    # 原始候选的脱敏副本和绑定的草稿修订号供生成记录及审核使用，预览响应会滤掉这两个内部字段。
    if original is not None:
        result["_original"] = sanitize(original, {key})
        result["_revision"] = revision
    return result, dc

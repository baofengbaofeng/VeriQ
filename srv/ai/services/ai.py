"""Manage Workspace model providers, redacted context previews, and call budgets.

Records generation and manual review states. Cost reservations are persisted before generation, and
current permissions are rechecked after the model returns. Accepting a CASE candidate only writes a
resource draft; publishing still follows the normal resource flow.
"""

from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
from typing import Any, Awaitable, Callable, Protocol, TypeGuard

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
    """Read the authorized provider's access key in the model encryption domain.

    The domain is composed of the original workspace, provider, and key version. On decryption
    failure, keep a recoverable configuration hint.
    """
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
    """Validate redacted provider output against portability, structure limits, and version references.

    This avoids saving unusable drafts that were never reviewed.
    """
    diagnostics = []
    output = None
    # Format, structure, or reference validation failures in model output become generation
    # diagnostics, so verified usage is saved with the failed result.
    # Database and authorization checks remain outside this content validation.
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


def _bounded_tokens(value: int | None, bound: int) -> TypeGuard[int]:
    # Usage from provider replies must be a native JSON integer before releasing a cost hold.
    return type(value) is int and 0 <= value <= bound  # pylint: disable=unidiomatic-typecheck


def settled_model_usage(
    reply: ModelReply | None, data: dict[str, Any], config: dict[str, Any]
) -> int | None:
    """Settle only input and output usage within the original reservation.

    When usage is missing, exceeds limits, or is malformed, the entire budget is still held.
    """
    output_bound = data.get("outputTokenBound", config["maxOutputTokens"])
    if (
        reply
        and _bounded_tokens(reply.input_tokens, data["inputTokenBound"])
        and _bounded_tokens(reply.output_tokens, output_bound)
    ):
        data.update(inputTokens=reply.input_tokens, outputTokens=reply.output_tokens)
        return priced(reply.input_tokens, reply.output_tokens, config)
    return None


def generation_record_data(
    req: dict[str, Any], preview: dict[str, Any], revision: int, config: dict[str, Any]
) -> dict[str, Any]:
    """Save the redacted context and prices at the time for generation settlement and review.

    Manual review and provenance verification can then replay the same model call.
    """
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
    """Return the expected output JSON schema for the generation purpose.

    Model responses are validated against it. output_schema follows this file's boundary and returns a
    stable Problem on failure.
    """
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


# This structural protocol describes the persisted attributes used by both ORM and projection callers.
# pylint: disable-next=too-few-public-methods
class GenerationMetadata(Protocol):
    """Generation history needs only public IDs, current state, provider references, and persisted IO.

    It never reads keys.
    """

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
    """Project generation results under current workspace authorization.

    When output can no longer be recovered, historical billing and limited failure reasons remain
    viewable.
    """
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
    """Hand the published version, its resource's current kind, and the frozen document to generation.

    The business identity used by reference validation is preserved.
    """

    resource_id: str
    kind: str
    status: str
    document_json: dict[str, Any]
    sha256: str


@dataclass(frozen=True)
class GenerationSources:
    """Load only source records and the provider key in the caller's authorized workspace."""

    candidate: Callable[[str], Awaitable[tuple[dict[str, Any], int]]]
    published: Callable[[str], Awaitable[GenerationVersion]]
    report_input: Callable[[str], Awaitable[tuple[dict[str, Any], list[dict[str, Any]]]]]
    load_key: Callable[[], Awaitable[str]]


async def _append_versions(
    selected: set[str],
    sources: GenerationSources,
    context: dict[str, Any],
    provenance: list[dict[str, Any]],
) -> None:
    if len(selected) > 20:
        raise Problem(413, "AI_CONTEXT_LIMIT", "Selected dependency context exceeds 20 versions")
    for vid in sorted(selected):
        version = await sources.published(vid)
        if version.status == "ARCHIVED" or version.kind not in {
            "ELEMENT_CATALOG",
            "DATASET",
            "FLOW",
            "ASSERTION",
            "FIXTURE",
        }:
            raise Problem(422, "AI_SOURCE_KIND", "Selected version kind is not permitted")
        # A FIXTURE document keeps only inputSchema; kind and the outer versionId still enter the
        # context, while execution identity and transport configuration stay server-side.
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


async def build_generation_context(
    req: dict[str, Any],
    configuration: dict[str, Any],
    sources: GenerationSources,
) -> tuple[dict[str, Any], DraftContext]:
    """Support the actual call with the same model input that passed authorization, redaction, and budget.

    The exact candidates the model received can then be verified.
    """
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
        original, revision = await sources.candidate(req["resourceId"])
        context["candidate"] = original
        provenance.append({"resourceId": req["resourceId"], "revision": revision})
        selected.update(v for v, _ in asset_references(original))
    await _append_versions(selected, sources, context, provenance)
    if req["purpose"] == "FAILURE_ANALYSIS":
        if not req.get("runId"):
            raise Problem(422, "AI_RUN_REQUIRED", "Choose a Run for sanitized failure analysis")
        context["report"], context["events"] = await sources.report_input(req["runId"])
        provenance.append(
            {
                "runId": req["runId"],
                "projection": "sanitized",
                "attemptLimit": 10,
                "eventsPerAttempt": 30,
            }
        )
    key = await sources.load_key()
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
    # The redacted copy of the original candidate and bound draft revision serve generation records
    # and review; the preview response filters out these two internal fields.
    if original is not None:
        result["_original"] = sanitize(original, {key})
        result["_revision"] = revision
    return result, dc

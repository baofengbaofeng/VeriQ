"""
管理 Workspace 内的模型提供方、脱敏上下文预览与调用预算，记录生成和人工审核的状态。

生成前持久化费用预留，模型返回后重新检查当前权限。接受 CASE 候选只写资源草稿，发布仍走正常资源流程。
"""

from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal, ROUND_CEILING
from hashlib import sha256
from typing import Any, AsyncIterator, Awaitable, Callable, Protocol
from uuid import uuid4
import asyncio

from sqlalchemy import case
from sqlalchemy import select, func
from sqlalchemy.ext.asyncio import AsyncSession
from jsonschema import Draft202012Validator

from ..auth.authorization import Permission, WorkspaceScope
from ..contracts import canonical_bytes, _schema, validate_schema
from ..credentials.crypto import EncryptedValue
from ..credentials.service import configured_keyring
from ..db import AiProvider, AiGeneration, Database, User, UserSession
from ..infrastructure.providers import DraftContext, ProviderGateway, ModelReply
from ..pagination import Page
from ..repositories.resource import ResourceRepository
from ..service import Problem, lock_installation, now, stamp, audit
from ..settings import Settings
from .agent_form_receipts import record_form_receipt
from .ai_endpoints import endpoint_allowed, public_provider_config, require_endpoint
from .workspace import WorkspaceRepository
from .resource import ResourceService, asset_references
from .report import ReportService, redact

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
    """在原模型加密域中读取已授权模型的访问密钥。"""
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
    """验证脱敏后输出的可移植性、结构及已审阅的版本引用。"""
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
    """仅按预留范围内的输入和输出用量结算，缺失或超限数据继续保留预算。"""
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
    """保存生成结算、审阅和来源复核所需的脱敏上下文及价格快照。"""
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


def micros(value: Any) -> int:
    """将价格输入规范为微单位整数，拒绝非有限或非法数值，micros 遵守本文件边界，失败返回稳定 Problem，
    并在事务提交前完成全部不变量检查。
    """
    return int((Decimal(str(value)) * 1000000).to_integral_value(rounding=ROUND_CEILING))


def provider_budget(month: str, limit: int, used: int, held: int) -> dict[str, Any]:
    """公开按配置估算的月用量和已预留金额，将微单位转为 API 的美元数值。"""
    return {
        "month": month,
        "estimatedUsedUsd": used / 1000000,
        "heldUsd": held / 1000000,
        "availableUsd": max(0, limit - used - held) / 1000000,
        "pricingBasis": "CONFIGURED_ESTIMATE",
    }


class GenerationMetadata(Protocol):
    """生成历史的公开标识、状态和持久化模型输出。"""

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
    """按当前授权投影生成结果，保留不可恢复输出的历史计费和受限错误码。"""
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


def priced(input_tokens: int, output_tokens: int, prices: dict[str, Any]) -> int:
    """按输入输出 token 数量与单价计算费用微单位，priced 遵守本文件边界，失败返回稳定 Problem，
    并在事务提交前完成全部不变量检查。
    """
    return int(
        (
            Decimal(input_tokens) * Decimal(str(prices["inputUsdPerMillion"]))
            + Decimal(output_tokens) * Decimal(str(prices["outputUsdPerMillion"]))
        ).to_integral_value(rounding=ROUND_CEILING)
    )


def sanitize(value: Any, protected: set[str] | None = None) -> Any:
    """递归清理提示与上下文中的受保护密钥字段，防止回显泄露，sanitize 遵守本文件边界，失败返回稳定 Problem，
    并在事务提交前完成全部不变量检查。
    """
    value = redact(value, protected or set())
    if isinstance(value, str):
        return "[WITHHELD_REFERENCE]" if "secretRef" in value or "{{secret" in value else value
    if isinstance(value, list):
        return [sanitize(v, protected) for v in value]
    if isinstance(value, dict):
        return {
            k: (
                "[WITHHELD]"
                if k.lower()
                in {
                    "secretref",
                    "secretrefs",
                    "secretversions",
                    "credentialreferences",
                    "apikey",
                    "api_key",
                    "headers",
                    "cookies",
                    "securityschemes",
                    "authorization",
                    "x-api-key",
                }
                else sanitize(v, protected)
            )
            for k, v in value.items()
        }
    return value


@dataclass(frozen=True)
class GenerationVersion:
    """发布版本及其当前资源类型。"""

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
    """构造经过授权、脱敏及预算校验的同一份模型输入。"""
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


class AiService:
    """编排提供方 CRUD、生成、预览、取消与审核，强制 Workspace 与预算边界。AiService 属于 AI
    辅助路径：无有效 Provider 时不得假装成功，

    模型输出不得自动发布为正式资产。
    """

    def __init__(
        self,
        db: Database,
        settings: Settings,
        identity: Callable[[AsyncSession], Awaitable[tuple[User, UserSession]]],
        registry: Any = None,
        refresh_identity: Callable[[], Awaitable[None]] | None = None,
    ):
        """注入依赖，包括会话工厂、设置与可选模型调用端口，AiService.__init__ 遵守本文件边界，失败返回稳定 Problem。"""
        self.db, self.settings, self.identity, self.registry = db, settings, identity, registry
        self.refresh_identity = refresh_identity

    @asynccontextmanager
    async def transaction(
        self,
        scope: WorkspaceScope,
        permission: Permission = Permission.VIEW,
        write: bool = False,
        *,
        snapshot: bool = False,
    ) -> AsyncIterator[tuple[AsyncSession, User]]:
        """在事务中执行 AI 相关写操作并统一映射为 Problem，AiService.transaction 遵守本文件边界。"""
        if self.refresh_identity:
            await self.refresh_identity()
        sessions = self.db.page_sessions if snapshot else self.db.sessions
        async with sessions.begin() as s:
            await lock_installation(s)
            user, _ = await self.identity(s)
            await WorkspaceRepository(s, scope).authorize(user, permission, write=write)
            yield s, user

    async def provider(
        self, s: AsyncSession, scope: WorkspaceScope, pid: str, *, enabled: bool = False
    ) -> AiProvider:
        """按 ID 加载本 Workspace 的 AI 提供方配置行，AiService.provider 遵守本文件边界，失败返回稳定 Problem。"""
        row = await s.get(AiProvider, pid)
        if not row or row.workspace_id != scope.workspace_id or row.deleted:
            raise Problem(404, "AI_PROVIDER_NOT_FOUND", "Provider not found")
        if enabled and not row.enabled:
            raise Problem(409, "AI_PROVIDER_DISABLED", "Provider is disabled")
        if enabled:
            require_endpoint(self.settings, row.config.get("baseURL"))
        return row

    async def budget(self, s: AsyncSession, row: AiProvider) -> dict[str, Any]:
        """计算提供方剩余预算与当前用量快照信息，AiService.budget 遵守本文件边界，失败返回稳定 Problem，
        并在事务提交前完成全部不变量检查。
        """
        month = now().strftime("%Y-%m")
        used, held = (
            await s.execute(
                select(
                    func.coalesce(
                        func.sum(
                            case((AiGeneration.month == month, AiGeneration.cost_micros), else_=0)
                        ),
                        0,
                    ),
                    func.coalesce(
                        func.sum(
                            case(
                                (
                                    AiGeneration.has_cost_micros.is_not(True),
                                    AiGeneration.reserved_micros,
                                ),
                                else_=0,
                            )
                        ),
                        0,
                    ),
                ).where(AiGeneration.provider_id == row.id)
            )
        ).one()
        return provider_budget(month, micros(row.config["monthlyBudgetUsd"]), int(used), int(held))

    async def provider_dto(self, s: AsyncSession, row: AiProvider) -> dict[str, Any]:
        """导出提供方 DTO，并遮蔽任何密钥明文材料，AiService.provider_dto 遵守本文件边界，失败返回稳定 Problem。"""
        return {
            **public_provider_config(row.config),
            "id": row.id,
            "revision": row.revision,
            "enabled": row.enabled,
            "keyConfigured": bool(row.ciphertext),
            "budget": await self.budget(s, row),
        }

    async def providers(
        self,
        s: AsyncSession,
        scope: WorkspaceScope,
        page: Page,
        pid: str | None = None,
        *,
        adapter: str | None = None,
        enabled: bool | None = None,
    ) -> dict[str, Any]:
        """列出当前 Workspace 内全部 AI 提供方配置，AiService.providers 遵守本文件边界，失败返回稳定 Problem。"""
        if pid:
            return await self.provider_dto(s, await self.provider(s, scope, pid))
        query = select(AiProvider).where(
            AiProvider.workspace_id == scope.workspace_id, AiProvider.deleted.is_(False)
        )
        if adapter is not None:
            query = query.where(AiProvider.config["adapter"].as_string() == adapter)
        if enabled is not None:
            query = query.where(AiProvider.enabled.is_(enabled))
        rows, total = await page.rows(
            s,
            query.order_by(AiProvider.id),
            AiProvider.config["name"].as_string(),
            AiProvider.config["model"].as_string(),
            AiProvider.public_base_url,
        )
        return page.result([await self.provider_dto(s, row) for (row,) in rows], total)

    async def write_provider(
        self,
        scope: WorkspaceScope,
        data: dict[str, Any],
        pid: str | None = None,
        *,
        form_origin: str | None = None,
    ) -> dict[str, Any]:
        """配置变更须使用当前获准的端点；撤销授权后管理员仍可停用原配置，或改用获准的地址修复配置。"""
        async with self.transaction(scope, Permission.MANAGE_WORKSPACE, True) as (s, user):
            config = {k: v for k, v in data.items() if k not in {"apiKey", "enabled"}}
            if pid:
                row = await self.provider(s, scope, pid)
                # 旧管理客户端省略该字段，继续保留已经配置的视觉能力，避免普通编辑意外禁用图片会话。
                if "supportsImages" not in config and "supportsImages" in row.config:
                    config["supportsImages"] = row.config["supportsImages"]
                if (
                    not data["enabled"]
                    and not data.get("apiKey")
                    and (config == row.config or config == public_provider_config(row.config))
                ):
                    # 管理端回传已遮蔽的旧地址时只允许原样停用，绝不将占位符作为新目标或借此更新密钥。
                    config = row.config
                else:
                    require_endpoint(self.settings, config.get("baseURL"))
                held = await self.budget(s, row)
                if micros(data["monthlyBudgetUsd"]) < micros(held["heldUsd"]) + micros(
                    held["estimatedUsedUsd"]
                ):
                    raise Problem(
                        409, "AI_BUDGET_HELD", "Budget is below existing spending and reservations"
                    )
                running = await s.scalar(
                    select(func.count())
                    .select_from(AiGeneration)
                    .where(AiGeneration.provider_id == pid, AiGeneration.status == "RUNNING")
                )
                if running and (config != row.config or data.get("apiKey")):
                    raise Problem(
                        409,
                        "AI_PROVIDER_BUSY",
                        "Only enable/disable is allowed during an active call",
                    )
                row.config = config
                row.enabled = data["enabled"]
                row.revision += 1
            else:
                require_endpoint(self.settings, config.get("baseURL"))
                if not data.get("apiKey"):
                    raise Problem(
                        422, "AI_KEY_REQUIRED", "Enter a provider key in the protected form"
                    )
                count = await s.scalar(
                    select(func.count())
                    .select_from(AiProvider)
                    .where(
                        AiProvider.workspace_id == scope.workspace_id, AiProvider.deleted.is_(False)
                    )
                )
                if count and count >= 20:
                    raise Problem(
                        409, "AI_PROVIDER_LIMIT", "At most 20 active provider configurations"
                    )
                row = AiProvider(
                    id=str(uuid4()),
                    workspace_id=scope.workspace_id,
                    revision=1,
                    config=config,
                    enabled=data["enabled"],
                    deleted=False,
                )
                s.add(row)
            if data.get("apiKey"):
                row.key_version = str(uuid4())
                sealed = configured_keyring(self.settings, purpose=PURPOSE).encrypt(
                    scope.workspace_id, row.id, row.key_version, data["apiKey"]
                )
                row.key_id, row.nonce, row.ciphertext = (
                    sealed.key_id,
                    sealed.nonce,
                    sealed.ciphertext,
                )
            await s.flush()
            await record_form_receipt(
                s,
                form_origin,
                user,
                scope.workspace_id,
                action="ai.provider_configured",
                target_id=row.id,
                capability="AI_PROVIDERS",
                revision=row.revision,
            )
            audit(s, "ai.provider_configured", user.id, row.id, workspace_id=scope.workspace_id)
            return await self.provider_dto(s, row)

    async def delete_provider(
        self,
        scope: WorkspaceScope,
        pid: str,
        *,
        form_origin: str | None = None,
    ) -> dict[str, Any]:
        """删除提供方配置，不影响既有生成历史行，AiService.delete_provider 遵守本文件边界，失败返回稳定 Problem。"""
        async with self.transaction(scope, Permission.MANAGE_WORKSPACE, True) as (s, user):
            row = await self.provider(s, scope, pid)
            row.enabled = False
            row.deleted = True
            row.revision += 1
            await record_form_receipt(
                s,
                form_origin,
                user,
                scope.workspace_id,
                action="ai.provider_deleted",
                target_id=row.id,
                capability="AI_PROVIDERS",
                revision=row.revision,
            )
            audit(s, "ai.provider_deleted", user.id, pid, workspace_id=scope.workspace_id)
            return {}

    async def context(
        self,
        s: AsyncSession,
        user: User,
        scope: WorkspaceScope,
        req: dict[str, Any],
        provider: AiProvider,
    ) -> tuple[dict[str, Any], DraftContext]:
        """组装生成上下文预览，内容已经过 sanitize 处理，AiService.context 遵守本文件边界，失败返回稳定 Problem。"""
        repo = ResourceRepository(s, scope)

        async def candidate(identifier: str) -> tuple[dict[str, Any], int]:
            resource = await repo.resource(identifier)
            if resource.kind != "CASE" or resource.status == "ARCHIVED":
                raise Problem(422, "AI_SOURCE_KIND", "Only an active CASE can be a draft target")
            draft = await repo.draft(resource.id)
            return draft.document_json, draft.revision

        async def published(identifier: str) -> GenerationVersion:
            version = await repo.version(identifier)
            resource = await repo.resource(version.resource_id)
            return GenerationVersion(
                resource.id, resource.kind, resource.status, version.document_json, version.sha256
            )

        async def report_input(identifier: str) -> tuple[dict[str, Any], list[dict[str, Any]]]:
            service = ReportService(s, user, self.settings)
            run = await service.get(scope, identifier)
            events = []
            for attempt in (await service.attempts(scope, identifier))[:10]:
                projection = await service.events(scope, attempt.id, 0, limit=30, byte_budget=8192)
                events.append(
                    {
                        "attemptId": attempt.id,
                        "events": projection["items"],
                        "hasMore": projection["hasMore"],
                    }
                )
            return run, events

        async def load_key() -> str:
            return self.key(provider)

        return await build_generation_context(
            req,
            provider.config,
            candidate=candidate,
            published=published,
            report_input=report_input,
            load_key=load_key,
        )

    def key(self, row: AiProvider) -> str:
        """派生提供方缓存或幂等键，结果中不含密钥明文，AiService.key 遵守本文件边界，失败返回稳定 Problem，
        并在事务提交前完成全部不变量检查。
        """
        return decode_provider_key(
            self.settings,
            row.workspace_id,
            row.id,
            row.key_version,
            EncryptedValue(row.key_id, row.nonce, row.ciphertext),
        )

    async def preview(self, scope: WorkspaceScope, req: dict[str, Any]) -> dict[str, Any]:
        """预览生成请求费用与上下文，不落库正式草稿，AiService.preview 遵守本文件边界，失败返回稳定 Problem。"""
        async with self.transaction(scope, Permission.EDIT) as (s, user):
            p = await self.provider(s, scope, req["providerId"], enabled=True)
            result, _ = await self.context(s, user, scope, req, p)
            return {k: v for k, v in result.items() if not k.startswith("_")}

    async def generation(self, s: AsyncSession, scope: WorkspaceScope, gid: str) -> AiGeneration:
        """加载生成记录并校验属于当前 Workspace，AiService.generation 遵守本文件边界，失败返回稳定 Problem。"""
        g = await s.get(AiGeneration, gid)
        if not g or g.workspace_id != scope.workspace_id or g.purpose == AGENT_PURPOSE:
            raise Problem(404, "AI_GENERATION_NOT_FOUND", "Generation not found")
        if g.data.get("metadataExpiredAt"):
            raise Problem(410, "AI_GENERATION_EXPIRED", "Generation metadata retention has expired")
        return g

    async def dto(self, s: AsyncSession, scope: WorkspaceScope, g: AiGeneration) -> dict[str, Any]:
        """导出生成记录 DTO，含状态与费用，不含原始密钥，AiService.dto 遵守本文件边界，失败返回稳定 Problem。"""
        if g.data.get("metadataExpiredAt"):
            return generation_representation(g.id, g, g.cost_micros, reveal=False)
        p = await s.get(AiProvider, g.provider_id)
        reveal = bool(
            p
            and p.workspace_id == scope.workspace_id
            and not p.deleted
            and p.enabled
            and p.revision == g.data.get("providerRevision")
            and endpoint_allowed(self.settings, p.config.get("baseURL"))
        )
        return generation_representation(g.id, g, g.cost_micros, reveal=reveal)

    async def history(
        self,
        s: AsyncSession,
        scope: WorkspaceScope,
        page: Page,
        gid: str | None = None,
        *,
        status: str | None = None,
    ) -> dict[str, Any]:
        """分页列出 Workspace 内的 AI 生成历史记录，AiService.history 遵守本文件边界，失败返回稳定 Problem。"""
        if gid:
            return await self.dto(s, scope, await self.generation(s, scope, gid))
        q = select(AiGeneration).where(
            AiGeneration.workspace_id == scope.workspace_id,
            AiGeneration.purpose != AGENT_PURPOSE,
        )
        if status is not None:
            q = q.where(AiGeneration.status == status)
        rows, total = await page.rows(
            s,
            q.order_by(AiGeneration.id),
            AiGeneration.purpose,
            AiGeneration.status,
            func.date_format(AiGeneration.created_at, "%Y-%m-%dT%H:%i:%s.%fZ"),
        )
        return page.result([await self.dto(s, scope, row) for (row,) in rows], total)

    async def reserve_usage(
        self,
        s: AsyncSession,
        p: AiProvider,
        user: User,
        request_id: str,
        request_hash: str,
        purpose: str,
        reserve: int,
        data: dict[str, Any],
    ) -> AiGeneration:
        """在调用者已取得的安装锁内核对月度余额并创建用量记录，让一次生成与私人对话竞争同一份可用预算。"""
        budget = await self.budget(s, p)
        if micros(p.config["monthlyBudgetUsd"]) == 0 or reserve > micros(budget["availableUsd"]):
            raise Problem(
                429, "AI_BUDGET_EXHAUSTED", "Provider budget cannot cover this bounded request"
            )
        g = AiGeneration(
            id=str(uuid4()),
            workspace_id=p.workspace_id,
            provider_id=p.id,
            actor_id=user.id,
            request_id=request_id,
            request_hash=request_hash,
            created_at=now(),
            month=budget["month"],
            status="RUNNING",
            purpose=purpose,
            reserved_micros=reserve,
            cost_micros=None,
            data=data,
        )
        s.add(g)
        return g

    @staticmethod
    def settle_usage(
        g: AiGeneration, reply: ModelReply | None, d: dict[str, Any], config: dict[str, Any]
    ) -> None:
        """仅接受预留范围内的非负整数用量来结算费用，供应商缺失用量或返回超限数字时继续保留整笔预留。工具调用循环
        跨轮次累加输出，调用方可传入 outputTokenBound 放宽单轮上限。"""
        cost = settled_model_usage(reply, d, config)
        if cost is not None:
            g.cost_micros = cost

    async def create_draft(
        self, scope: WorkspaceScope, req: dict[str, Any], *, connection: bool = False
    ) -> dict[str, Any]:
        """创建生成草稿并调用模型端口；失败记 FAILED 且不发布，AiService.create_draft 遵守本文件边界。"""
        request_hash = sha256(canonical_bytes(req)).hexdigest()
        async with self.transaction(
            scope, Permission.MANAGE_WORKSPACE if connection else Permission.EDIT, True
        ) as (s, user):
            p = await self.provider(s, scope, req["providerId"], enabled=True)
            existing = await s.scalar(
                select(AiGeneration).where(
                    AiGeneration.workspace_id == scope.workspace_id,
                    AiGeneration.request_id == req["requestId"],
                )
            )
            if existing:
                if existing.purpose == AGENT_PURPOSE or existing.request_hash != request_hash:
                    raise Problem(
                        409, "IDEMPOTENCY_CONFLICT", "Request id already represents different input"
                    )
                # 幂等重放前仍按当前 Workspace 重新解析引用与上下文，校验通过后返回已有记录，避免再次调用模型。
                await self.context(s, user, scope, req, p)
                return await self.dto(s, scope, existing)
            preview, context = await self.context(s, user, scope, req, p)
            if req.get("contextHash") and req["contextHash"] != preview["contextHash"]:
                raise Problem(409, "AI_CONTEXT_CHANGED", "Preview context changed; review it again")
            reserve = micros(preview["reservedUsd"])
            data = generation_record_data(req, preview, p.revision, p.config)
            g = await self.reserve_usage(
                s,
                p,
                user,
                req["requestId"],
                request_hash,
                "CONNECTION_TEST" if connection else req["purpose"],
                reserve,
                data,
            )
            key = self.key(p)
            config = dict(p.config)
            gid = g.id
            audit(s, "ai.request_reserved", user.id, gid, workspace_id=scope.workspace_id)
        reply: ModelReply | None = None
        error = None
        refusal = None
        try:
            require_endpoint(self.settings, config.get("baseURL"))
        except Problem as problem:
            refusal = problem
        else:
            try:
                reply = await asyncio.wait_for(
                    ProviderGateway(config, key).generate(context), timeout=35
                )
            except Exception:
                error = "AI_PROVIDER_ERROR"
        # 模型请求在预留事务提交后执行，结果写入前另开事务重新验证会话、Workspace 权限及 Provider 修订。
        async with self.transaction(
            scope, Permission.MANAGE_WORKSPACE if connection else Permission.EDIT, True
        ) as (s, user):
            g = await self.generation(s, scope, gid)
            if refusal is not None:
                # 预留事务结束后、发包之前就已拒绝的调用没有上游用量，因此只释放本次预留并保留失败回执。
                g.cost_micros = 0
            p = await self.provider(s, scope, req["providerId"])
            if not p.enabled:
                raise Problem(409, "AI_PROVIDER_DISABLED", "Provider is disabled")
            if p.revision != g.data["providerRevision"]:
                raise Problem(
                    409, "AI_PROVIDER_CHANGED", "Provider changed while the call was running"
                )
            d = dict(g.data)
            self.settle_usage(g, reply, d, config)
            if g.status == "CANCELLED":
                g.data = d
                return await self.dto(s, scope, g)
            if reply and reply.error_code:
                error = reply.error_code
            if reply and not error:
                repo = ResourceRepository(s, scope)
                try:
                    if d.get("resourceId"):
                        resource = await repo.resource(d["resourceId"])
                        current = await repo.draft(resource.id)
                        if resource.status == "ARCHIVED" or current.revision != d["revision"]:
                            error = "AI_CONTEXT_CHANGED"
                    for version_id in d["selectedVersionIds"]:
                        version = await repo.version(version_id)
                        source = await repo.resource(version.resource_id)
                        if source.status == "ARCHIVED":
                            error = "AI_CONTEXT_CHANGED"
                except Problem:
                    error = "AI_CONTEXT_CHANGED"
            try:
                require_endpoint(self.settings, p.config.get("baseURL"))
            except Problem as problem:
                refusal = problem
            if refusal is not None:
                error = refusal.code
            if reply and not error:
                output, diagnostics = check_generation_output(
                    reply.output, key, req["purpose"], d["selectedVersionIds"]
                )
                if diagnostics:
                    error = "AI_OUTPUT_INVALID"
                    d["diagnostics"] = diagnostics
                else:
                    d["output"] = output
            if error:
                d["errorCode"] = error
            g.status = "FAILED" if error else "SUCCEEDED"
            g.data = d
            audit(s, "ai.request_finished", user.id, gid, workspace_id=scope.workspace_id)
            result = await self.dto(s, scope, g)
        if refusal is not None:
            raise refusal
        return result

    async def cancel(self, scope: WorkspaceScope, gid: str) -> dict[str, Any]:
        """取消进行中的生成任务并更新状态机，AiService.cancel 遵守本文件边界，失败返回稳定 Problem，
        并在事务提交前完成全部不变量检查。
        """
        async with self.transaction(scope, Permission.EDIT, True) as (s, user):
            g = await self.generation(s, scope, gid)
            if g.status == "RUNNING":
                g.status = "CANCELLED"
                g.data = {**g.data, "errorCode": "AI_CANCELLED_UPSTREAM_UNKNOWN"}
                audit(s, "ai.cancelled", user.id, gid, workspace_id=scope.workspace_id)
            return await self.dto(s, scope, g)

    async def review(self, scope: WorkspaceScope, gid: str, data: dict[str, Any]) -> dict[str, Any]:
        """人工审核生成结果，通过后才可进入资源草稿编辑流，AiService.review 遵守本文件边界，失败返回稳定 Problem。"""
        async with self.transaction(scope, Permission.EDIT, True) as (s, user):
            g = await self.generation(s, scope, gid)
            p = await self.provider(s, scope, g.provider_id, enabled=True)
            if p.revision != g.data["providerRevision"]:
                raise Problem(409, "AI_PROVIDER_CHANGED", "Provider changed since generation")
            if g.status != "SUCCEEDED":
                raise Problem(
                    409, "AI_REVIEW_STATE", "Only successful unreviewed output can be reviewed"
                )
            if data["decision"] == "REJECT":
                g.status = "REJECTED"
            else:
                if g.purpose != "CASE_DRAFT":
                    raise Problem(
                        422,
                        "AI_ADVICE_ONLY",
                        "Analysis and boundary suggestions cannot be applied automatically",
                    )
                output = g.data["output"]
                repo = ResourceRepository(s, scope)
                for vid, kind in asset_references(output):
                    v = await repo.version(vid)
                    r = await repo.resource(v.resource_id)
                    if r.kind != kind or r.status == "ARCHIVED":
                        raise Problem(422, "INVALID_REFERENCE", "Referenced version is unavailable")
                resources = ResourceService(
                    s, user, self.registry, engine_version=self.settings.validation_engine_version
                )
                if g.data.get("resourceId"):
                    if data.get("revision") != g.data["revision"]:
                        raise Problem(
                            409,
                            "STALE_REVISION",
                            "Review must match the original candidate revision",
                        )
                    draft = await resources.update_draft(
                        scope, g.data["resourceId"], data["revision"], output
                    )
                    rid = g.data["resourceId"]
                    revision = draft["revision"]
                else:
                    if not data.get("key") or not data.get("name"):
                        raise Problem(
                            422, "AI_DRAFT_NAME_REQUIRED", "Provide a resource key and name"
                        )
                    resource = await resources.create(
                        scope,
                        {
                            "kind": "CASE",
                            "key": data["key"],
                            "name": data["name"],
                            "content": output,
                        },
                    )
                    rid = resource["id"]
                    revision = 1
                g.data = {
                    **g.data,
                    "resourceId": rid,
                    "revision": revision,
                    "resourceState": "DRAFT",
                }
                g.status = "REVIEWED"
            audit(s, "ai.reviewed", user.id, gid, workspace_id=scope.workspace_id)
            return await self.dto(s, scope, g)

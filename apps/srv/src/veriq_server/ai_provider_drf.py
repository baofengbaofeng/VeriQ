"""供应商管理在当前工作区范围内分页、结算预算并加密写入密钥。"""

from collections.abc import Callable
from typing import Any
from uuid import uuid4

from django.db.models import Case, CharField, F, Func, IntegerField, Q, QuerySet, Sum, Value, When
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast, Collate, Lower
from django.db.models.lookups import Contains
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Permission
from .contracts import canonical_bytes
from .control_orm import AiGenerationRow, AiProviderRow, WorkspaceRow
from .credentials.service import configured_keyring
from .native_control import DjangoQueryArguments, NativeAPIView, native_state
from .pagination import Page, boolean_filter, enums
from .provider_url import public_provider_config
from .service import Problem, now
from .services.ai import PURPOSE, micros, provider_budget
from .services.ai_endpoints import require_endpoint
from .settings import Settings
from .workspace_drf import (
    authorize_workspace,
    record_workspace_audit,
    record_workspace_form_receipt,
)


class _ProviderWrite(serializers.Serializer[dict[str, Any]]):
    name = serializers.CharField(trim_whitespace=False)
    adapter = serializers.CharField(trim_whitespace=False)
    baseURL = serializers.CharField(trim_whitespace=False)
    model = serializers.CharField(trim_whitespace=False)
    enabled = serializers.BooleanField()
    supportsImages = serializers.BooleanField(required=False)
    monthlyBudgetUsd = serializers.JSONField()
    inputUsdPerMillion = serializers.JSONField()
    outputUsdPerMillion = serializers.JSONField()
    maxOutputTokens = serializers.IntegerField()
    maxRequestUsd = serializers.JSONField()
    apiKey = serializers.CharField(required=False, trim_whitespace=False, write_only=True)


def _providers(alias: str, workspace_id: str) -> QuerySet[AiProviderRow]:
    return (
        AiProviderRow.objects.using(alias)
        .filter(workspace_id=workspace_id, deleted=False)
        .defer("key_id", "key_version", "nonce", "ciphertext")
        .alias(
            key_bytes=Func(F("ciphertext"), function="OCTET_LENGTH", output_field=IntegerField())
        )
        .annotate(key_configured=Case(When(key_bytes__gt=0, then=True), default=False))
    )


def _provider(rows: QuerySet[AiProviderRow], identifier: str) -> AiProviderRow:
    row = rows.filter(business_id=identifier).first()
    if row is None:
        raise Problem(404, "AI_PROVIDER_NOT_FOUND", "Provider not found")
    return row


def enabled_model_provider(
    alias: str, workspace_id: str, identifier: str, settings: Settings
) -> AiProviderRow:
    """校验当前工作区的供应商状态及运营方出口许可，只查询公开配置所需字段。"""
    row = _provider(_providers(alias, workspace_id), identifier)
    if not row.enabled:
        raise Problem(409, "AI_PROVIDER_DISABLED", "Provider is disabled")
    require_endpoint(settings, row.config.get("baseURL"))
    return row


def model_usage(
    alias: str, workspace_id: str, ids: list[str], month: str
) -> dict[str, tuple[int, int]]:
    """返回供应商本月实际估算费用及所有月份未结算的预留。"""
    rows = (
        AiGenerationRow.objects.using(alias)
        .filter(workspace_id=workspace_id, provider_id__in=ids)
        .values("provider_id")
        .annotate(
            used=Sum("cost_micros", filter=Q(month=month), default=0),
            held=Sum("reserved_micros", filter=Q(has_cost_micros=False), default=0),
        )
        .values_list("provider_id", "used", "held")
    )
    return {identifier: (used, held) for identifier, used, held in rows}


def _representation(
    provider: AiProviderRow, month: str, used: int = 0, held: int = 0
) -> dict[str, Any]:
    return {
        **public_provider_config(provider.config),
        "id": provider.business_id,
        "revision": provider.revision,
        "enabled": provider.enabled,
        "keyConfigured": provider.key_configured,
        "budget": provider_budget(month, micros(provider.config["monthlyBudgetUsd"]), used, held),
    }


def _receipt(request: Request, workspace: WorkspaceRow, action: str, row: AiProviderRow) -> None:
    record_workspace_form_receipt(
        request,
        workspace.business_id,
        action,
        row.business_id,
        capability="AI_PROVIDERS",
        revision=row.revision,
    )
    record_workspace_audit(request, workspace, action, row.business_id)


class ModelProvider(NativeAPIView):
    """按已授权工作区读取公开模型配置，密钥明文仅参与当前加密写入。"""

    configuration: Settings | None = None
    lock_installation_on_read = True
    body_limit = 128 * 1024

    def get(self, request: Request, workspace_id: str, item_id: str | None = None) -> Response:
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        adapters = enums(args, "adapter", {"OPENAI_COMPATIBLE", "ANTHROPIC"})
        enabled = boolean_filter(args, "enabled")
        alias = native_state(request).alias
        rows = _providers(alias, workspace_id)
        month = now().strftime("%Y-%m")
        if item_id is not None:
            row = _provider(rows, item_id)
            usage = model_usage(alias, workspace_id, [row.business_id], month)
            return Response(_representation(row, month, *usage.get(row.business_id, (0, 0))))
        if adapters:
            rows = rows.alias(
                adapter=Cast(KeyTextTransform("adapter", "config"), CharField())
            ).filter(adapter__in=adapters)
        if enabled is not None:
            rows = rows.filter(enabled=enabled)
        if page.q:
            collation = "utf8mb4_0900_as_cs"
            needle = Lower(Collate(Value(page.q), collation))
            values = (
                KeyTextTransform("name", "config"),
                KeyTextTransform("model", "config"),
                F("public_base_url"),
            )
            rows = rows.filter(
                Q(
                    *[Contains(Lower(Collate(value, collation)), needle) for value in values],
                    _connector=Q.OR,
                )
            )
        total = rows.count()
        offset = (page.page - 1) * page.size
        if offset >= total:
            return Response(page.result([], total))
        selected = list(rows.order_by("business_id")[offset : offset + page.size])
        usage = model_usage(alias, workspace_id, [row.business_id for row in selected], month)
        return Response(
            page.result(
                [
                    _representation(row, month, *usage.get(row.business_id, (0, 0)))
                    for row in selected
                ],
                total,
            )
        )

    def post(self, request: Request, workspace_id: str) -> Response:
        return self._write(request, workspace_id, None)

    def put(self, request: Request, workspace_id: str, item_id: str) -> Response:
        return self._write(request, workspace_id, item_id)

    def _write(self, request: Request, workspace_id: str, item_id: str | None) -> Response:
        assert self.configuration is not None
        data = self.body(request, "ProviderWrite", _ProviderWrite)
        try:
            canonical_bytes(data)
        except (ValueError, RecursionError):
            raise Problem(
                400, "INVALID_REQUEST", "Request must contain portable finite JSON"
            ) from None
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        state = native_state(request)
        rows = _providers(state.alias, workspace_id)
        month = now().strftime("%Y-%m")
        config = {key: value for key, value in data.items() if key not in {"apiKey", "enabled"}}
        key = data.get("apiKey")
        used = held = 0
        fields = [
            "config",
            "public_base_url",
            "has_public_base_url",
            "enabled",
            "revision",
            "updated_by",
        ]
        if item_id is None:
            require_endpoint(self.configuration, config.get("baseURL"))
            if not key:
                raise Problem(422, "AI_KEY_REQUIRED", "Enter a provider key in the protected form")
            if rows.count() >= 20:
                raise Problem(409, "AI_PROVIDER_LIMIT", "At most 20 active provider configurations")
            row = AiProviderRow(
                business_id=str(uuid4()),
                workspace_id=workspace_id,
                revision=0,
                created_by=state.actor,
            )
        else:
            row = _provider(rows, item_id)
            if "supportsImages" not in config and "supportsImages" in row.config:
                config["supportsImages"] = row.config["supportsImages"]
            if (
                not data["enabled"]
                and not key
                and (config == row.config or config == public_provider_config(row.config))
            ):
                config = row.config
            else:
                require_endpoint(self.configuration, config.get("baseURL"))
            usage = model_usage(state.alias, workspace_id, [row.business_id], month)
            used, held = usage.get(row.business_id, (0, 0))
            if micros(data["monthlyBudgetUsd"]) < used + held:
                raise Problem(
                    409, "AI_BUDGET_HELD", "Budget is below existing spending and reservations"
                )
            if (config != row.config or key) and AiGenerationRow.objects.using(state.alias).filter(
                workspace_id=workspace_id, provider_id=row.business_id, status="RUNNING"
            ).exists():
                raise Problem(
                    409, "AI_PROVIDER_BUSY", "Only enable/disable is allowed during an active call"
                )

        row.config = config
        public_url = public_provider_config(config).get("baseURL")
        row.public_base_url = public_url or ""
        row.has_public_base_url = public_url is not None
        row.enabled = data["enabled"]
        row.revision += 1
        row.updated_by = state.actor
        if key:
            row.key_version = str(uuid4())
            sealed = configured_keyring(self.configuration, purpose=PURPOSE).encrypt(
                workspace_id, row.business_id, row.key_version, key
            )
            row.key_id, row.nonce, row.ciphertext = sealed.key_id, sealed.nonce, sealed.ciphertext
            row.key_configured = True
            fields.extend(("key_version", "key_id", "nonce", "ciphertext"))
        row.save(using=state.alias, update_fields=fields if item_id is not None else None)
        _receipt(request, workspace, "ai.provider_configured", row)
        return Response(
            _representation(row, month, used, held), status=201 if item_id is None else 200
        )

    def delete(self, request: Request, workspace_id: str, item_id: str) -> Response:
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        state = native_state(request)
        row = _provider(_providers(state.alias, workspace_id), item_id)
        row.deleted, row.enabled = True, False
        row.revision += 1
        row.updated_by = state.actor
        row.save(using=state.alias, update_fields=["deleted", "enabled", "revision", "updated_by"])
        _receipt(request, workspace, "ai.provider_deleted", row)
        return Response({})


def ai_provider_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    view = ModelProvider.as_view(configuration=settings)
    return {
        ("ai-providers", "GET"): view,
        ("ai-providers", "POST"): view,
        ("ai-provider", "GET"): view,
        ("ai-provider", "PUT"): view,
        ("ai-provider", "DELETE"): view,
    }

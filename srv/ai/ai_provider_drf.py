"""Provider management pages, settles budgets, and encrypts key writes within the current workspace."""

from collections.abc import Callable
from typing import Any
from uuid import uuid4

from django.db.models import CharField, F, Q, QuerySet, Value
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast, Collate, Lower
from django.db.models.lookups import Contains
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.agent.native_receipts import record_workspace_form_receipt
from srv.ai.models import AiGenerationRow, AiProviderRow
from srv.ai.provider_url import public_provider_config
from srv.ai.services.ai import PURPOSE
from srv.ai.services.ai_endpoints import require_endpoint
from srv.ai.services.budget import micros, provider_budget
from srv.ai.services.provider_orm import _provider, _providers, model_usage
from srv.config.settings import Settings
from srv.core.clock import now
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.credentials.service import configured_keyring
from srv.transport.native_control import DjangoQueryArguments, NativeAPIView, native_state
from srv.transport.pagination import Page, boolean_filter, enums
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit


class _ProviderWrite(RequestSerializer[dict[str, Any]]):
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


def _search_providers(rows: QuerySet[AiProviderRow], query: str) -> QuerySet[AiProviderRow]:
    if query:
        collation = "utf8mb4_0900_as_cs"
        needle = Lower(Collate(Value(query), collation))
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
    return rows


def _provider_page(
    rows: QuerySet[AiProviderRow], page: Page, alias: str, workspace_id: str, month: str
) -> Response:
    total = rows.count()
    offset = (page.page - 1) * page.size
    if offset >= total:
        return Response(page.result([], total))
    selected = list(rows.order_by(*page.ordering())[offset : offset + page.size])
    usage = model_usage(alias, workspace_id, [row.business_id for row in selected], month)
    return Response(
        page.result(
            [_representation(row, month, *usage.get(row.business_id, (0, 0))) for row in selected],
            total,
        )
    )


class ModelProvider(NativeAPIView):
    """Read public model configuration for the authorized workspace.

    Plaintext key material participates only in the current encrypted write.
    """

    configuration: Settings | None = None
    lock_installation_on_read = True
    body_limit = 128 * 1024

    def get(self, request: Request, workspace_id: str, item_id: str | None = None) -> Response:
        """List model providers visible in the authorized workspace."""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "providers")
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
        rows = _search_providers(rows, page.q)
        return _provider_page(rows, page, alias, workspace_id, month)

    def post(self, request: Request, workspace_id: str) -> Response:
        """Validate and create a provider in the current workspace."""
        return self._write(request, workspace_id, None)

    def put(self, request: Request, workspace_id: str, item_id: str) -> Response:
        """Validate and update the selected provider in the current workspace."""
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

        self._persist(request, row, config, data)
        _receipt(request, workspace, "ai.provider_configured", row)
        return Response(
            _representation(row, month, used, held), status=201 if item_id is None else 200
        )

    def _persist(
        self, request: Request, row: AiProviderRow, config: dict[str, Any], data: dict[str, Any]
    ) -> None:
        assert self.configuration is not None
        key = data.get("apiKey")
        fields = [
            "config",
            "public_base_url",
            "has_public_base_url",
            "enabled",
            "revision",
            "updated_by",
        ]
        row.config = config
        public_url = public_provider_config(config).get("baseURL")
        row.public_base_url = public_url or ""
        row.has_public_base_url = public_url is not None
        row.enabled = data["enabled"]
        row.revision += 1
        row.updated_by = native_state(request).actor
        if key:
            row.key_version = str(uuid4())
            sealed = configured_keyring(self.configuration, purpose=PURPOSE).encrypt(
                row.workspace_id, row.business_id, row.key_version, key
            )
            row.key_id, row.nonce, row.ciphertext = sealed.key_id, sealed.nonce, sealed.ciphertext
            row.key_configured = True
            fields.extend(("key_version", "key_id", "nonce", "ciphertext"))
        row.save(
            using=native_state(request).alias, update_fields=fields if row.pk is not None else None
        )

    def delete(self, request: Request, workspace_id: str, item_id: str) -> Response:
        """Remove the selected workspace provider through the current management policy."""
        self.require_no_body(request)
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
    """Bind workspace model provider views to the installation configuration."""
    view = ModelProvider.as_view(configuration=settings)
    return {
        ("ai-providers", "GET"): view,
        ("ai-providers", "POST"): view,
        ("ai-provider", "GET"): view,
        ("ai-provider", "PUT"): view,
        ("ai-provider", "DELETE"): view,
    }

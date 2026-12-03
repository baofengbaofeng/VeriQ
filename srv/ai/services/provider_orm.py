"""在已授权的工作区查询模型供应商、出口许可与费用预留，公开配置投影不读取加密密钥的内容。"""

from typing import Any
from uuid import uuid4

from django.db.models import Case, F, Func, IntegerField, Q, QuerySet, Sum, When

from srv.ai.models import AiGenerationRow, AiProviderRow
from srv.ai.services.ai import decode_provider_key
from srv.ai.services.budget import micros
from srv.core.clock import now
from srv.credentials.crypto import EncryptedValue
from srv.ai.services.ai_endpoints import require_endpoint
from srv.config.settings import Settings
from srv.core.problem import Problem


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
    """校验当前工作区的供应商状态及运营方出口许可，只查询公开配置所需字段和是否已配置密钥。"""
    row = _provider(_providers(alias, workspace_id), identifier)
    if not row.enabled:
        raise Problem(409, "AI_PROVIDER_DISABLED", "Provider is disabled")
    require_endpoint(settings, row.config.get("baseURL"))
    return row


def model_usage(
    alias: str, workspace_id: str, ids: list[str], month: str
) -> dict[str, tuple[int, int]]:
    """汇总该工作区供应商的本月实际估算费用与所有月份的未结预留，不能因跨月释放未知用量。"""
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


def model_provider_key(settings: Settings, provider: AiProviderRow) -> str:
    """按当前工作区、供应商和版本打开模型专用加密材料，调用者仅在内存持有实际解密得到的值。"""
    return decode_provider_key(
        settings,
        provider.workspace_id,
        provider.business_id,
        provider.key_version,
        EncryptedValue(provider.key_id, provider.nonce, provider.ciphertext),
    )


def reserve_model_usage(
    alias: str,
    provider: AiProviderRow,
    actor_id: str,
    *,
    actor: str,
    request_id: str,
    request_hash: str,
    purpose: str,
    reserve: int,
    data: dict[str, Any],
) -> AiGenerationRow:
    """在调用方持有安装锁的事务中竞争同一月度预算，模型网络开始前记录一项可独立结算的尝试。"""
    limit = micros(provider.config["monthlyBudgetUsd"])
    observed = now()
    month = observed.strftime("%Y-%m")
    workspace_id, provider_id = provider.workspace_id, provider.business_id
    used, held = model_usage(alias, workspace_id, [provider_id], month).get(provider_id, (0, 0))
    if limit == 0 or reserve > max(0, limit - used - held):
        raise Problem(
            429,
            "AI_BUDGET_EXHAUSTED",
            "Provider budget cannot cover this bounded request",
        )
    return AiGenerationRow.objects.using(alias).create(
        business_id=str(uuid4()),
        workspace_id=workspace_id,
        provider_id=provider_id,
        actor_id=actor_id,
        request_id=request_id,
        request_hash=request_hash,
        created_at=observed,
        month=month,
        status="RUNNING",
        purpose=purpose,
        reserved_micros=reserve,
        cost_micros=0,
        has_cost_micros=False,
        data=data,
        created_by=actor,
        updated_by=actor,
    )

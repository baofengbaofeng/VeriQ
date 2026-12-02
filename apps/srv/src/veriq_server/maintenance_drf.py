"""使用受限服务账号在安装事务内执行有界维护并保存幂等回执。"""

from collections.abc import Callable
from hashlib import sha256
from typing import Any
from uuid import uuid4

from asgiref.sync import sync_to_async
from django.db import connections, transaction
from django.db.models import Count, F, OuterRef, Subquery
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response
from sqlalchemy.ext.asyncio import AsyncSession

from .artifact_orm import native_artifact_store
from .contracts import canonical_bytes
from .control_orm import (
    ArtifactDeletionRow,
    ArtifactRow,
    AttemptRow,
    CapacityPoolRow,
    InstallationRow,
    MaintenanceReceiptRow,
    ResourceLeaseRow,
    ServiceAccountRow,
    ServiceTokenRow,
    WorkspaceRow,
)
from .db import Database
from .native_control import (
    NativeMachineAPIView,
    bind_native_machine,
    native_domain_response,
    native_state,
)
from .service import Problem, digest, now
from .services.artifact import ArtifactStore
from .services.content import CHUNK_BYTES
from .services.maintenance import MaintenanceService
from .settings import Settings


class MaintenanceRequest(serializers.Serializer[dict[str, Any]]):
    limit = serializers.IntegerField()
    workspaceId = serializers.CharField(required=False, trim_whitespace=False)
    cursor = serializers.CharField(
        required=False, allow_blank=True, trim_whitespace=False, default=""
    )


def authorize_native_maintenance(
    request: Request, workspace_id: str, operation: str
) -> ServiceTokenRow:
    """只接受当前启用服务账号签发且含本次操作的工作区维护令牌。"""
    authorization = request.headers.get("Authorization", "")
    if not authorization.startswith("Bearer "):
        raise Problem(401, "SERVICE_TOKEN_INVALID", "Scoped maintenance token required")
    state = native_state(request)
    alias = state.alias
    token = (
        ServiceTokenRow.objects.using(alias)
        .select_for_update()
        .filter(
            token_hash=digest(authorization[7:]),
            purpose="MAINTENANCE",
            has_revoked_at=False,
            expires_at__gt=now(),
        )
        .first()
    )
    if (
        token is None
        or operation not in (token.operation_scopes or [])
        or not ServiceAccountRow.objects.using(alias)
        .filter(
            business_id=token.service_account_id,
            workspace_id=workspace_id,
            disabled=False,
        )
        .exists()
        or not WorkspaceRow.objects.using(alias)
        .filter(business_id=workspace_id, archived=False)
        .exists()
    ):
        raise Problem(403, "MAINTENANCE_FORBIDDEN", "Current Workspace maintenance scope required")
    bind_native_machine(state, "SERVICE", token.service_account_id, workspace_id=workspace_id)
    return token


def _capacity(alias: str, workspace_id: str, limit: int, cursor: str) -> tuple[int, str | None]:
    leases = ResourceLeaseRow.objects.using(alias)
    workspace_leases = leases.filter(workspace_id=workspace_id)
    keys = list(
        workspace_leases.filter(pool_key__gt=cursor)
        .order_by("pool_key")
        .values_list("pool_key", flat=True)
        .distinct()[: limit + 1]
    )
    page = keys[:limit]
    pools = dict(
        CapacityPoolRow.objects.using(alias).filter(key__in=page).values_list("key", "used")
    )
    held = dict(
        leases.filter(pool_key__in=page)
        .exclude(state="RELEASED")
        .values("pool_key")
        .annotate(total=Count("pk"))
        .values_list("pool_key", "total")
    )
    attempts = (
        AttemptRow.objects.using(alias)
        .filter(
            business_id=OuterRef("attempt_id"),
            workspace_id=workspace_id,
        )
        .values("capacity_state")[:1]
    )
    inconsistent = (
        workspace_leases.filter(pool_key__in=page)
        .alias(attempt_capacity=Subquery(attempts))
        .exclude(state=F("attempt_capacity"))
        .exists()
    )
    if inconsistent or any(pools.get(key) != held.get(key, 0) for key in page):
        raise Problem(
            409,
            "CAPACITY_INCONSISTENT",
            "Capacity reconciliation requires administrator investigation",
        )
    return len(page), page[-1] if len(keys) > limit else None


class CapacityReconciliation(NativeMachineAPIView):
    """工作区容量核对只读事实，仅保存批次结果供原参数重放。"""

    body_limit = CHUNK_BYTES

    def post(self, request: Request) -> Response:
        data = self.body(request, "MaintenanceRequest", MaintenanceRequest)
        workspace_id = data.get("workspaceId")
        if not workspace_id:
            raise Problem(400, "WORKSPACE_REQUIRED", "Maintenance requires explicit Workspace")
        operation = "capacity/reconcile"
        authorize_native_maintenance(request, workspace_id, operation)
        key = request.headers.get("Idempotency-Key", "")
        if not key or len(key) > 160:
            raise Problem(400, "IDEMPOTENCY_KEY_REQUIRED", "Bounded idempotency key required")
        limit, cursor = data["limit"], data["cursor"]
        request_hash = sha256(canonical_bytes([operation, limit, cursor])).hexdigest()
        state = native_state(request)
        rows = MaintenanceReceiptRow.objects.using(state.alias).filter(workspace_id=workspace_id)
        existing = rows.filter(idempotency_key=key).first()
        if existing is not None:
            if existing.request_hash != request_hash:
                raise Problem(409, "IDEMPOTENCY_CONFLICT", "Maintenance request changed")
            return Response(existing.receipt)

        count, next_cursor = _capacity(state.alias, workspace_id, limit, cursor)
        identifier = str(uuid4())
        receipt = {
            "id": identifier,
            "status": "FINISHED",
            "processedCount": count,
            "hasMore": next_cursor is not None,
            **({"nextCursor": next_cursor} if next_cursor is not None else {}),
        }
        rows.create(
            business_id=identifier,
            workspace_id=workspace_id,
            idempotency_key=key,
            request_hash=request_hash,
            receipt=receipt,
            created_by=state.actor,
            updated_by=state.actor,
        )
        return Response(receipt)


async def _retire_artifacts(
    request: Request, settings: Settings, workspace_id: str, limit: int
) -> None:
    state = native_state(request)
    alias = state.alias
    operation = "artifacts/expire"
    pending = ArtifactDeletionRow.objects.using(alias).filter(
        workspace_id=workspace_id, has_deleted_at=False
    )

    def load() -> tuple[list[ArtifactDeletionRow], dict[str, ArtifactStore]]:
        try:
            with transaction.atomic(using=alias):
                InstallationRow.objects.using(alias).select_for_update().get(singleton_key=1)
                authorize_native_maintenance(request, workspace_id, operation)
                rows = list(pending.order_by("business_id")[:limit])
                stores = {}
                for backend in {row.storage_backend for row in rows}:
                    store = native_artifact_store(alias, settings, backend, bind_actor=state.actor)
                    if store is None:
                        raise Problem(
                            409, "INVALID_ARTIFACT", "External deletion has no artifact store"
                        )
                    stores[backend] = store
                return rows, stores
        finally:
            connections[alias].close()

    def confirm(row: ArtifactDeletionRow) -> None:
        try:
            with transaction.atomic(using=alias):
                InstallationRow.objects.using(alias).select_for_update().get(singleton_key=1)
                authorize_native_maintenance(request, workspace_id, operation)
                observed = now()
                pending.filter(business_id=row.business_id).update(
                    has_deleted_at=True, deleted_at=observed, updated_by=state.actor
                )
                ArtifactRow.objects.using(alias).filter(
                    workspace_id=workspace_id,
                    sha256=row.sha256,
                    has_expired_at=True,
                    storage_backend=row.storage_backend,
                    storage_incarnation=row.storage_incarnation,
                    has_storage_incarnation=row.has_storage_incarnation,
                ).update(has_deleted_at=True, deleted_at=observed, updated_by=state.actor)
        finally:
            connections[alias].close()

    rows, stores = await sync_to_async(load)()
    for row in rows:
        await stores[row.storage_backend].retire(
            workspace_id,
            row.sha256,
            row.storage_incarnation if row.has_storage_incarnation else None,
        )
        await sync_to_async(confirm)(row)


class MaintenanceBatch(NativeMachineAPIView):
    """保持清理、保留期及其回执在单个领域事务，外部删除在提交后执行。"""

    database_required = False
    body_limit = CHUNK_BYTES
    configuration: Settings | None = None
    database: Database | None = None
    scope_operation = ""

    def post(self, request: Request) -> Response:
        db, settings = self.database, self.configuration
        assert db is not None and settings is not None
        data = self.body(request, "MaintenanceRequest", MaintenanceRequest)
        workspace_id = data.get("workspaceId")
        if not workspace_id:
            raise Problem(400, "WORKSPACE_REQUIRED", "Maintenance requires explicit Workspace")
        limit, cursor = data["limit"], data["cursor"]
        authorization = request.headers.get("Authorization", "")
        key = request.headers.get("Idempotency-Key", "")

        async def execute(session: AsyncSession) -> dict[str, Any]:
            return await MaintenanceService(session, settings).execute(
                authorization, workspace_id, self.scope_operation, key, limit, cursor
            )

        async def retire() -> None:
            await _retire_artifacts(request, settings, workspace_id, limit)

        return native_domain_response(
            request,
            db,
            execute,
            after_commit=retire if self.scope_operation == "artifacts/expire" else None,
        )


def maintenance_views(
    settings: Settings, db: Database
) -> dict[tuple[str, str], Callable[..., Response]]:
    return {
        ("capacity/reconcile", "POST"): CapacityReconciliation.as_view(),
        **{
            (operation, "POST"): MaintenanceBatch.as_view(
                configuration=settings, database=db, scope_operation=operation
            )
            for operation in ("fixture-cleanups/reconcile", "lifecycle/expire", "artifacts/expire")
        },
    }

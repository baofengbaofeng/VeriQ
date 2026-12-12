"""Workspace bounded maintenance uses a restricted service token and installation transaction.

Batch results and audit are saved by operation, parameters, and original request key.
"""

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

from srv.config.settings import Settings
from srv.core.clock import now
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.execution.models import (
    AttemptRow,
    CapacityPoolRow,
    MaintenanceReceiptRow,
    ResourceLeaseRow,
)
from srv.execution.services.fixture_cleanup_orm import reconcile_fixture_cleanups
from srv.execution.services.maintenance_receipts_orm import (
    BatchRequest,
    begin_maintenance,
    finish_maintenance,
)
from srv.persistence.django_orm import lock_native_installation
from srv.reports.artifact_orm import native_artifact_store
from srv.reports.models import ArtifactDeletionRow, ArtifactRow
from srv.reports.services.artifact import ArtifactStore
from srv.reports.services.artifact_retention_orm import expire_artifacts
from srv.resources.services.content import CHUNK_BYTES
from srv.resources.services.lifecycle_orm import expire_lifecycle
from srv.transport.native_control import (
    NativeMachineAPIView,
    bind_native_machine,
    native_state,
)
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import ServiceAccountRow, ServiceTokenRow, WorkspaceRow


class MaintenanceRequest(RequestSerializer[dict[str, Any]]):
    """The maintenance body declares the target workspace plus batch cursor and limit.

    The machine handler still independently checks token purpose and operation permission.
    """

    limit = serializers.IntegerField()
    workspaceId = serializers.CharField(required=False, trim_whitespace=False)
    cursor = serializers.CharField(
        required=False, allow_blank=True, trim_whitespace=False, default=""
    )


def authorize_native_maintenance(
    request: Request, workspace_id: str, operation: str
) -> ServiceTokenRow:
    """Validate the maintenance token of the current enabled account.

    The explicit workspace and operation scope must match, and verified machine audit attribution is
    recorded.
    """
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
    """Read-only check of workspace lease and pool ledger facts.

    Save a bounded batch receipt and redeliver results for the same operation and parameter content.
    """

    body_limit = CHUNK_BYTES

    def post(self, request: Request) -> Response:
        """Recheck maintenance permission and the original idempotent request.

        Page workspace capacity facts, saving current batch progress and an optional continuation
        cursor.
        """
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
        receipt = {
            "id": str(uuid4()),
            "status": "FINISHED",
            "processedCount": count,
            "hasMore": next_cursor is not None,
            **({"nextCursor": next_cursor} if next_cursor is not None else {}),
        }
        rows.create(
            business_id=receipt["id"],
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
                lock_native_installation(alias)
                authorize_native_maintenance(request, workspace_id, operation)
                rows = list(pending.order_by("business_id")[:limit])
                # A migration may still be copying one of these incarnations. Claim it
                # before releasing the installation lock so it cannot become authoritative.
                pending.filter(pk__in=[row.pk for row in rows]).update(updated_by=state.actor)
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
                lock_native_installation(alias)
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


class NativeMaintenanceBatch(NativeMachineAPIView):
    """Reconcile fixture cleanup and terminal data retention under restricted maintenance authorization."""

    body_limit = CHUNK_BYTES
    scope_operation = ""
    configuration: Settings | None = None

    def post(self, request: Request) -> Response:
        """Recheck permission in the current workspace and commit the batch effect and same-key replay receipt."""
        operation = self.scope_operation
        data = self.body(request, "MaintenanceRequest", MaintenanceRequest)
        workspace_id = data.get("workspaceId")
        if not workspace_id:
            raise Problem(400, "WORKSPACE_REQUIRED", "Maintenance requires explicit Workspace")
        token = authorize_native_maintenance(request, workspace_id, operation)
        state = native_state(request)
        limit, cursor = data["limit"], data["cursor"]
        batch_request = BatchRequest(request.headers.get("Idempotency-Key", ""), limit, cursor)
        batch, replayed = begin_maintenance(
            state.alias,
            state.actor,
            workspace_id,
            operation,
            batch_request,
        )
        settings = self.configuration
        if operation == "artifacts/expire":
            assert settings is not None

            async def retire() -> None:
                """Handle external deletions after the maintenance transaction commits.

                A repeated request can also recover unconfirmed instances.
                """
                await _retire_artifacts(request, settings, workspace_id, limit)

            state.after_commit = retire
        if replayed:
            return Response(batch.receipt)
        if operation == "fixture-cleanups/reconcile":
            result = reconcile_fixture_cleanups(
                state.alias, state.actor, batch, token, batch_request
            )
        elif operation == "lifecycle/expire":
            assert settings is not None
            result = expire_lifecycle(
                state.alias, state.actor, settings, workspace_id, limit, cursor
            )
        else:
            assert settings is not None
            result = expire_artifacts(
                state.alias, state.actor, settings, workspace_id, limit, cursor
            )
        return Response(finish_maintenance(state.alias, batch, *result))


def maintenance_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """Assemble capacity reconciliation, fixture cleanup, lifecycle, and artifact expiry methods.

    Each entry binds a fixed operation name and scope rules.
    """
    return {
        ("capacity/reconcile", "POST"): CapacityReconciliation.as_view(),
        ("fixture-cleanups/reconcile", "POST"): NativeMaintenanceBatch.as_view(
            scope_operation="fixture-cleanups/reconcile"
        ),
        ("lifecycle/expire", "POST"): NativeMaintenanceBatch.as_view(
            scope_operation="lifecycle/expire", configuration=settings
        ),
        ("artifacts/expire", "POST"): NativeMaintenanceBatch.as_view(
            scope_operation="artifacts/expire", configuration=settings
        ),
    }

"""DRF 设备停止回执与租约回收复用一个持安装锁的领域结算事务。"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response
from sqlalchemy.ext.asyncio import AsyncSession

from .db import Database
from .maintenance_drf import MaintenanceRequest
from .native_control import NativeMachineAPIView, native_domain_response
from .service import Problem
from .services.maintenance import MaintenanceService
from .settings import Settings


class _StopFacts(serializers.Serializer[dict[str, Any]]):
    fencingToken = serializers.JSONField()
    processStopped = serializers.BooleanField()
    cleanupStatus = serializers.CharField(trim_whitespace=False)
    stoppedAt = serializers.CharField(trim_whitespace=False)
    processStopScope = serializers.CharField(required=False, trim_whitespace=False)


class _LeaseMaintenance(NativeMachineAPIView):
    """领域逻辑统一提交尝试、容量账本和 Run 汇总。"""

    database_required = False
    db: Database | None = None
    config: Settings | None = None


class RuntimeStopConfirmation(_LeaseMaintenance):
    """承接当前设备的停止事实及容量释放或隔离。"""

    def post(self, request: Request, attempt_id: str) -> Response:
        facts = self.body(request, "ReconcileRequest", _StopFacts)
        authorization = request.headers.get("Authorization", "")
        db, config = self.db, self.config
        assert db is not None and config is not None

        async def reconcile(session: AsyncSession) -> dict[str, Any]:
            return await MaintenanceService(session, config).stopped(
                authorization, attempt_id, facts
            )

        return native_domain_response(request, db, reconcile)


class ExpiredLeaseReap(_LeaseMaintenance):
    """使用明确工作区内的维护令牌保存有界回收结果及幂等回执。"""

    def post(self, request: Request) -> Response:
        data = self.body(request, "MaintenanceRequest", MaintenanceRequest)
        workspace = data.get("workspaceId")
        if not workspace:
            raise Problem(400, "WORKSPACE_REQUIRED", "Maintenance requires explicit Workspace")
        authorization = request.headers.get("Authorization", "")
        key = request.headers.get("Idempotency-Key", "")
        db, config = self.db, self.config
        assert db is not None and config is not None

        async def reap(session: AsyncSession) -> dict[str, Any]:
            return await MaintenanceService(session, config).execute(
                authorization, workspace, "expired-leases/reap", key, data["limit"], data["cursor"]
            )

        return native_domain_response(request, db, reap)


def lease_maintenance_views(
    config: Settings, db: Database
) -> dict[tuple[str, str], Callable[..., Response]]:
    """绑定停止确认和回收的公开 HTTP 方法。"""
    return {
        ("reconcile", "POST"): RuntimeStopConfirmation.as_view(config=config, db=db),
        ("expired-leases/reap", "POST"): ExpiredLeaseReap.as_view(config=config, db=db),
    }

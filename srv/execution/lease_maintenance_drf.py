"""设备停止确认和有界租约回收进入同一领域服务，安装锁内协调租约、容量、运行汇总与操作回执。"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.devices.native_access import require_native_device
from srv.execution.maintenance_drf import MaintenanceRequest, authorize_native_maintenance
from srv.execution.services.lease_maintenance_orm import confirm_stop, reap_expired
from srv.transport.native_control import NativeMachineAPIView, native_state
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow


class _StopFacts(RequestSerializer[dict[str, Any]]):
    fencingToken = serializers.JSONField()
    processStopped = serializers.BooleanField()
    cleanupStatus = serializers.CharField(trim_whitespace=False)
    stoppedAt = serializers.CharField(trim_whitespace=False)
    processStopScope = serializers.CharField(required=False, trim_whitespace=False)


class _LeaseMaintenance(NativeMachineAPIView):
    """把原生机器请求接入执行维护事务，设备确认和服务回收复用相同运行汇总及容量账本边界。"""

    config: Settings | None = None
    audit_aborted_request = True


class RuntimeStopConfirmation(_LeaseMaintenance):
    """接收当前设备报告的停止事实，经原围栏与停机证据复核后释放或隔离对应尝试持有的容量。"""

    def post(self, request: Request, attempt_id: str) -> Response:
        """校验停机正文及当前设备凭据，把尝试编号、原围栏及清理结果交由领域服务在锁内结算。"""
        facts = self.body(request, "ReconcileRequest", _StopFacts)
        binding, _ = require_native_device(request, request.headers.get("Authorization", ""))
        state = native_state(request)
        return Response(confirm_stop(state.alias, state.actor, binding, attempt_id, facts))


class ExpiredLeaseReap(_LeaseMaintenance):
    """只在受限维护令牌的指定工作区执行有界回收，保存当前批次进度与用于原请求重放的回执。"""

    def post(self, request: Request) -> Response:
        """验证明确工作区、批次范围和幂等键，把授权及游标传给同一事务内执行的过期租约回收。"""
        data = self.body(request, "MaintenanceRequest", MaintenanceRequest)
        workspace_id = data.get("workspaceId")
        if not workspace_id:
            raise Problem(400, "WORKSPACE_REQUIRED", "Maintenance requires explicit Workspace")
        authorize_native_maintenance(request, workspace_id, "expired-leases/reap")
        key = request.headers.get("Idempotency-Key", "")
        config = self.config
        assert config is not None
        state = native_state(request)
        workspace = WorkspaceRow.objects.using(state.alias).get(business_id=workspace_id)
        return Response(
            reap_expired(
                state.alias, state.actor, config, workspace, key, data["limit"], data["cursor"]
            )
        )


def lease_maintenance_views(config: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """绑定设备停止确认和租约回收的生产方法，使用当前请求的数据库事务。"""
    return {
        ("reconcile", "POST"): RuntimeStopConfirmation.as_view(),
        ("expired-leases/reap", "POST"): ExpiredLeaseReap.as_view(config=config),
    }

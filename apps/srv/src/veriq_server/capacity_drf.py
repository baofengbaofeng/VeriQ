"""管理员对已隔离尝试进行容量释放，停机确认和审计同事务写入。"""

from collections.abc import Callable
from typing import Any

from django.db.models import F
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Permission
from .control_orm import AttemptRow, CapacityPoolRow, ResourceLeaseRow
from .native_control import NativeAPIView, native_employee, native_state
from .service import Problem
from .workspace_drf import authorize_workspace, record_workspace_audit


def release_attempt_capacity(alias: str, attempt: AttemptRow, actor: str) -> None:
    """按现有池顺序释放每份有效占用，重放不重复扣减计数。"""
    leases = (
        ResourceLeaseRow.objects.using(alias)
        .select_for_update()
        .filter(workspace_id=attempt.workspace_id, attempt_id=attempt.business_id)
        .exclude(state="RELEASED")
        .order_by("pool_key")
    )
    for lease in leases:
        pools = CapacityPoolRow.objects.using(alias).filter(key=lease.pool_key, used__gt=0)
        if pools.update(used=F("used") - 1, updated_by=actor) != 1:
            raise Problem(409, "CAPACITY_CONFLICT", "Capacity reservation is inconsistent")
        lease.state, lease.updated_by = "RELEASED", actor
        lease.save(update_fields=["state", "updated_by"])
    attempt.capacity_state = "RELEASED"


class _AdminReconcile(serializers.Serializer[dict[str, Any]]):
    processStopped = serializers.BooleanField()
    reason = serializers.CharField(trim_whitespace=False)


class AdministrativeCapacityRelease(NativeAPIView):
    """当前工作区有权限的管理者可释放已经停机且处于隔离的容量。"""

    def post(self, request: Request, workspace_id: str, attempt_id: str) -> Response:
        data = self.body(request, "AdminReconcileRequest", _AdminReconcile)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        state = native_state(request)
        attempt = (
            AttemptRow.objects.using(state.alias)
            .select_for_update()
            .filter(
                workspace_id=workspace_id,
                business_id=attempt_id,
            )
            .first()
        )
        if attempt is None:
            raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found")
        if attempt.capacity_state not in {"QUARANTINED", "RELEASED"}:
            raise Problem(
                409, "ATTEMPT_STILL_ACTIVE", "Active Attempt requires cancellation and stopping"
            )
        release_attempt_capacity(state.alias, attempt, state.actor)
        attempt.facts = {
            **attempt.facts,
            "administratorStopConfirmation": {
                "actorId": native_employee(request).business_id,
                "reason": data["reason"],
                "processStopped": True,
            },
        }
        attempt.updated_by = state.actor
        attempt.save(update_fields=["capacity_state", "facts", "updated_by"])
        audit = record_workspace_audit(
            request, workspace, "attempt.admin_capacity_release", attempt_id
        )
        return Response({"attemptId": attempt_id, "capacityReleased": True, "auditId": audit})


def capacity_views() -> dict[tuple[str, str], Callable[..., Response]]:
    return {("attempt-audit", "POST"): AdministrativeCapacityRelease.as_view()}

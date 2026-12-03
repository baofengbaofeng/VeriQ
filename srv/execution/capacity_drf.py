"""工作区管理员确认已隔离尝试实际停机后释放容量，停机理由和领域审计在同一安装事务提交。"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.core.problem import Problem
from srv.execution.models import AttemptRow
from srv.execution.services.capacity_orm import release_attempt_capacity
from srv.transport.native_control import NativeAPIView, native_employee, native_state
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit


class _AdminReconcile(RequestSerializer[dict[str, Any]]):
    processStopped = serializers.BooleanField()
    reason = serializers.CharField(trim_whitespace=False)


class AdministrativeCapacityRelease(NativeAPIView):
    """工作区管理者可以确认隔离尝试已停机，在现行尝试与池账本上释放容量并留下可查询的审计编号。"""

    def post(self, request: Request, workspace_id: str, attempt_id: str) -> Response:
        """按工作区验证管理权及尝试确已隔离或释放，写入管理员证明、释放结果和关联领域审计。"""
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
    """将管理员停机确认与容量释放启用为工作区原生操作，向目录返回真实尝试编号及审计回执。"""
    return {("attempt-audit", "POST"): AdministrativeCapacityRelease.as_view()}

"""运行取消按当前员工或计划令牌权限及冻结设备资格限定范围，终态汇总和通知随作业变更提交。"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.execution.native_run_access import ExecutionRunView, authorized_run
from srv.execution.services.run_commands_orm import cancel_workspace_run
from srv.execution.services.runs import run_representation
from srv.transport.native_control import native_state
from srv.transport.serializers import RequestSerializer


class _CancelRequest(RequestSerializer[dict[str, Any]]):
    reason = serializers.CharField(trim_whitespace=False)


class _RunCancel(ExecutionRunView):
    def post(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """核对运行与取消范围，终止尚未开始的作业或为活跃尝试登记取消请求，在同一事务更新运行状态。"""
        self.body(request, "CancelRequest", _CancelRequest)
        workspace, run = authorized_run(request, workspace_id, run_id, operation="cancel")
        state = native_state(request)
        cancelled = cancel_workspace_run(state.alias, state.actor, workspace, run)
        return Response(run_representation(cancelled.business_id, cancelled))


def run_cancel_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """将工作区运行取消注册到当前原生路径，入口复用员工和受限计划令牌的授权及相关审计边界。"""
    return {("run-cancel", "POST"): _RunCancel.as_view()}

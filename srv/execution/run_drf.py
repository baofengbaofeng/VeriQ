"""工作区运行目录及详情支持当前员工会话与受限计划凭据，授权和冻结设备资格先于数据投影。"""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.core.problem import Problem
from srv.execution.native_run_access import ExecutionRunView, authorized_run
from srv.execution.services.run_access_orm import ExecutionBearer
from srv.execution.services.run_queries_orm import list_workspace_runs
from srv.execution.services.runs import (
    OUTCOMES,
    RUN_ORDERS,
    run_representation,
)
from srv.transport.native_control import (
    DjangoQueryArguments,
    native_state,
)
from srv.transport.pagination import Page, enums
from srv.workspaces.native_access import authorize_workspace


class _Runs(ExecutionRunView):
    def get(self, request: Request, workspace_id: str) -> Response:
        """按工作区及当前主体验证可见运行范围，在数据库执行条件搜索和计数，返回按稳定顺序的目标页。"""
        if isinstance(request.user, ExecutionBearer):
            raise Problem(403, "PLAN_REQUIRED", "Service token cannot enumerate Workspace Runs")
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        order = next(iter(enums(args, "order", RUN_ORDERS)), "ID_ASC")
        outcome = next(iter(enums(args, "outcome", OUTCOMES)), None)
        return Response(
            list_workspace_runs(
                native_state(request).alias,
                workspace.business_id,
                page,
                order=order,
                outcome=outcome,
            )
        )


class _Run(ExecutionRunView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """按工作区与运行编号逐项复核当前授权，返回共享运行投影中的状态、来源及已有业务结论。"""
        _, run = authorized_run(request, workspace_id, run_id)
        return Response(run_representation(run.business_id, run))


def run_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """将运行集合和指定运行的读取方法绑定到生产工作区路由，使用共用执行主体与权限解析规则。"""
    return {("runs", "GET"): _Runs.as_view(), ("run", "GET"): _Run.as_view()}

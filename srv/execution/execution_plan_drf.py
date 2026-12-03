"""在现行数据库读取和编写工作区执行计划，配置先核对冻结选择，修订写入及归档复用安装事务。"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.execution.models import ExecutionPlanRow
from srv.execution.services.plan_commands_orm import archive_workspace_plan, write_workspace_plan
from srv.execution.services.plan_queries_orm import (
    get_workspace_plan,
    plan_page,
    plan_representation,
)
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, boolean_filter, text_filter
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace


class PlanWrite(RequestSerializer[Any]):
    """计划正文包含冻结资源选择、运行设备、矩阵与重叠策略，更新时按现行修订判断是否可以覆盖。"""

    name = serializers.CharField(trim_whitespace=False)
    suiteVersionId = serializers.CharField(trim_whitespace=False)
    environmentVersionId = serializers.CharField(trim_whitespace=False)
    browsers = serializers.ListField()
    runtimeIds = serializers.ListField()
    overlapPolicy = serializers.ChoiceField(choices=("QUEUE", "SKIP", "REJECT"))
    maxCaseRetries = serializers.IntegerField()
    roleKeys = serializers.ListField()
    variables = serializers.DictField()
    revision = serializers.IntegerField(required=False)


class PlanArchive(RequestSerializer[Any]):
    """计划归档只接收员工观察到的修订，领域层验证匹配后推进修订并保留历史计划业务编号。"""

    revision = serializers.IntegerField()


def _current_plan(request: Request, workspace_id: str, plan_id: str) -> ExecutionPlanRow:
    authorize_workspace(request, workspace_id, Permission.VIEW)
    return get_workspace_plan(native_state(request).alias, workspace_id, plan_id)


class PlanCollection(NativeAPIView):
    """工作区授权后的计划目录在数据库搜索名称、修订、重叠策略和状态，创建使用相同配置校验。"""

    def get(self, request: Request, workspace_id: str) -> Response:
        """核对工作区查看权限，按名称、归档及搜索条件筛选计划，返回按业务编号排序的页和匹配总数。"""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        rows, count = plan_page(
            native_state(request).alias,
            workspace_id,
            page,
            archived=boolean_filter(args, "archived"),
            name=text_filter(args, "name"),
        )
        return Response(page.result([plan_representation(plan) for plan in rows], count))

    def post(self, request: Request, workspace_id: str) -> Response:
        """从公开计划正文解析执行选择，经当前工作区编辑权限和领域引用校验后创建新的持久计划。"""
        return _save_plan(
            request, self.body(request, "ExecutionPlanWrite", PlanWrite), workspace_id
        )


class ResolvePlan(NativeAPIView):
    """对指定工作区预先验证计划的资源版本和设备选择，让编辑入口在提交前获得可用的解析结果。"""

    def post(self, request: Request, workspace_id: str) -> Response:
        """按实际计划写入规则检查员工权限与选择项，返回解析状态以供提交，保留现有计划和序号。"""
        return _save_plan(
            request, self.body(request, "ExecutionPlanWrite", PlanWrite), workspace_id, resolve=True
        )


class PlanDetail(NativeAPIView):
    """按已授权工作区处理精确计划读取、并发修订写入及逻辑归档，共用现行计划及审计边界。"""

    def get(self, request: Request, workspace_id: str, plan_id: str) -> Response:
        """核对计划与工作区的对应关系及员工查看权，再输出当前修订、归档状态和已保存的执行选择。"""
        return Response(plan_representation(_current_plan(request, workspace_id, plan_id)))

    def put(self, request: Request, workspace_id: str, plan_id: str) -> Response:
        """以当前工作区计划编号绑定保存正文，复核要求的修订、冻结资源选择及请求内的设备资格。"""
        return _save_plan(
            request, self.body(request, "ExecutionPlanWrite", PlanWrite), workspace_id, plan_id
        )

    def delete(self, request: Request, workspace_id: str, plan_id: str) -> Response:
        """要求当前计划修订及工作区编辑权限，登记逻辑归档、推进修订并在同一事务记录业务审计。"""
        data = self.body(request, "ExecutionPlanArchive", PlanArchive)
        authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        plan = _current_plan(request, workspace_id, plan_id)
        archive_workspace_plan(
            native_state(request).alias,
            native_employee(request).business_id,
            plan,
            data["revision"],
        )
        return Response({})


def _save_plan(
    request: Request,
    data: dict[str, Any],
    workspace_id: str,
    plan_id: str | None = None,
    *,
    resolve: bool = False,
) -> Response:
    workspace = authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
    current = _current_plan(request, workspace_id, plan_id) if plan_id is not None else None
    plan = write_workspace_plan(
        native_state(request).alias,
        native_employee(request).business_id,
        workspace,
        data,
        current,
        resolve=resolve,
    )
    return Response(plan_representation(plan), status=200 if resolve or plan_id else 201)


def execution_plan_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """将计划目录、创建、解析与选择详情的读取写入装配为公布的方法，各路由沿用同一工作区边界。"""
    collection, detail = PlanCollection.as_view(), PlanDetail.as_view()
    return {
        ("execution-plans", "GET"): collection,
        ("execution-plans", "POST"): collection,
        ("resolve-plan", "POST"): ResolvePlan.as_view(),
        ("execution-plan", "GET"): detail,
        ("execution-plan", "PUT"): detail,
        ("execution-plan", "DELETE"): detail,
    }

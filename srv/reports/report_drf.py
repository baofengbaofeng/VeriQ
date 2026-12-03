"""员工按工作区权限读取完整运行报告、报告头和用例页。"""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from srv.execution.native_run_access import authorized_run
from srv.execution.services.runs import OUTCOMES
from srv.reports.services.run_report_orm import RunReport
from srv.transport.native_control import DjangoQueryArguments, NativeAPIView, native_state
from srv.transport.pagination import Page, enums


class _FullReport(NativeAPIView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """先由运行访问策略核对当前员工和工作区，再读取该运行的完整报告，包括服务端计算的用例与尝试汇总。"""
        workspace, run = authorized_run(request, workspace_id, run_id)
        return Response(RunReport(native_state(request).alias, workspace, run).full())


class _ReportHeader(NativeAPIView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """按与完整报告相同的运行权限读取报告头，让调用方只为概览查询状态及汇总，避免取回完整用例列表。"""
        workspace, run = authorized_run(request, workspace_id, run_id)
        return Response(RunReport(native_state(request).alias, workspace, run).header())


class _ReportCases(NativeAPIView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """授权后才解析页码和结果筛选并提交数据库查询，让当前页条目及总量始终来自同一个运行和相同筛选范围。"""
        workspace, run = authorized_run(request, workspace_id, run_id)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        outcome = next(iter(enums(args, "outcome", OUTCOMES)), None)
        return Response(
            RunReport(native_state(request).alias, workspace, run).case_page(page, outcome)
        )


def report_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """提供完整报告、报告头、用例页三个员工读取操作，由统一路由装配定位对应的视图并保留各自的响应契约。"""
    return {
        ("report", "GET"): _FullReport.as_view(),
        ("report-header", "GET"): _ReportHeader.as_view(),
        ("report-cases", "GET"): _ReportCases.as_view(),
    }

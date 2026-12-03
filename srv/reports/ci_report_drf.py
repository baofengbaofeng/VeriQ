"""从运行、用例和尝试事实读取不含原始证据的 CI 摘要。"""

from collections.abc import Callable

from django.http import HttpResponse
from rest_framework.request import Request
from rest_framework.response import Response

from srv.transport.native_control import native_state
from srv.reports.services.run_report_orm import RunReport
from srv.execution.native_run_access import ExecutionRunView, authorized_run
from srv.core.problem import Problem
from srv.reports.services.ci_report import sanitized_junit


class _CIReport(ExecutionRunView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """核对当前调用者的运行权限，再提供机器可读的安全汇总，将原始报告正文及制品字节留在员工证据入口。"""
        workspace, run = authorized_run(request, workspace_id, run_id)
        return Response(RunReport(native_state(request).alias, workspace, run).safe_summary())


class _CIJUnit(ExecutionRunView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """仅在授权运行已经结束时生成清理后的 JUnit 文档，事务提交后按附件响应，保持下载的汇总语义稳定。"""
        workspace, run = authorized_run(request, workspace_id, run_id)
        summary = RunReport(native_state(request).alias, workspace, run).safe_summary()
        if run.state != "FINISHED":
            raise Problem(409, "RUN_UNFINISHED", "JUnit requires a terminal Run")
        content = sanitized_junit(summary)

        async def xml_response() -> HttpResponse:
            return HttpResponse(
                content,
                content_type="application/xml; charset=utf-8",
                headers={"Content-Disposition": 'attachment; filename="veriq-junit.xml"'},
            )

        native_state(request).after_commit = xml_response
        return Response()


def ci_report_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """登记机器调用可用的运行汇总及 JUnit 读取操作，两项均由运行权限策略限制请求主体可见的数据范围。"""
    return {("ci-report", "GET"): _CIReport.as_view(), ("ci-junit", "GET"): _CIJUnit.as_view()}

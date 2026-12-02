"""从运行、用例和尝试事实读取不含原始证据的 CI 摘要。"""

from collections.abc import Callable

from django.http import HttpResponse
from rest_framework.request import Request
from rest_framework.response import Response

from .native_control import native_state
from .report_drf import RunReport
from .run_drf import ExecutionRunView, authorized_run
from .service import Problem
from .services.ci_report import sanitized_junit


class _CIReport(ExecutionRunView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        workspace, run = authorized_run(request, workspace_id, run_id)
        return Response(RunReport(request, workspace, run).safe_summary())


class _CIJUnit(ExecutionRunView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        workspace, run = authorized_run(request, workspace_id, run_id)
        summary = RunReport(request, workspace, run).safe_summary()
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
    return {("ci-report", "GET"): _CIReport.as_view(), ("ci-junit", "GET"): _CIJUnit.as_view()}

"""Read CI summaries without raw evidence from run, case, and attempt facts."""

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
        """Check the current caller's run permission, then provide a machine-readable safe summary.

        Raw report bodies and artifact bytes stay behind the employee evidence entry point.
        """
        workspace, run = authorized_run(request, workspace_id, run_id)
        return Response(RunReport(native_state(request).alias, workspace, run).safe_summary())


class _CIJUnit(ExecutionRunView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """Generate a cleaned JUnit document only after the authorized run has finished.

        It responds as an attachment after commit, keeping download summary semantics stable.
        """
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
    """Register machine-callable run summary and JUnit read operations.

    Both limit visible data by the run permission policy for the requesting principal.
    """
    return {("ci-report", "GET"): _CIReport.as_view(), ("ci-junit", "GET"): _CIJUnit.as_view()}

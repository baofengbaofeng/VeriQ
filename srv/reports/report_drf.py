"""Employees read full run reports, report headers, and case pages under workspace permission."""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from srv.core.contracts import _schema
from srv.core.problem import Problem
from srv.execution.native_run_access import authorized_run
from srv.execution.services.runs import OUTCOMES
from srv.reports.services.run_diagnostics import (
    DIAGNOSTIC_ITEM_KINDS,
    DIAGNOSTIC_KINDS,
    FAILURE_CODES,
    CaseDiagnosticFilters,
    diagnostics_page,
)
from srv.reports.services.run_report_orm import CasePageOptions, RunReport
from srv.transport.native_control import DjangoQueryArguments, NativeAPIView, native_state
from srv.transport.pagination import Page, boolean_filter, enums, identifier_filter

_REPORT_CASE_STATUSES = set(_schema()["$defs"]["ReportCaseStatus"]["enum"])


class _FullReport(NativeAPIView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """First verify the current employee and workspace with the run access policy.

        Then read the run's full report, including server-computed case and attempt summaries.
        """
        workspace, run = authorized_run(request, workspace_id, run_id)
        return Response(RunReport(native_state(request).alias, workspace, run).full())


class _ReportHeader(NativeAPIView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """Read the report header under the same run permission as the full report.

        Callers query state and summaries for an overview without fetching the full case list.
        """
        workspace, run = authorized_run(request, workspace_id, run_id)
        return Response(RunReport(native_state(request).alias, workspace, run).header())


class _ReportCases(NativeAPIView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """Parse the page and result filters and query the database only after authorization.

        Current-page items and the total always come from the same run and filter scope.
        """
        workspace, run = authorized_run(request, workspace_id, run_id)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "cases")
        outcome = next(iter(enums(args, "outcome", OUTCOMES)), None)
        case_execution_id = identifier_filter(args, "caseExecutionId")
        failure_code = next(iter(enums(args, "failureCode", FAILURE_CODES)), None)
        status = next(iter(enums(args, "status", _REPORT_CASE_STATUSES)), None)
        options = CasePageOptions(
            case_execution_id=case_execution_id,
            failure_code=failure_code,
            status=status,
            diagnostics=self._diagnostics(args, failure_code),
            include_case_titles=bool(boolean_filter(args, "includeCaseTitles")),
        )
        return Response(
            RunReport(native_state(request).alias, workspace, run).case_page(page, outcome, options)
        )

    @staticmethod
    def _diagnostics(
        args: DjangoQueryArguments, failure_code: str | None
    ) -> CaseDiagnosticFilters | None:
        include_diagnostics = boolean_filter(args, "includeDiagnostics")
        kinds = enums(args, "diagnosticKinds", DIAGNOSTIC_ITEM_KINDS, multiple=True)
        codes = enums(args, "failureCodes", FAILURE_CODES, multiple=True)
        if include_diagnostics or kinds or codes:
            if (
                failure_code is not None
                or len(kinds) > len(DIAGNOSTIC_ITEM_KINDS)
                or len(codes) > len(FAILURE_CODES)
            ):
                raise Problem(400, "INVALID_FILTER", "Invalid combined report diagnostic filters")
            return CaseDiagnosticFilters(tuple(kinds), tuple(codes))
        return None


class _ReportDiagnostics(NativeAPIView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """Read a diagnostic page under the employee's current report authorization."""
        workspace, run = authorized_run(request, workspace_id, run_id)
        args = DjangoQueryArguments(request.query_params)
        kind = next(iter(enums(args, "kind", DIAGNOSTIC_KINDS)), "FAILURE")
        report = RunReport(native_state(request).alias, workspace, run)
        return Response(diagnostics_page(report, kind, Page.read(args)))


def report_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Provide employee reads for reports, cases, and diagnostic pages.

    Unified route assembly locates the corresponding view and preserves each response contract.
    """
    return {
        ("report", "GET"): _FullReport.as_view(),
        ("report-header", "GET"): _ReportHeader.as_view(),
        ("report-cases", "GET"): _ReportCases.as_view(),
        ("report-diagnostics", "GET"): _ReportDiagnostics.as_view(),
    }

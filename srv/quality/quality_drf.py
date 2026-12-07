"""Expose workspace manual testing and defect operations through native DRF."""

from collections.abc import Callable
from typing import Any

from django.http import HttpResponse
from django.utils.http import content_disposition_header
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.core.problem import Problem
from srv.core.upload_limits import ATTACHMENT_BATCH_COUNT, attachment_body_bytes
from srv.quality.defect_attachments import attachment_payload
from srv.quality.dashboard import (
    DASHBOARD_PERIODS,
    DASHBOARD_WINDOWS,
    DEFAULT_DASHBOARD_DAYS,
    quality_dashboard,
)
from srv.quality.defects import (
    DEFECT_EXECUTION_SOURCES,
    DefectFilters,
    ExecutionOptionFilters,
    create_defect,
    defect,
    defect_detail,
    list_defect_execution_options,
    list_defects,
    update_defect,
)
from srv.quality.manual_executions import (
    ManualExecutionFilters,
    assign_manual_execution,
    complete_manual_execution,
    list_manual_executions,
    manual_detail,
    manual_execution,
    record_manual_step,
)
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, enums, identifier_filter
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace


class _Assignment(RequestSerializer[Any]):
    requestId = serializers.CharField(trim_whitespace=False)
    assigneeId = serializers.CharField(required=False, trim_whitespace=False)
    title = serializers.CharField(trim_whitespace=False)
    steps = serializers.ListField(child=serializers.DictField())
    documentId = serializers.CharField(required=False, trim_whitespace=False)
    caseVersionId = serializers.CharField(required=False, trim_whitespace=False)
    retestOfId = serializers.CharField(required=False, trim_whitespace=False)


class _Revision(RequestSerializer[Any]):
    revision = serializers.IntegerField()


class _Step(_Revision):
    outcome = serializers.CharField(trim_whitespace=False)
    observation = serializers.CharField(allow_blank=True, trim_whitespace=False)


class _DefectCreate(RequestSerializer[Any]):
    requestId = serializers.CharField(trim_whitespace=False)
    title = serializers.CharField(trim_whitespace=False)
    description = serializers.CharField(trim_whitespace=False)
    issueKey = serializers.CharField(required=False, allow_blank=True, trim_whitespace=False)
    manualExecutionId = serializers.CharField(required=False, trim_whitespace=False)
    caseExecutionId = serializers.CharField(required=False, trim_whitespace=False)
    attachments = serializers.ListField(child=serializers.DictField(), required=False)


class _DefectUpdate(_Revision):
    state = serializers.CharField(required=False, trim_whitespace=False)
    issueKey = serializers.CharField(required=False, allow_blank=True, trim_whitespace=False)
    retestExecutionId = serializers.CharField(required=False, trim_whitespace=False)
    retestCaseExecutionId = serializers.CharField(required=False, trim_whitespace=False)


class QualityDashboard(NativeAPIView):
    """Expose the quality dashboard for one authorized workspace."""

    def get(self, request: Request, workspace_id: str) -> Response:
        """Compile the authorized workspace's dashboard in the current read transaction."""
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        options = DjangoQueryArguments(request.query_params)
        periods = enums(options, "period", set(DASHBOARD_PERIODS))
        days = enums(options, "days", {str(days) for days in DASHBOARD_WINDOWS})
        if periods and days:
            raise Problem(400, "INVALID_FILTER", "Choose a period or a day count")
        return Response(
            quality_dashboard(
                native_state(request).alias,
                workspace.business_id,
                int(days[0]) if days else DEFAULT_DASHBOARD_DAYS,
                period=periods[0] if periods else None,
            )
        )


class ManualExecutionCollection(NativeAPIView):
    """Authorize workspace queries and assignments of manual scenarios."""

    body_limit = 8 * 1024 * 1024

    def get(self, request: Request, workspace_id: str) -> Response:
        """Page manual test metadata with current workspace authorization."""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        return Response(
            list_manual_executions(
                native_state(request).alias,
                workspace_id,
                Page.read(args),
                ManualExecutionFilters.read(args),
            )
        )

    def post(self, request: Request, workspace_id: str) -> Response:
        """Assign one manual scenario with frozen instructions and an audit record."""
        authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        data = self.body(request, "ManualExecutionCreate", _Assignment)
        return Response(
            assign_manual_execution(
                native_state(request).alias,
                workspace_id,
                native_employee(request).business_id,
                data,
            )
        )


class ManualExecutionDetail(NativeAPIView):
    """Expose the frozen manual scenario and the observations actually recorded."""

    def get(self, request: Request, workspace_id: str, execution_id: str) -> Response:
        """Return the requested manual execution only in its verified workspace."""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        alias = native_state(request).alias
        return Response(manual_detail(alias, manual_execution(alias, workspace_id, execution_id)))


class ManualStep(NativeAPIView):
    """Accept the current assignee's step outcome and observation."""

    def put(self, request: Request, workspace_id: str, execution_id: str, number: str) -> Response:
        """Recheck assignee and revision under the installation lock when recording a step."""
        authorize_workspace(request, workspace_id, Permission.EXECUTE, write=True)
        alias = native_state(request).alias
        data = self.body(request, "ManualStepWrite", _Step)
        return Response(
            record_manual_step(
                alias,
                manual_execution(alias, workspace_id, execution_id),
                native_employee(request).business_id,
                int(number),
                data,
            )
        )


class ManualCompletion(NativeAPIView):
    """Derive a terminal manual outcome from the recorded observations."""

    def post(self, request: Request, workspace_id: str, execution_id: str) -> Response:
        """Accept explicit completion by the current assignee and lock the outcome."""
        authorize_workspace(request, workspace_id, Permission.EXECUTE, write=True)
        alias = native_state(request).alias
        data = self.body(request, "ManualExecutionComplete", _Revision)
        return Response(
            complete_manual_execution(
                alias,
                manual_execution(alias, workspace_id, execution_id),
                native_employee(request).business_id,
                data["revision"],
            )
        )


class DefectCollection(NativeAPIView):
    """Provide authorized, paged defect browsing."""

    def get(self, request: Request, workspace_id: str) -> Response:
        """Page the defect list within the current workspace."""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        return Response(
            list_defects(
                native_state(request).alias,
                workspace_id,
                Page.read(args),
                DefectFilters.read(args),
            )
        )


class DefectRegistration(NativeAPIView):
    """Register a defect with bounded evidence from a real test result."""

    body_limit = attachment_body_bytes(ATTACHMENT_BATCH_COUNT)

    def post(self, request: Request, workspace_id: str) -> Response:
        """Record the failure source without modifying its original test outcome."""
        authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        data = self.body(request, "TestDefectCreate", _DefectCreate)
        return Response(
            create_defect(
                native_state(request).alias,
                workspace_id,
                native_employee(request).business_id,
                data,
            )
        )


class DefectExecutionOptions(NativeAPIView):
    """Find eligible executions for employees who can view and edit defects in the workspace."""

    def get(self, request: Request, workspace_id: str) -> Response:
        """Page the executions eligible as a defect source or retest."""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        authorize_workspace(request, workspace_id, Permission.EDIT)
        args = DjangoQueryArguments(request.query_params)
        source = next(iter(enums(args, "source", set(DEFECT_EXECUTION_SOURCES))), None)
        defect_id = identifier_filter(args, "defectId")
        if bool(source) == bool(defect_id):
            raise Problem(400, "INVALID_FILTER", "Select either a source type or a defect")
        return Response(
            list_defect_execution_options(
                native_state(request).alias,
                workspace_id.lower(),
                Page.read(args),
                ExecutionOptionFilters(source, defect_id, identifier_filter(args, "executionId")),
            )
        )


class DefectDetail(NativeAPIView):
    """Expose scoped defect facts and record the employee's verification decision."""

    def get(self, request: Request, workspace_id: str, defect_id: str) -> Response:
        """Retrieve defect details and its verified report pointer."""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        alias = native_state(request).alias
        return Response(defect_detail(alias, defect(alias, workspace_id, defect_id)))

    def patch(self, request: Request, workspace_id: str, defect_id: str) -> Response:
        """Update triage or apply a passing retest using the current optimistic revision."""
        authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        alias = native_state(request).alias
        data = self.body(request, "TestDefectUpdate", _DefectUpdate)
        return Response(
            update_defect(
                alias,
                defect(alias, workspace_id, defect_id),
                native_employee(request).business_id,
                data,
            )
        )


class DefectAttachmentDetail(NativeAPIView):
    """Return private evidence only after checking its current workspace and defect."""

    def get(
        self, request: Request, workspace_id: str, defect_id: str, attachment_id: str
    ) -> Response:
        """Deliver the original bytes as a download with restrictive response headers."""
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        state = native_state(request)
        alias = state.alias
        row = defect(alias, workspace.business_id, defect_id)
        name, payload = attachment_payload(alias, row, attachment_id)

        async def download() -> HttpResponse:
            return HttpResponse(
                payload,
                content_type="application/octet-stream",
                headers={
                    "Content-Disposition": content_disposition_header(True, name),
                    "Cache-Control": "private, no-store",
                    "X-Content-Type-Options": "nosniff",
                    "Content-Security-Policy": "default-src 'none'; sandbox",
                },
            )

        state.after_commit = download
        return Response()


def quality_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Register quality business operations with the same employee transport policy."""
    return {
        ("manual-tests", "GET"): ManualExecutionCollection.as_view(),
        ("quality-dashboard", "GET"): QualityDashboard.as_view(),
        ("manual-tests", "POST"): ManualExecutionCollection.as_view(),
        ("manual-test", "GET"): ManualExecutionDetail.as_view(),
        ("manual-test-step", "PUT"): ManualStep.as_view(),
        ("manual-test-complete", "POST"): ManualCompletion.as_view(),
        ("test-defects", "GET"): DefectCollection.as_view(),
        ("test-defects", "POST"): DefectRegistration.as_view(),
        ("test-defect-execution-options", "GET"): DefectExecutionOptions.as_view(),
        ("test-defect", "GET"): DefectDetail.as_view(),
        ("test-defect", "PATCH"): DefectDetail.as_view(),
        ("test-defect-attachment", "GET"): DefectAttachmentDetail.as_view(),
    }

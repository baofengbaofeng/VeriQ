"""Read and write workspace execution plans in the current database.

Configuration first checks the frozen selection; revision writes and archiving reuse the
installation transaction.
"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.core.problem import Problem
from srv.execution.models import ExecutionPlanRow
from srv.execution.services.plan_commands_orm import archive_workspace_plan, write_workspace_plan
from srv.execution.services.plan_matrix_orm import preview_plan_matrix
from srv.execution.services.plan_queries_orm import (
    PlanFilters,
    MAX_PLAN_REVISION,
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
from srv.transport.pagination import (
    Page,
    argument,
    boolean_filter,
    enums,
    identifier_filter,
    text_filter,
)
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace

OVERLAP_POLICIES = ("QUEUE", "SKIP", "REJECT")


class PlanWrite(RequestSerializer[Any]):
    """The plan body contains frozen resource selection, run devices, matrix, and overlap policy.

    Updates use the current revision to decide whether overwriting is allowed.
    """

    name = serializers.CharField(trim_whitespace=False)
    suiteVersionId = serializers.CharField(trim_whitespace=False)
    environmentVersionId = serializers.CharField(trim_whitespace=False)
    browsers = serializers.ListField()
    runtimeIds = serializers.ListField()
    overlapPolicy = serializers.ChoiceField(choices=OVERLAP_POLICIES)
    maxCaseRetries = serializers.IntegerField()
    roleKeys = serializers.ListField()
    variables = serializers.DictField()
    revision = serializers.IntegerField(required=False)


class PlanArchive(RequestSerializer[Any]):
    """Plan archive accepts only the revision the employee observed.

    After the domain layer confirms a match, advance the revision and keep the historical plan
    business ID.
    """

    revision = serializers.IntegerField()


def _current_plan(request: Request, workspace_id: str, plan_id: str) -> ExecutionPlanRow:
    authorize_workspace(request, workspace_id, Permission.VIEW)
    return get_workspace_plan(native_state(request).alias, workspace_id, plan_id)


class PlanCollection(NativeAPIView):
    """The authorized workspace plan catalog searches names, revisions, overlap policy, and state in the database.

    Creation uses the same configuration validation.
    """

    def get(self, request: Request, workspace_id: str) -> Response:
        """Check workspace view permission and filter by name, archive, policy, and search.

        Return the page ordered by business ID and the match total.
        """
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "plans")
        rows, count = plan_page(
            native_state(request).alias,
            workspace_id,
            page,
            PlanFilters(
                archived=boolean_filter(args, "archived"),
                name=text_filter(args, "name"),
                suite_resource_id=identifier_filter(args, "suiteResourceId"),
                overlap_policies=enums(args, "overlapPolicy", set(OVERLAP_POLICIES)),
            ),
        )
        return Response(page.result([plan_representation(plan) for plan in rows], count))

    def post(self, request: Request, workspace_id: str) -> Response:
        """Parse the execution selection from the public plan body.

        After checking current workspace edit permission and domain references, create the new
        persistent plan.
        """
        return _save_plan(
            request, self.body(request, "ExecutionPlanWrite", PlanWrite), workspace_id
        )


class ResolvePlan(NativeAPIView):
    """Prevalidate the plan's resource versions and device selection for the given workspace.

    The edit entry receives a usable resolution result before submission.
    """

    def post(self, request: Request, workspace_id: str) -> Response:
        """Check employee permission and selection items using the actual plan write rules.

        Return the resolution state for submission, preserving the existing plan and sequence number.
        """
        return _save_plan(
            request, self.body(request, "ExecutionPlanWrite", PlanWrite), workspace_id, resolve=True
        )


class PlanDetail(NativeAPIView):
    """Handle exact plan reads, concurrent revision writes, and logical archiving by authorized workspace.

    Current plan and audit boundaries are shared.
    """

    def get(self, request: Request, workspace_id: str, plan_id: str) -> Response:
        """Check the plan-workspace correspondence and employee view permission.

        Emit the current revision, archive state, and saved execution selection.
        """
        return Response(plan_representation(_current_plan(request, workspace_id, plan_id)))

    def put(self, request: Request, workspace_id: str, plan_id: str) -> Response:
        """Bind the save body to the current workspace plan ID.

        Recheck the required revision, frozen resource selection, and device eligibility in the
        request.
        """
        return _save_plan(
            request, self.body(request, "ExecutionPlanWrite", PlanWrite), workspace_id, plan_id
        )

    def delete(self, request: Request, workspace_id: str, plan_id: str) -> Response:
        """Require the current plan revision and workspace edit permission.

        Register the logical archive, advance the revision, and record the business audit in the same
        transaction.
        """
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


class PlanMatrixPreview(NativeAPIView):
    """Read the current plan's frozen matrix for the employee who may dispatch it."""

    def get(self, request: Request, workspace_id: str, plan_id: str) -> Response:
        """Authorize workspace viewing before previewing the execution plan matrix."""
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        if argument(args, "q") is not None:
            raise Problem(400, "INVALID_FILTER", "Matrix pagination uses page and size")
        revision = argument(args, "revision")
        if (
            revision is None
            or len(revision) > 10
            or not revision.isascii()
            or not revision.isdecimal()
            or not 1 <= int(revision) <= MAX_PLAN_REVISION
        ):
            raise Problem(400, "INVALID_REVISION", "A positive plan revision is required")
        return Response(
            preview_plan_matrix(
                native_state(request).alias,
                native_employee(request).business_id,
                workspace,
                plan_id,
                int(revision),
                Page.read(args, "matrix"),
            )
        )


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
    """Assemble plan catalog, creation, resolution, and detail read/write as published methods.

    Each route reuses the same workspace boundary.
    """
    collection, detail = PlanCollection.as_view(), PlanDetail.as_view()
    return {
        ("execution-plans", "GET"): collection,
        ("execution-plans", "POST"): collection,
        ("resolve-plan", "POST"): ResolvePlan.as_view(),
        ("execution-plan", "GET"): detail,
        ("execution-plan", "PUT"): detail,
        ("execution-plan", "DELETE"): detail,
        ("plan-matrix-preview", "GET"): PlanMatrixPreview.as_view(),
    }

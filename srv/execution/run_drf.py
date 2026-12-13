"""Workspace run catalog and details support current employee sessions and restricted plan credentials.

Authorization and frozen device eligibility precede data projection.
"""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.core.problem import Problem
from srv.execution.native_run_access import ExecutionRunView, authorized_run
from srv.execution.services.run_access_orm import ExecutionBearer
from srv.execution.services.run_queries_orm import RunFilters, list_workspace_runs
from srv.execution.services.runs import (
    OUTCOMES,
    RUN_ORDERS,
    RUN_SOURCE_LABELS,
    RUN_STATE_LABELS,
    run_representation,
)
from srv.transport.native_control import (
    DjangoQueryArguments,
    native_state,
)
from srv.transport.pagination import Page, enums, instant_filter
from srv.workspaces.native_access import authorize_workspace


class _Runs(ExecutionRunView):
    def get(self, request: Request, workspace_id: str) -> Response:
        """Verify the visible run scope by workspace and current principal.

        Execute conditional search and counting in the database, returning the target page in stable
        order.
        """
        if isinstance(request.user, ExecutionBearer):
            raise Problem(403, "PLAN_REQUIRED", "Service token cannot enumerate Workspace Runs")
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "runs")
        order = next(iter(enums(args, "order", RUN_ORDERS)), "CREATED_DESC")
        outcome = next(iter(enums(args, "outcome", OUTCOMES)), None)
        start = instant_filter(args, "from")
        end = instant_filter(args, "to")
        if start is not None and end is not None and start >= end:
            raise Problem(400, "INVALID_FILTER", "Run creation time range must be increasing")
        return Response(
            list_workspace_runs(
                native_state(request).alias,
                workspace.business_id,
                page,
                RunFilters(
                    order=order,
                    outcome=outcome,
                    sources=enums(args, "sources", set(RUN_SOURCE_LABELS), multiple=True),
                    states=enums(args, "states", set(RUN_STATE_LABELS), multiple=True),
                    outcomes=enums(args, "outcomes", OUTCOMES | {"PENDING"}, multiple=True),
                    start=start,
                    end=end,
                ),
            )
        )


class _Run(ExecutionRunView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """Recheck current authorization item by item by workspace and run ID.

        Return state, source, and existing business outcomes from the shared run projection.
        """
        _, run = authorized_run(request, workspace_id, run_id)
        return Response(run_representation(run.business_id, run))


def run_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Bind the run collection and specified-run read methods to production workspace routes.

    Shared execution-principal and permission resolution rules apply.
    """
    return {("runs", "GET"): _Runs.as_view(), ("run", "GET"): _Run.as_view()}

"""Run cancellation is scoped by current employee or plan token permission and frozen device eligibility.

Terminal summary and notification commit with the job change.
"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.execution.native_run_access import ExecutionRunView, authorized_run
from srv.execution.services.run_commands_orm import cancel_workspace_run
from srv.execution.services.runs import run_representation
from srv.transport.native_control import native_state
from srv.transport.serializers import RequestSerializer


class _CancelRequest(RequestSerializer[dict[str, Any]]):
    reason = serializers.CharField(trim_whitespace=False)


class _RunCancel(ExecutionRunView):
    def post(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """Check the run and cancellation scope before changing its state.

        Terminate a not-yet-started job or register a cancellation request for an active attempt, and
        update run state in the same transaction.
        """
        self.body(request, "CancelRequest", _CancelRequest)
        workspace, run = authorized_run(request, workspace_id, run_id, operation="cancel")
        state = native_state(request)
        cancelled = cancel_workspace_run(state.alias, state.actor, workspace, run)
        return Response(run_representation(cancelled.business_id, cancelled))


def run_cancel_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Register workspace run cancellation on the current native path.

    The entry reuses authorization and related audit boundaries for employees and restricted plan
    tokens.
    """
    return {("run-cancel", "POST"): _RunCancel.as_view()}

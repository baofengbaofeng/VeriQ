"""Device claims first pass native DRF request validation.

The shared execution transaction then rechecks the current device, candidate jobs, and available
capacity.
"""

from collections.abc import Awaitable, Callable
from typing import Any

from django.http import JsonResponse
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.config.settings import Settings
from srv.core.logging_context import current_trace
from srv.devices.native_access import require_native_device
from srv.execution.services.jobs import ClosedClaim, DeviceClaim
from srv.persistence.db import Database
from srv.resources.services.content import CHUNK_BYTES
from srv.transport.native_control import NativeMachineAPIView, native_state
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow


class _ClaimInput(RequestSerializer[Any]):
    runnerId = serializers.CharField(trim_whitespace=False)
    clientRequestId = serializers.CharField(trim_whitespace=False)
    availableSlots = serializers.IntegerField()
    capabilities = serializers.DictField()


class JobClaim(NativeMachineAPIView):
    """Claim a job with the device credential and original request ID.

    The domain transaction handles concurrent replay, old claim closure, fence, and capacity
    occupation.
    """

    body_limit = CHUNK_BYTES
    audit_aborted_request = True
    configuration: Settings | None = None
    database: Database | None = None

    def post(self, request: Request) -> Response:
        """Validate the claim body and device credential input, then run the shared domain transaction.

        When closing an old unactivated claim, return the original request ID as retryable.
        """
        body = self.body(request, "ClaimRequest", _ClaimInput)
        configuration, database = self.configuration, self.database
        assert configuration is not None and database is not None
        state = native_state(request)
        binding, _ = require_native_device(request, request.headers.get("Authorization", ""))
        workspace = WorkspaceRow.objects.using(state.alias).get(business_id=binding.workspace_id)

        def after_commit(callback: Callable[[], Awaitable[None]]) -> None:
            state.after_commit = callback

        result = DeviceClaim(
            state.alias, state.actor, configuration, database, workspace, binding, after_commit
        ).claim(body)
        if result is None:
            return Response(status=204)
        if not isinstance(result, ClosedClaim):
            return Response(result)
        trace = current_trace()
        assert trace is not None and trace.request_id is not None
        request_id = trace.request_id

        async def respond_closed() -> JsonResponse:
            return JsonResponse(
                {
                    "code": "UNACTIVATED_CLAIM_CLOSED",
                    "message": "Expired unactivated claim is closed",
                    "details": {"clientRequestId": result.client_request_id},
                    "requestId": request_id,
                },
                status=409,
            )

        state.after_commit = respond_closed
        return Response(status=409)


def claim_views(
    settings: Settings, database: Database
) -> dict[tuple[str, str], Callable[..., Response]]:
    """Register device claim on the production Runtime path.

    Deployment configuration and the shared database are injected for job-domain verification and
    commit.
    """
    return {("claim", "POST"): JobClaim.as_view(configuration=settings, database=database)}

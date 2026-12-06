"""Device stop confirmation and bounded lease reclamation enter the same domain service.

The installation lock coordinates lease, capacity, run summary, and operation receipt.
"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.devices.native_access import require_native_device
from srv.execution.maintenance_drf import MaintenanceRequest, authorize_native_maintenance
from srv.execution.services.maintenance_receipts_orm import BatchRequest
from srv.execution.services.lease_maintenance_orm import confirm_stop, reap_expired
from srv.transport.native_control import NativeMachineAPIView, native_state
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow


class _StopFacts(RequestSerializer[dict[str, Any]]):
    fencingToken = serializers.JSONField()
    processStopped = serializers.BooleanField()
    cleanupStatus = serializers.CharField(trim_whitespace=False)
    stoppedAt = serializers.CharField(trim_whitespace=False)
    processStopScope = serializers.CharField(required=False, trim_whitespace=False)


class _LeaseMaintenance(NativeMachineAPIView):
    """Connect native machine requests to the execution maintenance transaction.

    Device confirmation and service reclamation reuse the same run summary and capacity ledger
    boundaries.
    """

    config: Settings | None = None
    audit_aborted_request = True


class RuntimeStopConfirmation(_LeaseMaintenance):
    """Accept the stop fact reported by the current device.

    After rechecking the original fence and stop evidence, release or isolate the capacity held by
    the corresponding attempt.
    """

    def post(self, request: Request, attempt_id: str) -> Response:
        """Validate the stop body and the current device credential.

        Hand the attempt ID, original fence, and cleanup result to the domain service for settlement
        under the lock.
        """
        facts = self.body(request, "ReconcileRequest", _StopFacts)
        binding, _ = require_native_device(request, request.headers.get("Authorization", ""))
        state = native_state(request)
        return Response(confirm_stop(state.alias, state.actor, binding, attempt_id, facts))


class ExpiredLeaseReap(_LeaseMaintenance):
    """Run bounded reclamation only in the workspace specified by a restricted maintenance token.

    Save current batch progress and the receipt used to replay the original request.
    """

    def post(self, request: Request) -> Response:
        """Validate the explicit workspace, batch scope, and idempotency key.

        Pass authorization and the cursor to expired lease reclamation running in the same
        transaction.
        """
        data = self.body(request, "MaintenanceRequest", MaintenanceRequest)
        workspace_id = data.get("workspaceId")
        if not workspace_id:
            raise Problem(400, "WORKSPACE_REQUIRED", "Maintenance requires explicit Workspace")
        authorize_native_maintenance(request, workspace_id, "expired-leases/reap")
        key = request.headers.get("Idempotency-Key", "")
        config = self.config
        assert config is not None
        state = native_state(request)
        workspace = WorkspaceRow.objects.using(state.alias).get(business_id=workspace_id)
        return Response(
            reap_expired(
                state.alias,
                state.actor,
                config,
                workspace,
                BatchRequest(key, data["limit"], data["cursor"]),
            )
        )


def lease_maintenance_views(config: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """Bind production methods for device stop confirmation and lease reclamation.

    They use the current request's database transaction.
    """
    return {
        ("reconcile", "POST"): RuntimeStopConfirmation.as_view(),
        ("expired-leases/reap", "POST"): ExpiredLeaseReap.as_view(config=config),
    }

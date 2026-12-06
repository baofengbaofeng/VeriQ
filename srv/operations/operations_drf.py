"""The current member reads workspace operations aggregates from the same MySQL snapshot without exposing underlying.

Business payloads.
"""

from collections.abc import Callable
from datetime import datetime, timedelta
from time import monotonic
from typing import Any, cast

from django.db import OperationalError, connections
from django.db.models import Count, Q, QuerySet, Subquery, Sum
from django.db.models.functions import Now
from django.http import HttpRequest, HttpResponseBase
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.ai.models import AiGenerationRow
from srv.reports.models import (
    ArtifactDeletionRow,
    ArtifactPublicationRow,
    ArtifactRow,
    AttemptUploadRow,
)
from srv.execution.models import (
    AttemptEventRow,
    AttemptRow,
    CapacityPoolRow,
    JobRow,
    ResourceLeaseRow,
)
from srv.operations.models import InstallationRow
from srv.devices.models import RuntimeBindingRow, RuntimeRow
from srv.core.models import WorkspaceMetricRow
from srv.transport.native_control import NativeAPIView, native_state
from srv.core.clock import stamp
from srv.core.problem import Problem
from srv.workspaces.native_access import authorize_workspace

_METRICS_TIMEOUT_SECONDS = 10
_MYSQL_QUERY_TIMEOUT = 3024
_CAPACITY_DEFAULTS = {"browser": 2, "compile": 1, "cleanup": 1}


def _state_counts(query: QuerySet[WorkspaceMetricRow], field: str) -> dict[str, int]:
    """Count the states present in a query already limited to the current workspace."""
    return dict(query.values(field).annotate(total=Count("pk")).values_list(field, "total"))


def _capacity_metrics(alias: str, workspace_id: str) -> dict[str, int]:
    """Report the workspace's lease states and configured capacity limits and usage."""
    capacity = _state_counts(
        ResourceLeaseRow.objects.using(alias).filter(workspace_id=workspace_id), "state"
    )
    keys = {kind: f"01/workspace/{workspace_id}/{kind}" for kind in _CAPACITY_DEFAULTS}
    pools = {
        key: (limit, used)
        for key, limit, used in CapacityPoolRow.objects.using(alias)
        .filter(key__in=keys.values())
        .values_list("key", "limit", "used")
    }
    for kind, default in _CAPACITY_DEFAULTS.items():
        capacity[kind + "Limit"], capacity[kind + "Used"] = pools.get(keys[kind], (default, 0))
    return capacity


def workspace_metrics(alias: str, workspace_id: str) -> dict[str, Any]:
    """Read the current workspace operational counts and queue health."""
    current = cast(
        datetime,
        InstallationRow.objects.using(alias)
        .annotate(observed=Now())
        .values_list("observed", flat=True)
        .get(singleton_key=1),
    )

    def scoped[M: WorkspaceMetricRow](model: type[M]) -> QuerySet[M]:
        return model.objects.using(alias).filter(workspace_id=workspace_id)

    retained = scoped(AttemptRow).filter(
        Q(facts__metadataExpiredAt__isnull=True)
        | Q(facts__metadataExpiredAt=None)
        | Q(facts__metadataExpiredAt="")
    )
    events = (
        scoped(AttemptEventRow)
        .filter(attempt_id__in=Subquery(retained.values("business_id")))
        .count()
    )
    accepted = int(retained.aggregate(total=Sum("last_sequence", default=0))["total"])
    running = scoped(AttemptRow).exclude(phase="FINISHED")
    leases = running.aggregate(
        active=Count("pk"), expired=Count("pk", filter=Q(lease_expires_at__lte=current))
    )

    bindings = RuntimeBindingRow.objects.using(alias).filter(workspace_id=workspace_id, active=True)
    heartbeat = (
        RuntimeRow.objects.using(alias)
        .filter(
            business_id__in=Subquery(bindings.values("runtime_id")),
        )
        .aggregate(
            devices=Count("pk"),
            stale=Count(
                "pk",
                filter=Q(has_last_seen_at=False)
                | Q(last_seen_at__lt=current - timedelta(seconds=30)),
            ),
        )
    )
    storage = (
        scoped(ArtifactRow)
        .filter(has_expired_at=False)
        .aggregate(
            objects=Count("pk"),
            bytes=Sum("size_bytes", default=0),
        )
    )
    model = scoped(AiGenerationRow).aggregate(
        recordedMicros=Sum("cost_micros", default=0),
        reservedMicros=Sum("reserved_micros", filter=Q(status="RUNNING"), default=0),
        unknown=Count("pk", filter=Q(has_cost_micros=False)),
    )
    jobs = scoped(JobRow)
    return {
        "workspaceId": workspace_id,
        "observedAt": stamp(current),
        "queue": _state_counts(jobs, "state"),
        "capacity": _capacity_metrics(alias, workspace_id),
        "leases": leases,
        "heartbeat": heartbeat,
        "events": {"persisted": events, "accepted": accepted, "backlog": max(0, accepted - events)},
        "cleanup": _state_counts(jobs.filter(kind="CLEANUP"), "state"),
        "storage": {
            "objects": int(storage["objects"]),
            "bytes": int(storage["bytes"]),
            "pendingDeletions": scoped(ArtifactDeletionRow).filter(has_deleted_at=False).count(),
            "pendingPublications": scoped(ArtifactPublicationRow).filter(state="PENDING").count(),
            "incompleteUploads": scoped(AttemptUploadRow)
            .filter(complete=False, has_expired_at=False)
            .count(),
        },
        "modelCost": {name: int(value) for name, value in model.items()},
    }


class WorkspaceOperations(NativeAPIView):
    """Each MySQL query uses only the remaining budget of this metrics request.

    Database timeout emits a fixed problem code.
    """

    def dispatch(self, request: HttpRequest, *args: Any, **kwargs: Any) -> HttpResponseBase:
        deadline = monotonic() + _METRICS_TIMEOUT_SECONDS

        def bounded(
            execute: Callable[..., Any], sql: str, params: Any, many: bool, context: Any
        ) -> Any:
            remaining = int((deadline - monotonic()) * 1000)
            if remaining <= 0:
                raise TimeoutError
            if sql.startswith("SELECT "):
                sql = sql.replace("SELECT ", f"SELECT /*+ MAX_EXECUTION_TIME({remaining}) */ ", 1)
            try:
                return execute(sql, params, many, context)
            except OperationalError as error:
                if error.args and error.args[0] == _MYSQL_QUERY_TIMEOUT:
                    raise TimeoutError from error
                raise

        try:
            with connections[native_state(request).alias].execute_wrapper(bounded):
                response = super().dispatch(request, *args, **kwargs)
            if monotonic() >= deadline:
                raise TimeoutError
            return response
        except TimeoutError:
            raise Problem(503, "METRICS_UNAVAILABLE", "Metrics query timed out") from None

    def get(self, request: Request, workspace_id: str) -> Response:
        """Authorize workspace administration before returning operational metrics."""
        authorize_workspace(request, workspace_id, Permission.MANAGE_WORKSPACE)
        return Response(workspace_metrics(native_state(request).alias, workspace_id))


def operations_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Register the workspace operational metrics endpoint."""
    return {("operations-metrics", "GET"): WorkspaceOperations.as_view()}

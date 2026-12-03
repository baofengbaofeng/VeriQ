"""Workspace jobs and validation receipts read current physical tables under view authorization.

The publish stage separately checks the draft revision and artifact content.
"""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.transport.native_control import NativeAPIView, native_state
from srv.resources.services.publish import receipt_dto
from srv.resources.services.validation_queries_orm import (
    get_validation_receipt,
    get_workspace_job,
    job_details,
)
from srv.workspaces.native_access import authorize_workspace


class ResourceJobDetail(NativeAPIView):
    """Query the given job and its current related attempt in the authorized workspace.

    Public diagnostics and wait reasons come from real job facts.
    """

    def get(self, request: Request, workspace_id: str, job_id: str) -> Response:
        """Read the current record by workspace and job ID.

        Return state and saved safe diagnostics; the owning job still determines the execution source.
        """
        authorize_workspace(request, workspace_id, Permission.VIEW)
        alias = native_state(request).alias
        return Response(job_details(alias, get_workspace_job(alias, workspace_id, job_id)))


class ResourceValidationReceipt(NativeAPIView):
    """Read the written historical validation receipt and compilation source.

    Saving a new draft does not change the job's original receipt identity and digest.
    """

    def get(self, request: Request, workspace_id: str, job_id: str) -> Response:
        """Check the job scope and the receipt record's workspace.

        Read persisted resource, revision, engine, and frozen source digest for later rechecks.
        """
        authorize_workspace(request, workspace_id, Permission.VIEW)
        alias = native_state(request).alias
        job = get_workspace_job(alias, workspace_id, job_id)
        return Response(receipt_dto(get_validation_receipt(alias, job)))


def resource_job_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Register job detail and validation receipt reads as separate public methods.

    Workspace authorization and historical receipt boundaries apply at the production entry points.
    """
    return {
        ("job", "GET"): ResourceJobDetail.as_view(),
        ("validation-receipt", "GET"): ResourceValidationReceipt.as_view(),
    }

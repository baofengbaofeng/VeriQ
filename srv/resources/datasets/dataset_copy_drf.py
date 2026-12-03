"""Published dataset cross-workspace catalog and copy share authorization checks.

The target must be editable and the source must allow downloading the corresponding version.
"""

from collections.abc import Callable
from typing import Any

from django.db.models import CharField, Q
from django.db.models.functions import Cast, Lower
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.resources.models import ResourceVersionRow
from srv.resources.native_drafts import create_draft_resource
from srv.resources.services.resource_queries import resource_metadata
from srv.resources.services.resource import dataset_copy_document
from srv.transport.native_control import DjangoQueryArguments, NativeAPIView, native_state
from srv.transport.pagination import Page, identifier_filter
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit


class _CopyRequest(RequestSerializer[dict[str, Any]]):
    sourceWorkspaceId = serializers.CharField(trim_whitespace=False)
    sourceDatasetVersionId = serializers.CharField(trim_whitespace=False)
    key = serializers.CharField(trim_whitespace=False)
    name = serializers.CharField(trim_whitespace=False)


def _copy_access(request: Request, workspace_id: str, source_id: str) -> WorkspaceRow:
    target = authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
    try:
        authorize_workspace(request, source_id, Permission.DOWNLOAD)
    finally:
        native_state(request).workspace = target.business_id
    return target


class DatasetCopyCatalog(NativeAPIView):
    """The dataset copy catalog projects only version IDs, resource names, and keys for the current page.

    Actual copying uses the server-stored published version.
    """

    config: Settings | None = None

    def get(self, request: Request, workspace_id: str) -> Response:
        """Confirm target edit permission and source download permission.

        Obtain a stable ordered page of published versions and return the match total within the same
        authorization scope.
        """
        args = DjangoQueryArguments(request.query_params)
        source_id = identifier_filter(args, "sourceWorkspaceId")
        if source_id is None:
            raise Problem(400, "INVALID_FILTER", "sourceWorkspaceId is required")
        _copy_access(request, workspace_id, source_id)
        state = native_state(request)
        page = Page.read(args)
        versions = ResourceVersionRow.objects.using(state.alias).filter(
            workspace_id=source_id,
            resource__workspace_id=source_id,
            resource__kind="DATASET",
        )
        if page.q:
            term = page.q.lower()
            versions = versions.alias(
                folded_key=Lower("resource__key"),
                folded_name=Lower("resource__name"),
                folded_version=Lower("business_id"),
                folded_number=Cast("version_no", CharField()),
            ).filter(
                Q(folded_key__contains=term)
                | Q(folded_name__contains=term)
                | Q(folded_version__contains=term)
                | Q(folded_number__contains=term)
            )
        total = versions.count()
        offset = (page.page - 1) * page.size
        rows = versions.order_by("resource__key", "version_no", "business_id").values_list(
            "resource_id",
            "resource__key",
            "resource__name",
            "business_id",
            "version_no",
        )
        return Response(
            page.result(
                [
                    {
                        "resourceId": rid,
                        "key": key,
                        "name": name,
                        "versionId": vid,
                        "versionNo": number,
                    }
                    for rid, key, name, vid, number in (
                        rows[offset : offset + page.size] if offset < total else ()
                    )
                ],
                total,
            )
        )

    def post(self, request: Request, workspace_id: str) -> Response:
        """Load the authorized dataset by source workspace and version ID.

        Create the target draft through resource copy rules and record source-version audit.
        """
        data = self.body(request, "DatasetCopyRequest", _CopyRequest)
        source_id = data["sourceWorkspaceId"]
        target = _copy_access(request, workspace_id, source_id)
        state = native_state(request)
        version = (
            ResourceVersionRow.objects.using(state.alias)
            .filter(
                workspace_id=source_id,
                resource__workspace_id=source_id,
                resource__kind="DATASET",
                business_id=data["sourceDatasetVersionId"],
            )
            .first()
        )
        if version is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Dataset version not found")
        resource = create_draft_resource(
            request,
            target,
            {
                "kind": "DATASET",
                "key": data["key"],
                "name": data["name"],
                "content": dataset_copy_document(version.document_json),
            },
            self.config,
            form_action="dataset.copied",
        )
        record_workspace_audit(
            request,
            target,
            "dataset.copied",
            resource.business_id,
            source_version_id=version.business_id,
        )
        return Response(resource_metadata(resource), status=201)


def dataset_copy_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """Assemble the dataset copy catalog and write operation on the same production path.

    GET queries and POST creates the target resource draft.
    """
    view = DatasetCopyCatalog.as_view(config=settings)
    return {("dataset-copies", "GET"): view, ("dataset-copies", "POST"): view}

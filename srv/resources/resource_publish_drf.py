"""Publish jointly rechecks the current draft, compilation receipt, and artifact bytes.

Version, dependency edges, latest pointer, and audit commit in the same transaction.
"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.config.settings import Settings
from srv.resources.native_drafts import (
    editable_resource,
    record_resource_form,
    workspace_resource_draft,
)
from srv.resources.services.resource_queries import resource_version_representation
from srv.resources.services.publication_orm import (
    publish_verified_resource,
    verify_resource_publication,
)
from srv.transport.native_control import NativeAPIView, native_employee, native_state
from srv.transport.serializers import RequestSerializer


class _Publish(RequestSerializer[dict[str, Any]]):
    revision = serializers.IntegerField()
    validationReceiptId = serializers.CharField(trim_whitespace=False)


class PublishResource(NativeAPIView):
    """Reverify the resource, draft, and immutable artifact under current workspace publish permission.

    After passing, register the fixed version and workspace business audit.
    """

    configuration: Settings | None = None

    def post(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """Compare the draft revision, receipt source, and compilation artifact content.

        The same transaction establishes the published version, dependency relations, and resource
        version pointer.
        """
        assert self.configuration is not None
        data = self.body(request, "PublishRequest", _Publish)
        _, resource = editable_resource(request, workspace_id, resource_id, Permission.PUBLISH)
        draft = workspace_resource_draft(request, workspace_id, resource_id)
        alias = native_state(request).alias
        employee = native_employee(request).business_id
        receipt, snapshot = verify_resource_publication(
            alias,
            self.configuration,
            employee,
            resource,
            draft,
            data["revision"],
            data["validationReceiptId"],
        )
        version, created = publish_verified_resource(
            alias, employee, resource, draft, receipt, snapshot
        )
        if created:
            record_resource_form(request, draft, "resource.published")
        return Response(resource_version_representation(version), status=201)


def resource_publish_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """Register the publish request as a native workspace resource method.

    Deployment engine settings are injected to reuse the snapshot and receipt rules from validation.
    """
    return {("publish", "POST"): PublishResource.as_view(configuration=settings)}

"""Expose authorized requirement document revisions to employee clients."""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.core.upload_limits import attachment_body_bytes
from srv.resources.services.requirement_case_links import (
    link_requirement_case,
    list_requirement_case_links,
)
from srv.resources.services.requirement_documents import (
    get_requirement_document,
    import_requirement_document,
    list_requirement_documents,
)
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace


class _RequirementImport(RequestSerializer[Any]):
    requestId = serializers.CharField(trim_whitespace=False)
    key = serializers.CharField(trim_whitespace=False)
    file = serializers.DictField()


class _RequirementCaseLink(RequestSerializer[Any]):
    caseVersionId = serializers.CharField(trim_whitespace=False)
    location = serializers.DictField()


class RequirementDocuments(NativeAPIView):
    """List revisions or import a new immutable document in the current workspace."""

    body_limit = attachment_body_bytes(1)

    def get(self, request: Request, workspace_id: str) -> Response:
        """Search and page document summaries without returning the underlying content."""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        page = Page.read(DjangoQueryArguments(request.query_params))
        return Response(list_requirement_documents(native_state(request).alias, workspace_id, page))

    def post(self, request: Request, workspace_id: str) -> Response:
        """Parse the source and save the revision and import audit in the same write transaction."""
        authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        data = self.body(request, "RequirementDocumentImport", _RequirementImport)
        return Response(
            import_requirement_document(
                native_state(request).alias,
                workspace_id,
                native_employee(request).business_id,
                data,
            )
        )


class RequirementDocumentDetail(NativeAPIView):
    """Read the exact evidence revision for an authorized workspace member."""

    def get(self, request: Request, workspace_id: str, document_id: str) -> Response:
        """Return the revision together with its source-located snippets."""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        return Response(
            get_requirement_document(native_state(request).alias, workspace_id, document_id)
        )


class RequirementCaseLinks(NativeAPIView):
    """Expose case links and whether earlier associations still match this revision."""

    def get(self, request: Request, workspace_id: str, document_id: str) -> Response:
        """Read a page of case links with the change status for the selected requirement revision."""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        page = Page.read(DjangoQueryArguments(request.query_params))
        return Response(
            list_requirement_case_links(
                native_state(request).alias, workspace_id, document_id, page
            )
        )

    def post(self, request: Request, workspace_id: str, document_id: str) -> Response:
        """Store a verified source and case association under the current write authorization."""
        authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        data = self.body(request, "RequirementCaseLinkWrite", _RequirementCaseLink)
        return Response(
            link_requirement_case(
                native_state(request).alias,
                workspace_id,
                native_employee(request).business_id,
                document_id,
                data,
            )
        )


def requirement_document_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Register the employee requirement import, list, and detail entry points."""
    return {
        ("requirement-documents", "GET"): RequirementDocuments.as_view(),
        ("requirement-documents", "POST"): RequirementDocuments.as_view(),
        ("requirement-document", "GET"): RequirementDocumentDetail.as_view(),
        ("requirement-case-links", "GET"): RequirementCaseLinks.as_view(),
        ("requirement-case-links", "POST"): RequirementCaseLinks.as_view(),
    }

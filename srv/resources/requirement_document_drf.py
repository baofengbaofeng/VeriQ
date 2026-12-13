"""Expose authorized requirement document revisions to employee clients."""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.oauth import OAuthVerifier
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.resources.models import RequirementAttachmentRow
from srv.transport.attachment_download import AttachmentDownloadView
from srv.core.upload_limits import ATTACHMENT_BATCH_COUNT, attachment_body_bytes
from srv.resources.services.requirement_case_links import (
    link_requirement_case,
    list_requirement_case_links,
    unlink_requirement_case,
)
from srv.resources.services.requirement_parsing_store import (
    MarkdownEdit,
    retry_parsing,
    save_manual,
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
from srv.transport.pagination import (
    Page,
    boolean_filter,
    enums,
    identifier_filter,
    identifiers_filter,
)
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace


class _RequirementImport(RequestSerializer[Any]):
    requestId = serializers.CharField(trim_whitespace=False)
    key = serializers.CharField(trim_whitespace=False)
    title = serializers.CharField(required=False, max_length=200)
    file = serializers.DictField(required=False)
    files = serializers.ListField(
        child=serializers.DictField(),
        min_length=1,
        max_length=ATTACHMENT_BATCH_COUNT,
        required=False,
    )


class _MarkdownUpdate(RequestSerializer[Any]):
    markdown = serializers.CharField(max_length=65536, trim_whitespace=False)
    expectedRevision = serializers.IntegerField(min_value=0, max_value=2147483647)


class _RequirementCaseLink(RequestSerializer[Any]):
    caseVersionId = serializers.CharField(trim_whitespace=False)
    location = serializers.DictField()


class RequirementDocuments(NativeAPIView):
    """List revisions or import a new immutable document in the current workspace."""

    configuration: Settings | None = None
    body_limit = attachment_body_bytes(ATTACHMENT_BATCH_COUNT)

    def get(self, request: Request, workspace_id: str) -> Response:
        """Search and page document summaries without returning the underlying content."""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        query = DjangoQueryArguments(request.query_params)
        return Response(
            list_requirement_documents(
                native_state(request).alias,
                workspace_id,
                Page.read(query, "requirements"),
                parsed_only=bool(boolean_filter(query, "parsedOnly")),
                parse_statuses=tuple(
                    enums(query, "parseStatuses", {"PENDING", "PARSED", "FAILED"}, multiple=True)
                ),
                submitter_ids=identifiers_filter(query, "submitterIds"),
            )
        )

    def post(self, request: Request, workspace_id: str) -> Response:
        """Parse the source and save the revision and import audit in the same write transaction."""
        authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        data = self.body(request, "RequirementDocumentImport", _RequirementImport)
        assert self.configuration is not None
        return Response(
            import_requirement_document(
                native_state(request).alias,
                self.configuration,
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
            get_requirement_document(
                native_state(request).alias,
                workspace_id,
                document_id,
                originals=True,
                allow_pending=True,
            )
        )

    def patch(self, request: Request, workspace_id: str, document_id: str) -> Response:
        """Save the employee's version without replacing the automatic source."""
        authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        data = self.body(request, "RequirementMarkdownUpdate", _MarkdownUpdate)
        alias = native_state(request).alias
        detail = get_requirement_document(alias, workspace_id, document_id, allow_pending=True)
        save_manual(
            alias,
            workspace_id,
            document_id,
            native_employee(request).business_id,
            MarkdownEdit(
                data["expectedRevision"],
                data["markdown"],
                legacy_text=detail.get("automaticMarkdown"),
            ),
        )
        return Response(
            get_requirement_document(
                alias, workspace_id, document_id, originals=True, allow_pending=True
            )
        )


class RequirementParsingRetry(NativeAPIView):
    """Queue a new parsing attempt for an authorized, failed revision."""

    def post(self, request: Request, workspace_id: str, document_id: str) -> Response:
        """Retry parsing and return the updated state of this revision."""
        authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        self.body(request, "RequirementParsingRetry", RequestSerializer)
        alias = native_state(request).alias
        retry_parsing(alias, workspace_id, document_id, native_employee(request).business_id)
        return Response(
            get_requirement_document(
                alias, workspace_id, document_id, originals=True, allow_pending=True
            )
        )


class RequirementCaseLinks(NativeAPIView):
    """Expose case links and whether earlier associations still match this revision."""

    def get(self, request: Request, workspace_id: str, document_id: str) -> Response:
        """Read a page of case links with the change status for the selected requirement revision."""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        page = Page.read(DjangoQueryArguments(request.query_params), "links")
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


class RequirementCaseLinkDetail(NativeAPIView):
    """Remove a single relationship from its owning revision."""

    def delete(
        self, request: Request, workspace_id: str, document_id: str, link_id: str
    ) -> Response:
        """Unlink the exact case link after verifying edit access."""
        authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        self.require_no_body(request)
        unlink_requirement_case(
            native_state(request).alias,
            workspace_id,
            native_employee(request).business_id,
            document_id,
            link_id,
        )
        return Response({})


class RequirementOriginalDownload(AttachmentDownloadView):
    """Download the original bytes of the exact imported requirement revision."""

    def get(self, request: Request, workspace_id: str, document_id: str) -> Response:
        """Scope every lookup to the authorized workspace and immutable document ID."""

        def lookup() -> RequirementAttachmentRow:
            workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
            attachment_id = identifier_filter(
                DjangoQueryArguments(request.query_params), "attachmentId"
            )
            originals = RequirementAttachmentRow.objects.using(native_state(request).alias).filter(
                document__business_id=document_id.lower(),
                document__workspace_id=workspace.business_id,
                document__deleted=False,
                deleted=False,
            )
            # Single-file revisions retain their document ID as the original's ID.
            row = originals.filter(business_id=(attachment_id or document_id).lower()).first()
            if row is None and attachment_id is None and originals.exists():
                raise Problem(422, "ATTACHMENT_ID_REQUIRED", "Select an original file to download")
            if row is None:
                raise Problem(
                    404, "REQUIREMENT_ORIGINAL_NOT_FOUND", "Requirement original not found"
                )
            return row

        return self.download(request, lookup)


def requirement_document_views(
    settings: Settings, verifier: OAuthVerifier | None
) -> dict[tuple[str, str], Callable[..., Response]]:
    """Register the employee requirement import, list, and detail entry points."""
    return {
        ("requirement-documents", "GET"): RequirementDocuments.as_view(),
        ("requirement-documents", "POST"): RequirementDocuments.as_view(configuration=settings),
        ("requirement-original", "GET"): RequirementOriginalDownload.as_view(
            configuration=settings, oauth_verifier=verifier
        ),
        ("requirement-document", "GET"): RequirementDocumentDetail.as_view(),
        ("requirement-document", "PATCH"): RequirementDocumentDetail.as_view(),
        ("requirement-parse-retry", "POST"): RequirementParsingRetry.as_view(),
        ("requirement-case-link", "DELETE"): RequirementCaseLinkDetail.as_view(),
        ("requirement-case-links", "GET"): RequirementCaseLinks.as_view(),
        ("requirement-case-links", "POST"): RequirementCaseLinks.as_view(),
    }

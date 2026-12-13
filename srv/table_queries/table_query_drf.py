"""Query, replace, and reclaim private temporary tables under the current workspace authorization.

A single revision lock.
"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.core.problem import Problem
from srv.resources.datasets.import_parser import DatasetSubmissionParser
from srv.resources.datasets.services.dataset_preview import preflight_dataset
from srv.table_queries import native_queries
from srv.table_queries.services.table_query import TABLE_QUERY_BODY_LIMIT
from srv.transport.native_control import DjangoQueryArguments, NativeAPIView
from srv.transport.pagination import Page, argument
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace


class _Preview(RequestSerializer[Any]):
    dataset = serializers.DictField()
    columns = serializers.ListField()


class _Create(RequestSerializer[Any]):
    kind = serializers.CharField()
    rows = serializers.ListField(required=False)
    draft = serializers.DictField(required=False)


class _Replace(RequestSerializer[Any]):
    revision = serializers.IntegerField()
    rows = serializers.ListField()


class _TableQueryAPIView(NativeAPIView):
    body_limit = TABLE_QUERY_BODY_LIMIT
    lock_installation_on_write = False
    # A revision-lock waiter must read the latest committed rows and quota after acquiring the lock, preventing
    # concurrent replacement state from being validated on an older snapshot.
    read_committed = True


class TableImportPreview(_TableQueryAPIView):
    """Validate the import preview for an employee who already has workspace access; preflight returns only diagnostics.

    Creates no temporary table or draft before browser confirmation.
    """

    parser_classes = [DatasetSubmissionParser]

    def post(self, request: Request, workspace_id: str) -> Response:
        """Decode candidate data and column mapping according to the public import request contract.

        Hand the full candidate to the dataset domain rules only after verifying workspace read permission.
        """
        body = self.body(request, "TableImportPreviewRequest", _Preview)
        authorize_workspace(request, workspace_id, Permission.VIEW)
        return Response(preflight_dataset(body["dataset"], body["columns"]))


class TableQueryCollection(_TableQueryAPIView):
    """Accept rows or a draft revision to create a temporary query.

    Cancel uncommitted writes when the client disconnects, avoiding incomplete queries and audit results.
    """

    cancel_uncommitted_on_disconnect = True

    def post(self, request: Request, workspace_id: str) -> Response:
        """Validate the public data shape of the create request, let the temporary-table domain enforce quota, snapshot.

        Writes, and return the committed query ID as the creation receipt.
        """
        body = self.body(request, "TableQueryCreate", _Create)
        return Response(native_queries.create_table_query(request, workspace_id, body), status=201)


class TableQueryDetail(_TableQueryAPIView):
    """Convert HTTP page numbers, filters, and revisions into temporary query operations; locking, quota.

    Data updates are uniformly managed by the owning domain to maintain transaction order.
    """

    def get(self, request: Request, workspace_id: str, query_id: str) -> Response:
        """Read the specified page after verifying the HTTP boundaries of the revision and selector parameters.

        The service checks ownership within the revision lock and returns the matching total under those conditions.
        """
        args = DjangoQueryArguments(request.query_params)
        revision = argument(args, "revision")
        if (
            revision is None
            or not revision.isascii()
            or not revision.isdecimal()
            or len(revision) > 16
            or int(revision) < 1
        ):
            raise Problem(400, "INVALID_FILTER", "A positive table revision is required")
        index = argument(args, "stepIndex")
        if index is not None and (
            not index.isascii() or not index.isdecimal() or len(index) > 6 or int(index) > 500000
        ):
            raise Problem(400, "INVALID_FILTER", "Invalid step index")
        exact = argument(args, "exactChoice")
        if exact is not None and not 1 <= len(exact) <= 65535:
            raise Problem(400, "INVALID_FILTER", "Invalid exact choice")
        page = Page.read(args, "temporary")
        filters = native_queries.TableQueryFilters(
            choice_field=argument(args, "choiceField"),
            step_index=int(index) if index is not None else None,
            exact_choice=exact,
            row_type=argument(args, "rowType"),
        )
        return Response(
            native_queries.read_table_query(
                request, workspace_id, query_id, int(revision), page, filters
            )
        )

    def put(self, request: Request, workspace_id: str, query_id: str) -> Response:
        """Validate the replace request and delegate to the domain to check the latest revision and quota.

        The success response carries the updated revision for the caller to continue reading the specified snapshot.
        """
        body = self.body(request, "TableQueryReplace", _Replace)
        return Response(native_queries.replace_table_query(request, workspace_id, query_id, body))

    def delete(self, request: Request, workspace_id: str, query_id: str) -> Response:
        """Delete the temporary table by the current employee and workspace; after the transaction commits.

        Return a successful status with no body, avoiding leaking deleted rows or other query content.
        """
        self.require_no_body(request)
        native_queries.delete_table_query(request, workspace_id, query_id)
        return Response(status=204)


def table_query_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Register import preview, query creation, and detail operations.

    With unified route mapping preserving the allowed HTTP methods and response shapes for each public path.
    """
    detail = TableQueryDetail.as_view()
    return {
        ("table-import-preview", "POST"): TableImportPreview.as_view(),
        ("table-queries", "POST"): TableQueryCollection.as_view(),
        ("table-query", "GET"): detail,
        ("table-query", "PUT"): detail,
        ("table-query", "DELETE"): detail,
    }

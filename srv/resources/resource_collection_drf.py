"""Search and filter authorized resource headers.

Compute redacted draft summaries only for the current page's specified resource kinds and project
public metadata.
"""

from collections.abc import Callable
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.resources.services.resource_queries import (
    VERSION_OPTION_KINDS,
    ResourceFilters,
    list_resources,
)
from srv.transport.native_control import DjangoQueryArguments, NativeAPIView, native_state
from srv.transport.pagination import Page, enums, text_filter
from srv.workspaces.native_access import authorize_workspace

_STATUSES = {"DRAFT", "PUBLISHED", "ARCHIVED"}


class ResourceCollection(NativeAPIView):
    """The catalog filters and counts in the same authorized view.

    Workspace and target page bound resources; dataset and element catalogs compute only summary
    fields.
    """

    def get(self, request: Request, workspace_id: str) -> Response:
        """First confirm workspace view permission.

        Filter database results by key, kind, state, and search, then add applicable draft summaries
        after fetching the page.
        """
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        filters = ResourceFilters(
            key=text_filter(args, "key", key=True),
            kinds=tuple(enums(args, "kind", VERSION_OPTION_KINDS)),
            statuses=tuple(enums(args, "status", _STATUSES)),
            excluded_kinds=tuple(enums(args, "excludeKind", VERSION_OPTION_KINDS, multiple=True)),
            excluded_statuses=tuple(enums(args, "excludeStatus", _STATUSES, multiple=True)),
        )
        return Response(
            list_resources(native_state(request).alias, workspace_id, page, filters, summaries=True)
        )


def resource_collection_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Assemble workspace resource collection read methods into the production control plane.

    The catalog view coordinates permission, search, and database paging uniformly.
    """
    return {("resources", "GET"): ResourceCollection.as_view()}

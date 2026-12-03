"""Read version options only after checking both the version and parent resource workspace.

Collections return summaries; only exact version queries read bodies.
"""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.transport.native_control import DjangoQueryArguments, NativeAPIView, native_state
from srv.transport.pagination import Page, boolean_filter, enums, identifier_filter
from srv.core.problem import Problem
from srv.resources.services.resource_queries import (
    VERSION_OPTION_KINDS,
    list_resource_version_options,
    version_option_header,
    workspace_version_options,
)
from srv.workspaces.native_access import authorize_workspace


class _VersionOptions(NativeAPIView):
    def get(self, request: Request, workspace_id: str) -> Response:
        """Filter versions by authorized workspace, resource kind, and state.

        Search and stable paging apply; when a parent resource is specified, its version summaries
        are included.
        """
        scope = workspace_id.lower()
        authorize_workspace(request, scope, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        return Response(
            list_resource_version_options(
                native_state(request).alias,
                scope,
                Page.read(args),
                kinds=tuple(enums(args, "kind", VERSION_OPTION_KINDS)),
                resource_id=identifier_filter(args, "resourceId"),
                exclude_archived=boolean_filter(args, "excludeArchived") is True,
            )
        )


class _VersionOptionDetail(NativeAPIView):
    def get(self, request: Request, workspace_id: str, version_id: str) -> Response:
        """Read the published body at an exact version ID in the same authorized workspace.

        The parent resource supplies kind, key, and display name.
        """
        scope = workspace_id.lower()
        authorize_workspace(request, scope, Permission.VIEW)
        version = (
            workspace_version_options(native_state(request).alias, scope)
            .select_related("resource")
            .filter(business_id=version_id.lower())
            .first()
        )
        if version is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        return Response(
            {
                **version_option_header(
                    version.business_id,
                    version.resource_id,
                    version.kind,
                    version.version_no,
                    version.resource.name,
                    version.resource.key,
                ),
                "content": version.document_json,
            }
        )


def version_option_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Dispatch the conditional version catalog and exact version reads to separate paths.

    The selector receives the same workspace authorization boundary and precise locating.
    """
    return {
        ("version-options", "GET"): _VersionOptions.as_view(),
        ("version-option", "GET"): _VersionOptionDetail.as_view(),
    }

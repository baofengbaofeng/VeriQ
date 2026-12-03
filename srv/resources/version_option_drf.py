"""仅在同时核对版本和父资源工作区后读取版本选项，集合返回摘要，精确版本查询才读取正文。"""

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
        """按已授权工作区、资源类型和状态筛选版本，搜索并稳定分页，指定父资源时附带其版本摘要。"""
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
        """在同一已授权工作区按精确版本编号读取当时发布正文，并由父资源补足类型、键和显示名。"""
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
    """将版本条件目录和指定版本读取分派到独立路径，向选择器提供同一工作区授权边界和精确定位。"""
    return {
        ("version-options", "GET"): _VersionOptions.as_view(),
        ("version-option", "GET"): _VersionOptionDetail.as_view(),
    }

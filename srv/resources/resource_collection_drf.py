"""对已授权的资源头执行搜索及筛选，仅为当前页的指定资源类型计算脱敏草稿摘要并投影公开元数据。"""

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
    """目录在同一授权视图筛选及计数，以工作区和目标页限定资源，数据集与元素目录只计算摘要字段。"""

    def get(self, request: Request, workspace_id: str) -> Response:
        """先确认工作区查看权，按键、类型、状态和搜索筛选数据库结果，取页后补充适用的草稿摘要。"""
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
    """将工作区资源集合的读取方法装配到生产控制面，由目录视图统一负责编排权限、搜索和数据库分页。"""
    return {("resources", "GET"): ResourceCollection.as_view()}

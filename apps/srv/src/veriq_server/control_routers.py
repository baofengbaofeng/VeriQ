"""生产工作区与其目录由 DRF 路由装配，控制面复用这些实际视图匹配现有公开操作。"""

from collections.abc import Callable
from functools import cache
from typing import Protocol, cast

from django.urls import URLPattern, path
from rest_framework.decorators import action
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.routers import SimpleRouter
from rest_framework.viewsets import ViewSetMixin
from rest_framework_nested.routers import NestedSimpleRouter

from .audit_drf import AuditCollection
from .control_schema import PublishedOperationSchema, workspace_openapi
from .workspace_drf import (
    AcceptWorkspaceInvitation,
    WorkspaceCollection,
    WorkspaceDetail,
    WorkspaceInvitationDetail,
    WorkspaceInvitations,
    WorkspaceMemberDetail,
    WorkspaceMembers,
    WorkspacePolicy,
)

_IDENTIFIER = r"[0-9a-fA-F-]{36}"


# ViewSetMixin 为每个 URL 绑定独立的显式方法，已有视图的 get 签名在组装层不会被直接访问。
class _WorkspaceRoutes(ViewSetMixin, WorkspaceCollection, WorkspaceDetail, WorkspacePolicy):  # type: ignore[misc]
    schema = PublishedOperationSchema()
    lookup_url_kwarg = "id"
    lookup_value_regex = _IDENTIFIER
    list = WorkspaceCollection.get
    create = WorkspaceCollection.post

    def retrieve(self, request: Request, id: str) -> Response:  # pylint: disable=redefined-builtin
        """读取当前成员可见的工作区详情和有效权限。"""
        return WorkspaceDetail.get(self, request, id)

    def partial_update(
        self,
        request: Request,
        id: str,  # pylint: disable=redefined-builtin
    ) -> Response:
        """通过已发布的写入契约更新可修改字段。"""
        return WorkspaceDetail.patch(self, request, id)

    def destroy(self, request: Request, id: str) -> Response:  # pylint: disable=redefined-builtin
        """将删除方法交给保留所有者判定的归档事务。"""
        return WorkspaceDetail.delete(self, request, id)

    @action(detail=True, methods=["get", "put"], url_path="role-policy")
    def role_policy(
        self,
        request: Request,
        id: str,  # pylint: disable=redefined-builtin
    ) -> Response:
        """在同一路径读取或完整更新角色许可矩阵。"""
        method = WorkspacePolicy.get if request.method == "GET" else WorkspacePolicy.put
        return method(self, request, id)


class _MemberRoutes(ViewSetMixin, WorkspaceMembers, WorkspaceMemberDetail):
    schema = PublishedOperationSchema()
    lookup_url_kwarg = "user_id"
    lookup_value_regex = _IDENTIFIER
    list = WorkspaceMembers.get
    update = WorkspaceMemberDetail.put
    destroy = WorkspaceMemberDetail.delete


class _InvitationRoutes(ViewSetMixin, WorkspaceInvitations, WorkspaceInvitationDetail):
    schema = PublishedOperationSchema()
    lookup_url_kwarg = "invitation_id"
    lookup_value_regex = _IDENTIFIER
    list = WorkspaceInvitations.get
    create = WorkspaceInvitations.post
    destroy = WorkspaceInvitationDetail.delete


class _AcceptInvitationRoutes(ViewSetMixin, AcceptWorkspaceInvitation):
    schema = PublishedOperationSchema()
    accept = AcceptWorkspaceInvitation.post


class _AuditRoutes(ViewSetMixin, AuditCollection):
    schema = PublishedOperationSchema()
    list = AuditCollection.get


class _RoutedView(Protocol):  # pylint: disable=too-few-public-methods
    actions: dict[str, str]

    def __call__(self, *args: object, **kwargs: object) -> Response: ...


@cache
def workspace_router_patterns() -> tuple[URLPattern, ...]:
    """标准路由装配主工作区，嵌套路由装配依赖其作用域的成员、邀请和审计。"""
    prefix = "api/v1/workspaces"
    root = SimpleRouter(trailing_slash=False)
    root.register(prefix, _WorkspaceRoutes, basename="workspace")
    nested = NestedSimpleRouter(root, prefix, lookup="workspace", trailing_slash=False)
    nested.register("members", _MemberRoutes, basename="workspace-member")
    nested.register("invitations", _InvitationRoutes, basename="workspace-invitation")
    nested.register("audit", _AuditRoutes, basename="workspace-audit")
    accept = path(
        "api/v1/auth/invitations/accept",
        _AcceptInvitationRoutes.as_view({"post": "accept"}),
        name="workspace-invitation-accept",
    )
    return cast(tuple[URLPattern, ...], (*root.urls, *nested.urls, accept))


@cache
def workspace_router_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """将生成视图绑定到现有操作名，并在启动时通过 drf-spectacular 校验实际方法与契约。"""
    names = {
        "workspace-list": "workspaces",
        "workspace-detail": "workspace",
        "workspace-role-policy": "role-policy",
        "workspace-member-list": "members",
        "workspace-member-detail": "member",
        "workspace-invitation-list": "invitations",
        "workspace-invitation-detail": "invitation",
        "workspace-invitation-accept": "accept-invitation",
        "workspace-audit-list": "report-audit",
    }
    patterns = workspace_router_patterns()
    workspace_openapi(patterns)
    views: dict[tuple[str, str], Callable[..., Response]] = {}
    for pattern in patterns:
        callback = cast(_RoutedView, pattern.callback)
        action_name = names[pattern.name or ""]
        for method in callback.actions.keys() - {"head", "options"}:
            views[action_name, method.upper()] = callback
    return views

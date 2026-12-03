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

from srv.operations.audit_drf import AuditCollection
from srv.config.control_schema import PublishedOperationSchema, workspace_openapi
from srv.workspaces.workspace_drf import (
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
        """以公开路径标识读取具体工作区，由原生视图复核当前成员角色并返回实际生效的权限集合。"""
        return WorkspaceDetail.get(self, request, id)

    def partial_update(
        self,
        request: Request,
        id: str,  # pylint: disable=redefined-builtin
    ) -> Response:
        """把现行工作区路径标识转交改名处理器，按已发布的请求及响应契约维持原有工作区业务键。"""
        return WorkspaceDetail.patch(self, request, id)

    def destroy(self, request: Request, id: str) -> Response:  # pylint: disable=redefined-builtin
        """将公开删除方法转交归档事务，由领域入口复核所有者权限并保留工作区标识和历史关系。"""
        return WorkspaceDetail.delete(self, request, id)

    @action(detail=True, methods=["get", "put"], url_path="role-policy")
    def role_policy(
        self,
        request: Request,
        id: str,  # pylint: disable=redefined-builtin
    ) -> Response:
        """在同一角色策略路径分派读取与完整更新，具体视图负责当前权限、版本冲突和所有者恢复能力。"""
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
    """装配主工作区和角色策略、嵌套成员与邀请及审计目录，同时注册不含工作区路径参数的邀请接纳。"""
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

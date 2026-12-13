"""Production workspaces and their directories are assembled by DRF routes.

The control plane reuses these actual views to match existing public operations.
"""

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

from srv.operations.audit_drf import AuditCollection, AuditOptions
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


# ViewSetMixin binds a separate explicit method for each URL, so existing view get signatures are
# never accessed directly at the assembly layer.
class _WorkspaceRoutes(ViewSetMixin, WorkspaceCollection, WorkspaceDetail, WorkspacePolicy):  # type: ignore[misc]
    schema = PublishedOperationSchema()
    lookup_url_kwarg = "id"
    lookup_value_regex = _IDENTIFIER
    list = WorkspaceCollection.get
    create = WorkspaceCollection.post

    # The argument name must match the identifier captured by the route.
    def retrieve(self, request: Request, id: str) -> Response:  # pylint: disable=redefined-builtin
        """Read a specific workspace by its public path ID.

        The native view rechecks the current member role and returns the actually effective
        permission set.
        """
        return WorkspaceDetail.get(self, request, id)

    def partial_update(
        self,
        request: Request,
        # The argument name must match the identifier captured by the route.
        id: str,  # pylint: disable=redefined-builtin
    ) -> Response:
        """Pass the current workspace path ID to the rename handler.

        The original workspace business key is preserved per the published request and response
        contract.
        """
        return WorkspaceDetail.patch(self, request, id)

    # The argument name must match the identifier captured by the route.
    def destroy(self, request: Request, id: str) -> Response:  # pylint: disable=redefined-builtin
        """Pass the public delete method to the archive transaction.

        The domain entry point rechecks owner permission and preserves the workspace ID and
        historical relations.
        """
        return WorkspaceDetail.delete(self, request, id)

    @action(detail=True, methods=["get", "put"], url_path="role-policy")
    def role_policy(
        self,
        request: Request,
        # The argument name must match the identifier captured by the route.
        id: str,  # pylint: disable=redefined-builtin
    ) -> Response:
        """Dispatch reads and full updates on the same role-policy path.

        The concrete view handles current permission, version conflicts, and owner recovery
        capabilities.
        """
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


class _AuditRoutes(ViewSetMixin, AuditCollection, AuditOptions):
    schema = PublishedOperationSchema()
    list = AuditCollection.get

    @action(detail=False, methods=["get"], url_path="options")
    def options_list(self, request: Request, workspace_id: str) -> Response:
        """Return audit filter options within the selected workspace."""
        return AuditOptions.get(self, request, workspace_id)


# Expose only the dispatch operation required by the control router.
class _RoutedView(Protocol):  # pylint: disable=too-few-public-methods
    actions: dict[str, str]

    def __call__(self, *args: object, **kwargs: object) -> Response: ...


@cache
def workspace_router_patterns() -> tuple[URLPattern, ...]:
    """Assemble the main workspace and role policy, nested members and invitations, and audit.

    It also registers invitation acceptance without a workspace path parameter.
    """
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
    """Bind generated views to existing operation names.

    At startup, drf-spectacular validates the actual methods against the contract.
    """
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
        "workspace-audit-options-list": "report-audit-options",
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

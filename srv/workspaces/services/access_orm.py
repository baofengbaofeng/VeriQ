"""Centrally implement queries for active workspace members and role policies.

Lists, single-item authorization, and notification projections share the same authorization facts.
"""

from django.db.models import (
    F,
    Func,
    IntegerField,
    OuterRef,
    Q,
    QuerySet,
    Subquery,
    TextField,
    Value,
)
from django.db.models.functions import Lower

from srv.accounts.auth.authorization import Actor, Authorization, Permission, WorkspaceScope
from srv.accounts.auth.role_policy import DEFAULTS, RolePolicy
from srv.core.problem import Problem
from srv.operations.audit_context import bind_audit_workspace
from srv.transport.pagination import Page
from srv.workspaces.models import MemberRow, ServiceAccountRow, ServiceTokenRow, WorkspaceRow


def active_token_account(alias: str, token: ServiceTokenRow | None) -> ServiceAccountRow | None:
    """Read the enabled service account bound to the caller's purpose-checked token."""
    if token is None:
        return None
    return (
        ServiceAccountRow.objects.using(alias)
        .filter(business_id=token.service_account_id, disabled=False)
        .first()
    )


def active_memberships(
    alias: str, user_id: str | OuterRef, workspace_id: str | OuterRef
) -> QuerySet[MemberRow]:
    """Limit an employee and active membership state to the given workspace, supporting outer row references.

    Catalogs and notifications use the same subquery to establish scope.
    """
    return MemberRow.objects.using(alias).filter(
        user_id=user_id, workspace_id=workspace_id, status="ACTIVE"
    )


def member_workspaces(alias: str, user_id: str) -> QuerySet[WorkspaceRow]:
    """Inject the role from the employee's current active membership into the workspace query.

    The known scope is preserved before counting, searching, and stable paging.
    """
    active = active_memberships(alias, user_id, OuterRef("business_id"))
    return (
        WorkspaceRow.objects.using(alias)
        .annotate(member_role=Subquery(active.values("role")[:1]))
        .filter(member_role__isnull=False)
    )


def visible_workspaces(alias: str, user_id: str) -> QuerySet[WorkspaceRow]:
    """Further limit records to those with workspace view permission from active membership.

    Public lists count and query over the same scope.
    """
    includes_view, has_role = view_policy_sql("role_policy", "member_role")
    return member_workspaces(alias, user_id).alias(includes_view=includes_view).filter(has_role)


def search_workspaces(query: QuerySet[WorkspaceRow], term: str) -> QuerySet[WorkspaceRow]:
    """Match workspace keys and display names by case-insensitive literal substring.

    The outer query's employee authorization scope and other filters are preserved.
    """
    return query.alias(folded_key=Lower("key"), folded_name=Lower("name")).filter(
        Q(folded_key__contains=term.lower()) | Q(folded_name__contains=term.lower())
    )


def workspace_page(query: QuerySet[WorkspaceRow], page: Page) -> tuple[list[WorkspaceRow], int]:
    """Count matches for the scoped directory and fetch the requested page directly.

    Results sort stably by key and business ID, and an out-of-range page queries no records.
    """
    count = query.count()
    offset = (page.page - 1) * page.size
    return (
        list(query.order_by("key", "business_id")[offset : offset + page.size])
        if offset < count
        else []
    ), count


def workspace_actor(user_id: str, workspace: WorkspaceRow) -> Actor:
    """Build the authorization subject from the confirmed employee role and persisted workspace policy.

    Later permission queries use the role's effective capabilities directly.
    """
    return Actor(
        user_id,
        workspace.business_id,
        workspace.member_role,
        permissions=RolePolicy.load(workspace.role_policy).grants(workspace.member_role),
    )


def authorize_workspace_member(
    alias: str,
    employee_id: str,
    workspace_id: str,
    permission: Permission = Permission.VIEW,
    *,
    write: bool = False,
) -> WorkspaceRow:
    """Check the current member and register the attributable audit space in the caller's transaction.

    The specified permission is then validated, rejecting unrelated workspaces.
    """
    workspace = member_workspaces(alias, employee_id).filter(business_id=workspace_id).first()
    if workspace is None:
        raise Problem(403, "WORKSPACE_FORBIDDEN", "Workspace permission required")
    bind_audit_workspace(workspace.business_id)
    Authorization.require(
        workspace_actor(employee_id, workspace), WorkspaceScope(workspace.business_id), permission
    )
    if write and workspace.archived:
        raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")
    return workspace


def view_policy_sql(policy_field: str, role_field: str) -> tuple[Func, Q]:
    """Generate the database condition for roles with view permission for paging and notifications.

    An empty policy falls back to the built-in default view permission.
    """
    assignments = Func(
        F(policy_field),
        Func(Value("$.roles."), F(role_field), function="CONCAT", output_field=TextField()),
        function="JSON_EXTRACT",
        output_field=TextField(),
    )
    includes_view = Func(
        assignments,
        Func(Value(str(Permission.VIEW)), function="JSON_QUOTE", output_field=TextField()),
        function="JSON_CONTAINS",
        output_field=IntegerField(),
    )
    roles = [role for role, grants in DEFAULTS.items() if Permission.VIEW in grants]
    return includes_view, Q(**{policy_field: {}, f"{role_field}__in": roles}) | Q(includes_view=1)

"""集中实现现行工作区有效成员和角色策略的查询，列表、单项鉴权和通知投影共享相同的授权事实。"""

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
from srv.workspaces.models import MemberRow, WorkspaceRow


def active_memberships(
    alias: str, user_id: str | OuterRef, workspace_id: str | OuterRef
) -> QuerySet[MemberRow]:
    """在给定工作区限定员工与有效成员状态，支持外层行引用，供目录与通知用同一子查询建立范围。"""
    return MemberRow.objects.using(alias).filter(
        user_id=user_id, workspace_id=workspace_id, status="ACTIVE"
    )


def member_workspaces(alias: str, user_id: str) -> QuerySet[WorkspaceRow]:
    """从员工当前有效成员关系注入角色并限定工作区查询，在计数、搜索和稳定取页前保留已知范围。"""
    active = active_memberships(alias, user_id, OuterRef("business_id"))
    return (
        WorkspaceRow.objects.using(alias)
        .annotate(member_role=Subquery(active.values("role")[:1]))
        .filter(member_role__isnull=False)
    )


def visible_workspaces(alias: str, user_id: str) -> QuerySet[WorkspaceRow]:
    """从当前有效成员关系进一步限定具备工作区查看权限的记录，供公开列表按相同范围计数和查询。"""
    includes_view, has_role = view_policy_sql("role_policy", "member_role")
    return member_workspaces(alias, user_id).alias(includes_view=includes_view).filter(has_role)


def search_workspaces(query: QuerySet[WorkspaceRow], term: str) -> QuerySet[WorkspaceRow]:
    """按不区分大小写的字面子串匹配工作区键和展示名称，保留外层查询的员工授权范围与其他筛选。"""
    return query.alias(folded_key=Lower("key"), folded_name=Lower("name")).filter(
        Q(folded_key__contains=term.lower()) | Q(folded_name__contains=term.lower())
    )


def workspace_page(query: QuerySet[WorkspaceRow], page: Page) -> tuple[list[WorkspaceRow], int]:
    """为已限定范围的目录计算匹配数，按键和业务编号稳定排序并直接取指定页，越界时不再查询记录。"""
    count = query.count()
    offset = (page.page - 1) * page.size
    return (
        list(query.order_by("key", "business_id")[offset : offset + page.size])
        if offset < count
        else []
    ), count


def workspace_actor(user_id: str, workspace: WorkspaceRow) -> Actor:
    """结合已确认的员工角色与持久化工作区策略构造授权主体，后续权限查询直接使用该角色的有效能力。"""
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
    """在调用方事务内核对当前成员并登记可归属的审计空间，随后校验指定权限，拒绝无关工作区。"""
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
    """为分页与通知生成当前角色具备查看权限的数据库条件，空策略按内置默认查看权限计算。"""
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

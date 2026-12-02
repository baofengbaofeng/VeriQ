"""生产工作区的原生 DRF 入口使用已发布的标识、角色矩阵和审计表。"""

from datetime import timedelta
from secrets import token_urlsafe
from typing import Any
from uuid import uuid4

from django.db.models import (
    Case,
    CharField,
    F,
    Func,
    IntegerField,
    OuterRef,
    Q,
    QuerySet,
    Subquery,
    TextField,
    Value,
    When,
)
from django.db.models.functions import Cast, Lower, Now
from django_filters import rest_framework as filters  # type: ignore[import-untyped]
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Actor, Authorization, Permission, WorkspaceScope
from .auth.role_policy import ROLES, RolePolicy
from .contracts import validate_schema
from .control_orm import (
    AgentTurnRow,
    AuditRow,
    EmployeePasswordRow,
    EmployeeRow,
    FormReceiptRow,
    InboxRow,
    InvitationRow,
    MemberRow,
    NotificationEventRow,
    NotificationRow,
    WorkspaceRow,
)
from .employee_orm import create_employee, employee_payload
from .native_control import (
    DjangoQueryArguments,
    EmployeeAuthentication,
    NativeAPIView,
    native_employee,
    native_state,
)
from .notification_write_orm import publish_immediate_notification
from .pagination import Page, boolean_filter, enums, identifier_filter, text_filter
from .service import Problem, digest, now, stamp
from .services.agent_form_receipts import FORM_ORIGIN_HEADER


class WorkspaceFilter(filters.FilterSet):  # type: ignore[misc]
    """搜索和结构化过滤在已授权的查询集上执行，直接取页前保留完整的匹配总数。"""

    q = filters.CharFilter(method="search")
    key = filters.CharFilter(field_name="key")
    role = filters.CharFilter(method="roles")
    archived = filters.BooleanFilter()
    exclude = filters.CharFilter(field_name="business_id", exclude=True)

    def search(self, queryset: Any, name: str, value: str) -> Any:
        return queryset.alias(folded_key=Lower("key"), folded_name=Lower("name")).filter(
            Q(folded_key__contains=value.lower()) | Q(folded_name__contains=value.lower())
        )

    def roles(self, queryset: Any, name: str, value: str) -> Any:
        return queryset.filter(member_role__in=value.split(","))


class WorkspaceRepresentation(serializers.BaseSerializer[WorkspaceRow]):
    """保持 Web、桌面和当前开放契约的字段名、时间精度及可用权限表示。"""

    def to_representation(self, row: WorkspaceRow) -> dict[str, Any]:
        return {
            "id": row.business_id,
            "key": row.key,
            "name": row.name,
            "role": row.member_role,
            "permissions": sorted(RolePolicy.load(row.role_policy).grants(row.member_role)),
            "archived": row.archived,
            "createdAt": stamp(row.created_at),
        }


class WorkspaceRename(serializers.Serializer[Any]):
    """保留契约校验后的键和值，提交时不隐式修剪名称或改写业务键。"""

    name = serializers.CharField(max_length=160, trim_whitespace=False, allow_blank=True)


class WorkspaceCreate(WorkspaceRename):
    """创建和改名沿用同一显示名规则，创建时额外接收不可变的工作区业务键。"""

    key = serializers.CharField(max_length=160, trim_whitespace=False)


class WorkspaceRolePolicy(serializers.Serializer[Any]):
    """版本用于乐观并发控制，角色与权限组合由共享授权策略验证。"""

    version = serializers.IntegerField()
    roles = serializers.DictField()


class WorkspaceMemberChange(serializers.Serializer[Any]):
    role = serializers.ChoiceField(choices=ROLES)
    status = serializers.ChoiceField(choices=("ACTIVE", "DISABLED"))


class InvitationWrite(serializers.Serializer[Any]):
    email = serializers.CharField(trim_whitespace=False)
    role = serializers.ChoiceField(choices=ROLES[1:])
    sendEmail = serializers.BooleanField(default=False)


class InvitationAccept(serializers.Serializer[Any]):
    token = serializers.CharField(trim_whitespace=False)
    password = serializers.CharField(trim_whitespace=False, required=False)
    displayName = serializers.CharField(trim_whitespace=False, required=False)


def record_workspace_audit(
    request: Request,
    workspace: WorkspaceRow,
    action: str,
    target_id: str | None = None,
    *,
    user_id: str | None = None,
    source_version_id: str | None = None,
) -> str:
    """让工作区领域审计与已经授权的当前写事务一同提交。"""
    state = native_state(request)
    actor = state.actor
    row = AuditRow.objects.using(state.alias).create(
        business_id=str(uuid4()),
        actor_id=user_id or native_employee(request).business_id,
        has_actor_id=True,
        workspace_id=workspace.business_id,
        has_workspace_id=True,
        target_id=target_id or workspace.business_id,
        has_target_id=True,
        source_version_id=source_version_id or "",
        has_source_version_id=source_version_id is not None,
        action=action,
        created_at=now(),
        created_by=actor,
        updated_by=actor,
    )
    return row.business_id


def _invalidate_workspace_inboxes(request: Request, workspace_id: str) -> None:
    events = NotificationEventRow.objects.using(native_state(request).alias).filter(
        workspace_id=workspace_id
    )
    _invalidate_event_inboxes(request, events)


def _invalidate_event_inboxes(request: Request, events: QuerySet[NotificationEventRow]) -> None:
    state = native_state(request)
    alias = state.alias
    audience = NotificationRow.objects.using(alias).filter(
        event_id__in=Subquery(events.values("business_id"))
    )
    InboxRow.objects.using(alias).filter(user_id__in=Subquery(audience.values("user_id"))).update(
        revision=F("revision") + 1, updated_by=state.actor
    )


def record_workspace_form_receipt(
    request: Request,
    workspace_id: str,
    action: str,
    target_id: str,
    *,
    capability: str,
    revision: int | None = None,
) -> None:
    origin = request.headers.get(FORM_ORIGIN_HEADER)
    if origin is None:
        return
    missing = Problem(404, "AGENT_FORM_NOT_FOUND", "Workspace form not found")
    if validate_schema("Id", origin):
        raise missing
    state = native_state(request)
    alias = state.alias
    source = (
        AgentTurnRow.objects.using(alias)
        .select_for_update()
        .filter(
            business_id=origin.lower(),
            status="COMPLETED",
            workspace_capability=capability,
            session__workspace_id=workspace_id,
            session__user_id=native_employee(request).business_id,
            session__archived=False,
        )
        .first()
    )
    if source is None:
        raise missing
    FormReceiptRow.objects.using(alias).create(
        business_id=str(uuid4()),
        turn_id=source.business_id,
        action=action,
        target_id=target_id,
        revision=revision or 0,
        has_revision=revision is not None,
        created_at=now(),
        created_by=state.actor,
        updated_by=state.actor,
    )


def workspace_memberships(request: Request) -> QuerySet[WorkspaceRow]:
    """查询本员工的生效成员关系，不在审计上下文绑定未经调用方授权的单一工作区。"""
    alias = native_state(request).alias
    active = MemberRow.objects.using(alias).filter(
        user_id=native_employee(request).business_id,
        workspace_id=OuterRef("business_id"),
        status="ACTIVE",
    )
    return (
        WorkspaceRow.objects.using(alias)
        .annotate(member_role=Subquery(active.values("role")[:1]))
        .filter(member_role__isnull=False)
    )


def authorize_workspace(
    request: Request, workspace_id: str, permission: Permission, *, write: bool = False
) -> WorkspaceRow:
    """在当前事务验证工作区能力并仅为确认的成员范围绑定审计。"""
    workspace = workspace_memberships(request).filter(business_id=workspace_id).first()
    if workspace is None:
        raise Problem(403, "WORKSPACE_FORBIDDEN", "Workspace permission required")
    native_state(request).workspace = workspace.business_id
    Authorization.require(
        _workspace_actor(request, workspace), WorkspaceScope(workspace.business_id), permission
    )
    if write and workspace.archived:
        raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")
    return workspace


def _workspace_actor(request: Request, workspace: WorkspaceRow) -> Actor:
    return Actor(
        native_employee(request).business_id,
        workspace.business_id,
        workspace.member_role,
        permissions=RolePolicy.load(workspace.role_policy).grants(workspace.member_role),
    )


def _require_grantable_role(actor: Actor, workspace: WorkspaceRow, role: str) -> None:
    granted = RolePolicy.load(workspace.role_policy).grants(role)
    if not actor.allows(Permission.OWNERSHIP) and any(
        not actor.allows(permission) for permission in granted
    ):
        raise Problem(
            403, "ROLE_GRANT_FORBIDDEN", "Cannot grant a role with additional permissions"
        )


def _member_representation(member: MemberRow) -> dict[str, Any]:
    return {
        "userId": member.user_id,
        "email": member.user.email,
        "displayName": member.user.display_name,
        "role": member.role,
        "status": member.status,
        "userDisabled": member.user.disabled,
    }


def _protect_last_owner(alias: str, member: MemberRow) -> None:
    if member.role != "OWNER" or member.status != "ACTIVE":
        return
    remaining = MemberRow.objects.using(alias).filter(
        workspace_id=member.workspace_id, role="OWNER", status="ACTIVE", user__disabled=False
    )
    if not remaining.exclude(user_id=member.user_id).exists():
        raise Problem(409, "LAST_OWNER", "Assign another enabled OWNER first")


def _invalidate_member_inbox(request: Request, user_id: str) -> None:
    state = native_state(request)
    InboxRow.objects.using(state.alias).filter(user_id=user_id).update(
        revision=F("revision") + 1, updated_by=state.actor
    )


def accept_invitation_membership(
    request: Request, workspace: WorkspaceRow, invitation: InvitationRow, user_id: str
) -> None:
    """调用方验证邀请和身份后，同一写事务内接纳成员、推进收件箱并记录业务审计。"""
    state = native_state(request)
    members = MemberRow.objects.using(state.alias)
    if members.filter(workspace_id=workspace.business_id, user_id=user_id).exists():
        raise Problem(409, "MEMBER_EXISTS", "Account is already a Workspace member")
    members.create(
        workspace_id=workspace.business_id,
        user_id=user_id,
        role=invitation.role,
        status="ACTIVE",
        created_by=state.actor,
        updated_by=state.actor,
    )
    invitation.consumed = True
    invitation.updated_by = state.actor
    invitation.save(update_fields=["consumed", "updated_by"])
    record_workspace_audit(
        request, workspace, "workspace.invitation_accepted", invitation.business_id, user_id=user_id
    )
    _invalidate_member_inbox(request, user_id)


def _deliver_invitation(request: Request, invitation: InvitationRow) -> None:
    alias = native_state(request).alias
    recipients = (
        EmployeeRow.objects.using(alias)
        .filter(
            email=invitation.email,
            disabled=False,
        )
        .values_list("business_id", flat=True)
    )
    publish_immediate_notification(
        request,
        invitation.workspace_id,
        "WORKSPACE_INVITED",
        invitation.business_id,
        {"actorName": native_employee(request).display_name},
        recipients,
    )


class WorkspaceCollection(NativeAPIView):
    """原生列表按当前成员资格搜索分页，创建事务统一写入工作区、所有者与业务审计。"""

    def get(self, request: Request) -> Response:
        args = DjangoQueryArguments(request.query_params)
        archived = boolean_filter(args, "archived")
        page = Page.read(args)
        roles = enums(args, "role", set(ROLES), multiple=True)
        excluded = identifier_filter(args, "excludeId")
        key = text_filter(args, "key", key=True)
        assigned = Func(
            F("role_policy"),
            Func(Value("$.roles."), F("member_role"), function="CONCAT", output_field=TextField()),
            function="JSON_EXTRACT",
            output_field=TextField(),
        )
        includes_view = Func(
            assigned,
            Func(Value(str(Permission.VIEW)), function="JSON_QUOTE", output_field=TextField()),
            function="JSON_CONTAINS",
            output_field=IntegerField(),
        )
        query = (
            workspace_memberships(request)
            .alias(includes_view=includes_view)
            .filter(Q(role_policy={}, member_role__in=ROLES) | Q(includes_view=1))
        )
        filters_data = {"q": page.q}
        if key is not None:
            filters_data["key"] = key
        if excluded is not None:
            filters_data["exclude"] = excluded
        if roles:
            filters_data["role"] = ",".join(roles)
        if archived is not None:
            filters_data["archived"] = "true" if archived else "false"
        filtered = WorkspaceFilter(data=filters_data, queryset=query).qs
        count = filtered.count()
        offset = (page.page - 1) * page.size
        rows = (
            filtered.order_by("key", "business_id")[offset : offset + page.size]
            if offset < count
            else []
        )
        representation = WorkspaceRepresentation()
        return Response(page.result([representation.to_representation(row) for row in rows], count))

    def post(self, request: Request) -> Response:
        data = self.body(request, "WorkspaceWrite", WorkspaceCreate)
        alias = native_state(request).alias
        if WorkspaceRow.objects.using(alias).filter(key=data["key"]).exists():
            raise Problem(
                409,
                "WORKSPACE_KEY_EXISTS",
                "Workspace key already exists, including archived Workspaces",
            )
        user_id = native_employee(request).business_id
        actor = "USER:" + user_id
        workspace = WorkspaceRow.objects.using(alias).create(
            business_id=str(uuid4()),
            created_at=now(),
            archived=False,
            role_policy=RolePolicy.load({}).storage(),
            created_by=actor,
            updated_by=actor,
            **data,
        )
        MemberRow.objects.using(alias).create(
            workspace_id=workspace.business_id,
            user_id=user_id,
            role="OWNER",
            status="ACTIVE",
            created_by=actor,
            updated_by=actor,
        )
        record_workspace_audit(request, workspace, "workspace.created")
        workspace.member_role = "OWNER"
        return Response(WorkspaceRepresentation(workspace).data, status=201)


class WorkspaceDetail(NativeAPIView):
    """单工作区读取依据当前角色授权，缺少成员资格时以同一错误隐藏目标是否存在。"""

    def get(self, request: Request, workspace_id: str) -> Response:
        return Response(
            WorkspaceRepresentation(
                authorize_workspace(request, workspace_id, Permission.VIEW)
            ).data
        )

    def patch(self, request: Request, workspace_id: str) -> Response:
        data = self.body(request, "WorkspaceRename", WorkspaceRename)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        if workspace.name != data["name"]:
            workspace.name = data["name"]
            workspace.updated_by = native_state(request).actor
            workspace.save(update_fields=["name", "updated_by"])
        record_workspace_audit(request, workspace, "workspace.updated")
        _invalidate_workspace_inboxes(request, workspace_id)
        return Response(WorkspaceRepresentation(workspace).data)

    def delete(self, request: Request, workspace_id: str) -> Response:
        workspace = authorize_workspace(request, workspace_id, Permission.OWNERSHIP, write=True)
        record_workspace_form_receipt(
            request,
            workspace_id,
            "workspace.archived",
            workspace_id,
            capability="WORKSPACE_ARCHIVE",
        )
        workspace.archived = True
        workspace.updated_by = native_state(request).actor
        workspace.save(update_fields=["archived", "updated_by"])
        record_workspace_audit(request, workspace, "workspace.archived")
        _invalidate_workspace_inboxes(request, workspace_id)
        return Response({})


class WorkspacePolicy(NativeAPIView):
    """向角色管理者读取当前配置与恢复所需的固定所有者权限，复用同一套授权来源。"""

    def get(self, request: Request, workspace_id: str) -> Response:
        workspace = authorize_workspace(request, workspace_id, Permission.MANAGE_ROLE_POLICY)
        return Response(RolePolicy.load(workspace.role_policy).payload())

    def put(self, request: Request, workspace_id: str) -> Response:
        data = self.body(request, "WorkspaceRolePolicyWrite", WorkspaceRolePolicy)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_ROLE_POLICY, write=True
        )
        updated = RolePolicy.load(workspace.role_policy).update(data["version"], data["roles"])
        workspace.role_policy = updated.storage()
        workspace.updated_by = native_state(request).actor
        workspace.save(update_fields=["role_policy", "updated_by"])
        record_workspace_audit(request, workspace, "workspace.role_policy_updated")
        _invalidate_workspace_inboxes(request, workspace_id)
        return Response(updated.payload())


class WorkspaceMembers(NativeAPIView):
    """在当前工作区的查询快照中读取公开成员字段，保留分页前的权限和筛选。"""

    def get(self, request: Request, workspace_id: str) -> Response:
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        members = MemberRow.objects.using(native_state(request).alias).filter(
            workspace_id=workspace_id
        )
        if (target := identifier_filter(args, "userId")) is not None:
            members = members.filter(user_id=target)
        if roles := enums(args, "role", set(ROLES), multiple=True):
            members = members.filter(role__in=roles)
        if (active := boolean_filter(args, "active")) is not None:
            members = (
                members.filter(status="ACTIVE") if active else members.exclude(status="ACTIVE")
            )
        if (disabled := boolean_filter(args, "userDisabled")) is not None:
            members = members.filter(user__disabled=disabled)
        if page.q:
            labels = {
                "OWNER": "所有者 Owner",
                "ADMIN": "管理员 Administrator",
                "EDITOR": "编辑者 Editor",
                "EXECUTOR": "执行者 Executor",
                "VIEWER": "查看者 Viewer",
            }
            role_label = Case(
                *(When(role=role, then=Value(label)) for role, label in labels.items()),
                output_field=CharField(),
            )
            term = page.q.lower()
            members = members.alias(
                folded_email=Lower(Cast("user__email", CharField())),
                folded_name=Lower(Cast("user__display_name", CharField())),
                folded_role=Lower(Cast("role", CharField())),
                folded_label=Lower(Cast(role_label, CharField())),
            ).filter(
                Q(folded_email__contains=term)
                | Q(folded_name__contains=term)
                | Q(folded_role__contains=term)
                | Q(folded_label__contains=term)
            )
        by_email = members.select_related("user").order_by("user__email", "user_id")
        total = by_email.count()
        offset = (page.page - 1) * page.size
        rows = by_email[offset : offset + page.size] if offset < total else []
        return Response(
            page.result(
                [_member_representation(row) for row in rows],
                total,
            )
        )


class WorkspaceMemberDetail(NativeAPIView):
    """变更成员身份时在安装锁内保护最后一位有效所有者并记录业务事实。"""

    def put(self, request: Request, workspace_id: str, user_id: str) -> Response:
        data = self.body(request, "MemberWrite", WorkspaceMemberChange)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_MEMBERS, write=True
        )
        actor = _workspace_actor(request, workspace)
        _require_grantable_role(actor, workspace, data["role"])
        member = self.member(request, workspace, user_id)
        if member.role == "OWNER" or data["role"] == "OWNER":
            Authorization.require(actor, WorkspaceScope(workspace_id), Permission.OWNERSHIP)
        state = native_state(request)
        if data["role"] != "OWNER" or data["status"] != "ACTIVE":
            _protect_last_owner(state.alias, member)
        if (
            data["role"] == "OWNER"
            and member.role != "OWNER"
            and (member.user.disabled or data["status"] != "ACTIVE")
        ):
            raise Problem(409, "OWNER_DISABLED", "OWNER must be an enabled active member")
        action = "workspace.member_updated"
        if (member.role, member.status) != (data["role"], data["status"]):
            record_workspace_form_receipt(
                request, workspace_id, action, user_id, capability="WORKSPACE_MEMBERS"
            )
            member.role, member.status = data["role"], data["status"]
            member.updated_by = state.actor
            member.save(update_fields=["role", "status", "updated_by"])
        record_workspace_audit(request, workspace, action, user_id)
        _invalidate_member_inbox(request, user_id)
        return Response(_member_representation(member))

    def delete(self, request: Request, workspace_id: str, user_id: str) -> Response:
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_MEMBERS, write=True
        )
        actor = _workspace_actor(request, workspace)
        if user_id == actor.user_id:
            raise Problem(
                409, "SELF_REMOVAL_FORBIDDEN", "You cannot remove yourself from this Workspace"
            )
        member = self.member(request, workspace, user_id)
        if member.role == "OWNER":
            Authorization.require(actor, WorkspaceScope(workspace_id), Permission.OWNERSHIP)
        _protect_last_owner(native_state(request).alias, member)
        action = "workspace.member_removed"
        record_workspace_form_receipt(
            request, workspace_id, action, user_id, capability="WORKSPACE_MEMBERS"
        )
        member.delete()
        record_workspace_audit(request, workspace, action, user_id)
        _invalidate_member_inbox(request, user_id)
        return Response({})

    @staticmethod
    def member(request: Request, workspace: WorkspaceRow, user_id: str) -> MemberRow:
        member = (
            MemberRow.objects.using(native_state(request).alias)
            .select_related("user")
            .filter(workspace_id=workspace.business_id, user_id=user_id)
            .first()
        )
        if member is None:
            raise Problem(404, "MEMBER_NOT_FOUND", "Workspace member not found")
        _require_grantable_role(_workspace_actor(request, workspace), workspace, member.role)
        return member


class WorkspaceInvitations(NativeAPIView):
    """仅向成员管理者公开本工作区邀请摘要，状态筛选按同一观察时刻计算。"""

    def get(self, request: Request, workspace_id: str) -> Response:
        authorize_workspace(request, workspace_id, Permission.MANAGE_MEMBERS)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        invites = (
            InvitationRow.objects.using(native_state(request).alias)
            .filter(workspace_id=workspace_id)
            .defer("token_hash")
            .annotate(
                state=Case(
                    When(revoked=True, then=Value("REVOKED")),
                    When(consumed=True, then=Value("ACCEPTED")),
                    When(expires_at__lte=now(), then=Value("EXPIRED")),
                    default=Value("PENDING"),
                    output_field=CharField(),
                )
            )
        )
        if roles := enums(args, "role", set(ROLES), multiple=True):
            invites = invites.filter(role__in=roles)
        if statuses := enums(args, "status", {"REVOKED", "ACCEPTED", "EXPIRED", "PENDING"}):
            invites = invites.filter(state__in=statuses)
        if page.q:
            invites = invites.alias(folded_email=Lower(Cast("email", CharField()))).filter(
                folded_email__contains=page.q.lower()
            )
        total = invites.count()
        offset = (page.page - 1) * page.size
        rows = (
            invites.order_by("email", "business_id")[offset : offset + page.size]
            if offset < total
            else []
        )
        return Response(
            page.result(
                [
                    {
                        "id": row.business_id,
                        "email": row.email,
                        "role": row.role,
                        "expiresAt": stamp(row.expires_at),
                        "status": row.state,
                        "createdAt": stamp(row.created_at),
                    }
                    for row in rows
                ],
                total,
            )
        )

    def post(self, request: Request, workspace_id: str) -> Response:
        data = self.body(request, "InviteRequest", InvitationWrite)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_MEMBERS, write=True
        )
        _require_grantable_role(_workspace_actor(request, workspace), workspace, data["role"])
        state = native_state(request)
        delivery = state.delivery
        if data["sendEmail"] and delivery is None:
            raise Problem(
                409, "SMTP_UNAVAILABLE", "Email delivery is not configured; use a copyable link"
            )
        token = token_urlsafe(32)
        invitation_id = str(uuid4())
        created = now()
        invitation = InvitationRow.objects.using(state.alias).create(
            business_id=invitation_id,
            workspace_id=workspace_id,
            email=data["email"].lower(),
            role=data["role"],
            token_hash=digest(token),
            expires_at=created + timedelta(days=7),
            created_at=created,
            consumed=False,
            revoked=False,
            created_by=state.actor,
            updated_by=state.actor,
        )
        action = "workspace.invited"
        record_workspace_audit(request, workspace, action, invitation_id)
        record_workspace_form_receipt(
            request, workspace_id, action, invitation_id, capability="WORKSPACE_MEMBERS"
        )
        _deliver_invitation(request, invitation)
        url = state.public_url + "/invitations/accept#token=" + token
        result = {
            "id": invitation_id,
            "expiresAt": stamp(invitation.expires_at),
            "invitationUrl": url,
            "delivery": "NOT_REQUESTED",
        }
        if data["sendEmail"] and delivery is not None:

            async def deliver() -> None:
                try:
                    await delivery.send(
                        invitation.email,
                        "VeriQ Workspace invitation",
                        "Accept your Workspace invitation: " + url,
                    )
                except Exception:
                    result["delivery"] = "FAILED"
                else:
                    result["delivery"] = "SENT"

            state.after_commit = deliver
        return Response(result, status=201)


class AcceptWorkspaceInvitation(NativeAPIView):
    """新账号通过单次邀请创建，已经注册的邮箱还须验证当前匹配会话。"""

    authentication_classes = []

    def post(self, request: Request) -> Response:
        data = self.body(request, "InvitationAcceptRequest", InvitationAccept)
        state = native_state(request)
        alias = state.alias
        invitation = (
            InvitationRow.objects.using(alias)
            .filter(
                token_hash=digest(data["token"]),
                revoked=False,
                consumed=False,
                expires_at__gt=Now(),
            )
            .first()
        )
        if invitation is None:
            raise Problem(400, "INVALID_INVITATION", "Invitation is invalid or expired")
        workspace = (
            WorkspaceRow.objects.using(alias).filter(business_id=invitation.workspace_id).first()
        )
        if workspace is None:
            raise Problem(404, "WORKSPACE_NOT_FOUND", "Workspace not found")
        if workspace.archived:
            raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")
        existing = EmployeeRow.objects.using(alias).filter(email=invitation.email).first()
        employee: EmployeeRow | EmployeePasswordRow
        if existing is not None:
            if existing.disabled:
                raise Problem(403, "USER_DISABLED", "Account is disabled")
            authenticate, _ = EmployeeAuthentication().authenticate(request)
            if authenticate.business_id != existing.business_id:
                raise Problem(
                    403, "INVITATION_IDENTITY_MISMATCH", "Sign in with the invited account"
                )
            if "password" in data or "displayName" in data:
                raise Problem(
                    400, "EXISTING_ACCOUNT", "Existing accounts accept using their current identity"
                )
            employee = existing
        else:
            if "password" not in data or "displayName" not in data:
                raise Problem(
                    400,
                    "ACCOUNT_DETAILS_REQUIRED",
                    "New accounts require display name and password",
                )
            employee = create_employee(
                alias,
                email=invitation.email,
                name=data["displayName"],
                password=data["password"],
                editor=state.actor,
            )
        user_id = employee.business_id
        accept_invitation_membership(request, workspace, invitation, user_id)
        return Response(employee_payload(employee))


class WorkspaceInvitationDetail(NativeAPIView):
    def delete(self, request: Request, workspace_id: str, invitation_id: str) -> Response:
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_MEMBERS, write=True
        )
        state = native_state(request)
        invitation = (
            InvitationRow.objects.using(state.alias)
            .filter(workspace_id=workspace_id, business_id=invitation_id)
            .first()
        )
        if invitation is None:
            raise Problem(404, "INVITATION_NOT_FOUND", "Invitation not found")
        _require_grantable_role(_workspace_actor(request, workspace), workspace, invitation.role)
        action = "workspace.invitation_revoked"
        if not invitation.revoked:
            record_workspace_form_receipt(
                request, workspace_id, action, invitation_id, capability="WORKSPACE_MEMBERS"
            )
            invitation.revoked = True
            invitation.updated_by = state.actor
            invitation.save(update_fields=["revoked", "updated_by"])
        events = NotificationEventRow.objects.using(state.alias).filter(
            workspace_id=workspace_id, kind="WORKSPACE_INVITED", subject_id=invitation_id
        )
        _invalidate_event_inboxes(request, events)
        record_workspace_audit(request, workspace, action, invitation_id)
        return Response({})

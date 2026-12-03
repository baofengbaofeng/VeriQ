"""原生工作区接口沿用公开业务编号、角色矩阵及成员关系，写入在安装事务内协调审计和业务回执。"""

from datetime import timedelta
from secrets import token_urlsafe
from typing import Any
from uuid import uuid4

from django.db.models import (
    Case,
    CharField,
    F,
    Q,
    QuerySet,
    Subquery,
    Value,
    When,
)
from django.db.models.functions import Cast, Lower, Now
from django_filters import rest_framework as filters  # type: ignore[import-untyped]
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Actor, Authorization, Permission, WorkspaceScope
from srv.accounts.auth.role_policy import ROLES, RolePolicy
from srv.accounts.employee_orm import create_employee, employee_payload
from srv.accounts.models import EmployeePasswordRow, EmployeeRow
from srv.agent.native_receipts import record_workspace_form_receipt
from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.notifications.models import InboxRow, NotificationEventRow, NotificationRow
from srv.notifications.notification_write_orm import (
    invalidate_member_inbox,
    publish_immediate_notification,
)
from srv.transport.native_control import (
    DjangoQueryArguments,
    EmployeeAuthentication,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, boolean_filter, enums, identifier_filter, text_filter
from srv.transport.serializers import RepresentationSerializer, RequestSerializer
from srv.workspaces.models import InvitationRow, MemberRow, WorkspaceRow
from srv.workspaces.native_access import (
    authorize_workspace,
    record_workspace_audit,
)
from srv.workspaces.services.access_orm import (
    search_workspaces,
    visible_workspaces,
    workspace_actor,
    workspace_page,
)
from srv.workspaces.services.invitation_orm import accept_invitation_membership


class WorkspaceFilter(filters.FilterSet):  # type: ignore[misc]
    """在已授权的工作区查询集上执行名称搜索及结构化过滤，使用同一结果范围执行计数和直接取页。"""

    q = filters.CharFilter(method="search")
    key = filters.CharFilter(field_name="key")
    role = filters.CharFilter(method="roles")
    archived = filters.BooleanFilter()
    exclude = filters.CharFilter(field_name="business_id", exclude=True)

    def search(
        self, queryset: QuerySet[WorkspaceRow], name: str, value: str
    ) -> QuerySet[WorkspaceRow]:
        """在当前员工可见的工作区查询中匹配显示名或不可变业务键，与其他筛选条件在数据库计数及取页前组合。"""
        # django-filter 提供声明的筛选字段名称，搜索条件始终由工作区名称和不可变业务键共同决定。
        del name
        return search_workspaces(queryset, value)

    def roles(self, queryset: Any, name: str, value: str) -> Any:
        """按当前员工的有效角色限定工作区结果，多个角色按并集匹配，同时保留原有归档和关键字查询条件。"""
        # 通用筛选器按照接口约定提供字段名称，角色条件固定查询当前成员的有效角色注解，再交给其余筛选。
        del name
        return queryset.filter(member_role__in=value.split(","))


class WorkspaceRepresentation(RepresentationSerializer[WorkspaceRow]):
    """对齐 Web、桌面与公开契约的工作区资料和时间精度，由当前成员角色计算实际可用权限。"""

    def to_representation(self, instance: WorkspaceRow) -> dict[str, Any]:
        return {
            "id": instance.business_id,
            "key": instance.key,
            "name": instance.name,
            "role": instance.member_role,
            "permissions": sorted(
                RolePolicy.load(instance.role_policy).grants(instance.member_role)
            ),
            "archived": instance.archived,
            "createdAt": stamp(instance.created_at),
        }


class WorkspaceRename(RequestSerializer[Any]):
    """保留改名请求通过共享契约校验后的名称，公共表示继续沿用路径解析得到的原工作区业务键。"""

    name = serializers.CharField(max_length=160, trim_whitespace=False, allow_blank=True)


class WorkspaceCreate(WorkspaceRename):
    """创建使用与改名相同的显示名规则，并额外接受创建时确定且归档后仍被保留的工作区业务键。"""

    key = serializers.CharField(max_length=160, trim_whitespace=False)


class WorkspaceRolePolicy(RequestSerializer[Any]):
    """请求携带当前策略版本及完整角色权限矩阵，领域层按共享权限目录和所有者恢复规则再次校验。"""

    version = serializers.IntegerField()
    roles = serializers.DictField()


class WorkspaceMemberChange(RequestSerializer[Any]):
    """成员写入正文明确提出角色与有效状态，实际更新由目标工作区授权和所有者保护规则共同裁决。"""

    role = serializers.ChoiceField(choices=ROLES)
    status = serializers.ChoiceField(choices=("ACTIVE", "DISABLED"))


class InvitationWrite(RequestSerializer[Any]):
    """邀请正文指定目标邮箱、角色及是否投递邮件，创建入口在当前工作区复核授予该角色的权限。"""

    email = serializers.CharField(trim_whitespace=False)
    role = serializers.ChoiceField(choices=ROLES[1:])
    sendEmail = serializers.BooleanField(default=False)


class InvitationAccept(RequestSerializer[Any]):
    """接受单次邀请须提交原始令牌，新账户还提供显示名和密码，已登记员工由当前会话确认身份。"""

    token = serializers.CharField(trim_whitespace=False)
    password = serializers.CharField(trim_whitespace=False, required=False)
    displayName = serializers.CharField(trim_whitespace=False, required=False)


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


def _deliver_invitation(request: Request, invitation: InvitationRow) -> None:
    state = native_state(request)
    recipients = (
        EmployeeRow.objects.using(state.alias)
        .filter(
            email=invitation.email,
            disabled=False,
        )
        .values_list("business_id", flat=True)
    )
    publish_immediate_notification(
        state.alias,
        state.actor,
        invitation.workspace_id,
        "WORKSPACE_INVITED",
        invitation.business_id,
        {"actorName": native_employee(request).display_name},
        recipients,
    )


class WorkspaceCollection(NativeAPIView):
    """列表按当前成员资格及有效查看权搜索分页，创建事务一起写入工作区、首位所有者与领域审计。"""

    def get(self, request: Request) -> Response:
        """先从已认证员工的有效关系及角色策略限定查看范围，再应用公开目录条件计算总数和稳定页。"""
        args = DjangoQueryArguments(request.query_params)
        archived = boolean_filter(args, "archived")
        page = Page.read(args)
        roles = enums(args, "role", set(ROLES), multiple=True)
        excluded = identifier_filter(args, "excludeId")
        key = text_filter(args, "key", key=True)
        query = visible_workspaces(
            native_state(request).alias, native_employee(request).business_id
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
        rows, count = workspace_page(filtered, page)
        representation = WorkspaceRepresentation()
        return Response(page.result([representation.to_representation(row) for row in rows], count))

    def post(self, request: Request) -> Response:
        """分配全局未占用的工作区键并写入初始角色矩阵，在同一事务登记创建者为有效所有者和关联审计。"""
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
    """按路径业务编号读取已获授权的工作区，改名需要管理权，归档由拥有恢复权的工作区所有者执行。"""

    def get(self, request: Request, workspace_id: str) -> Response:
        """从当前工作区查看授权读取详情及有效权限，现行成员可依角色策略查询已归档工作区的公开资料。"""
        return Response(
            WorkspaceRepresentation(
                authorize_workspace(request, workspace_id, Permission.VIEW)
            ).data
        )

    def patch(self, request: Request, workspace_id: str) -> Response:
        """核对工作区可写及管理权后更新显示名，登记审计并推进受影响收件箱以刷新工作区标题。"""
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
        """核对所有权后将工作区标为归档，领域审计、Agent 回执和通知可见性更新在同一事务完成。"""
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
    """角色策略管理者可读取授权配置与固定恢复权限，更新时完整提交所观察版本和各角色的能力列表。"""

    def get(self, request: Request, workspace_id: str) -> Response:
        """认证当前成员具有角色策略管理能力后返回当前版本、可分配权限、默认角色和固定恢复能力。"""
        workspace = authorize_workspace(request, workspace_id, Permission.MANAGE_ROLE_POLICY)
        return Response(RolePolicy.load(workspace.role_policy).payload())

    def put(self, request: Request, workspace_id: str) -> Response:
        """使用现行版本核对并发更新及所有者恢复能力，在写事务保存新矩阵、记录审计并刷新通知可见性。"""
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
    """工作区成员目录按当前查看授权读取公开成员字段，在同一查询视图执行筛选、排序、计数和取页。"""

    def get(self, request: Request, workspace_id: str) -> Response:
        """查询已授权工作区的成员，以角色、状态及公开身份条件筛选，按邮箱和员工编号返回稳定页。"""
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
    """在安装锁内变更现行成员角色与状态或移除关系，核对所有者保护并登记领域审计和表单回执。"""

    def put(self, request: Request, workspace_id: str, user_id: str) -> Response:
        """检查目标原角色和新角色的授予权限，对所有者状态变更加以保护，再保存角色、状态及关联审计。"""
        data = self.body(request, "MemberWrite", WorkspaceMemberChange)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_MEMBERS, write=True
        )
        actor = workspace_actor(native_employee(request).business_id, workspace)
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
        invalidate_member_inbox(native_state(request).alias, native_state(request).actor, user_id)
        return Response(_member_representation(member))

    def delete(self, request: Request, workspace_id: str, user_id: str) -> Response:
        """验证成员管理权并排除当前员工本人，保留最后一位有效所有者，事务内移除目标关系并记入审计。"""
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_MEMBERS, write=True
        )
        actor = workspace_actor(native_employee(request).business_id, workspace)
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
        invalidate_member_inbox(native_state(request).alias, native_state(request).actor, user_id)
        return Response({})

    @staticmethod
    def member(request: Request, workspace: WorkspaceRow, user_id: str) -> MemberRow:
        """按已授权工作区和目标员工编号读取成员，返回关联账号前再次核对当前调用者可管理其角色。"""
        member = (
            MemberRow.objects.using(native_state(request).alias)
            .select_related("user")
            .filter(workspace_id=workspace.business_id, user_id=user_id)
            .first()
        )
        if member is None:
            raise Problem(404, "MEMBER_NOT_FOUND", "Workspace member not found")
        _require_grantable_role(
            workspace_actor(native_employee(request).business_id, workspace), workspace, member.role
        )
        return member


class WorkspaceInvitations(NativeAPIView):
    """邀请目录和签发要求当前成员管理权限，列表在同一观察时刻区分接受、撤销、过期及待处理状态。"""

    def get(self, request: Request, workspace_id: str) -> Response:
        """先核对工作区成员管理权，再按角色、生命周期和邮箱筛选邀请，在数据库计数并返回公开资料页。"""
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
        """检查可授予角色并创建有效七天的邀请，提交后按需尝试邮寄，响应包含当前可复制的邀请链接。"""
        data = self.body(request, "InviteRequest", InvitationWrite)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_MEMBERS, write=True
        )
        _require_grantable_role(
            workspace_actor(native_employee(request).business_id, workspace),
            workspace,
            data["role"],
        )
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
    """有效单次邀请为新账号和已登记员工提供接纳路径，已有账号必须证明其会话匹配受邀邮箱。"""

    authentication_classes = []

    def post(self, request: Request) -> Response:
        """校验未撤销且有效的邀请和当前工作区，核对受邀员工或建立新账号，同一事务接纳成员关系。"""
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
        accept_invitation_membership(
            state.alias, state.actor, workspace.business_id, invitation, user_id
        )
        return Response(employee_payload(employee))


class WorkspaceInvitationDetail(NativeAPIView):
    """工作区邀请撤销按当前成员管理权及可授予的角色判断，在事务内更新邀请和相关收件箱进度。"""

    def delete(self, request: Request, workspace_id: str, invitation_id: str) -> Response:
        """以工作区和邀请编号定位目标，核对原邀请角色后撤销，在当前事务登记审计并推进相关收件箱。"""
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
        _require_grantable_role(
            workspace_actor(native_employee(request).business_id, workspace),
            workspace,
            invitation.role,
        )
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

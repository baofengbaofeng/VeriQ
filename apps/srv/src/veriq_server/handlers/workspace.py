import secrets
from datetime import timedelta
from typing import Any
from uuid import uuid4

from sqlalchemy import case
from sqlalchemy import select

from ..auth.authorization import Authorization, Permission, WorkspaceScope
from ..db import User, Workspace, WorkspaceMember, WorkspaceInvite
from ..pagination import Page, boolean_filter, enums, identifier_filter, text_filter
from ..service import Problem, audit, create_user, digest, lock_installation, now, stamp, user_dto
from ..services.agent_form_receipts import FORM_ORIGIN_HEADER, record_form_receipt
from ..services.notification_events import (
    invalidate_inbox,
    invalidate_invitation_inbox,
    invalidate_workspace_inboxes,
    record_invitation,
)
from ..services.workspace import (
    WorkspaceRepository,
    add_invited_member,
    invitation_dto,
    member_dto,
    require_open_invitation,
    workspace_dto,
)
from .base import API


class WorkspaceAPI(API):
    """工作区与成员协作入口：创建/归档、成员角色、邀请签发/接受以及可复制链接投递；负责把会话身份映射到 Workspace
    成员权限后再执行变更。WorkspaceAPI 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    async def prepare(self) -> None:
        """按 action 限制允许动词，避免对成员或邀请误用未声明的 HTTP 方法；未知 action 与方法组合直接映射
        METHOD_NOT_ALLOWED。prepare 必须坚持 Workspace 归属与成员授权，

        嵌套资源引用不得跨空间隐式放行。
        """
        await super().prepare()
        allowed = {
            "workspaces": {"GET", "POST"},
            "workspace": {"GET", "PATCH", "DELETE"},
            "members": {"GET"},
            "member": {"PUT", "DELETE"},
            "invitations": {"GET", "POST"},
            "invitation": {"DELETE"},
            "accept-invitation": {"POST"},
        }
        if self.request.method not in allowed[self.action]:
            raise Problem(405, "METHOD_NOT_ALLOWED", "Method not allowed")

    async def get(self, workspace_id: str | None = None) -> None:
        """GET 列出本人活跃成员关系、单个 Workspace，或分页成员/邀请（邀请需 MANAGE_MEMBERS）；列表查询不持安装写锁，
        仅只读会话即可完成授权。
        get 必须坚持 Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
        """
        async with self.db.page_sessions() as s:
            user, _ = await self.identity(s)
            if self.action == "workspaces":
                archived = boolean_filter(self, "archived")
                page = Page.read(self)
                query = (
                    select(Workspace, WorkspaceMember)
                    .join(WorkspaceMember)
                    .where(WorkspaceMember.user_id == user.id, WorkspaceMember.status == "ACTIVE")
                )
                roles = enums(
                    self, "role", set(Authorization.roles(Permission.VIEW)), multiple=True
                )
                if roles:
                    query = query.where(WorkspaceMember.role.in_(roles))
                excluded = identifier_filter(self, "excludeId")
                if excluded is not None:
                    query = query.where(Workspace.id != excluded)
                if (key := text_filter(self, "key", key=True)) is not None:
                    query = query.where(Workspace.key == key)
                if archived is not None:
                    query = query.where(Workspace.archived.is_(archived))
                workspaces, total = await page.rows(
                    s, query.order_by(Workspace.key, Workspace.id), Workspace.key, Workspace.name
                )
                self.respond(page.result([workspace_dto(w, m.role) for w, m in workspaces], total))
                return
            assert workspace_id is not None
            repo = WorkspaceRepository(s, WorkspaceScope(workspace_id))
            permission = (
                Permission.MANAGE_MEMBERS if self.action == "invitations" else Permission.VIEW
            )
            workspace, actor = await repo.authorize(user, permission)
            if self.action == "workspace":
                self.respond(workspace_dto(workspace, actor.role))
                return
            page = Page.read(self)
            if self.action == "members":
                query_members = (
                    select(WorkspaceMember, User)
                    .join(User)
                    .where(WorkspaceMember.workspace_id == workspace_id)
                )
                if (target_user := identifier_filter(self, "userId")) is not None:
                    query_members = query_members.where(WorkspaceMember.user_id == target_user)
                roles = enums(
                    self, "role", {"OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER"}, multiple=True
                )
                if roles:
                    query_members = query_members.where(WorkspaceMember.role.in_(roles))
                if (active := boolean_filter(self, "active")) is not None:
                    query_members = query_members.where(
                        (WorkspaceMember.status == "ACTIVE") == active
                    )
                if (disabled := boolean_filter(self, "userDisabled")) is not None:
                    query_members = query_members.where(User.disabled.is_(disabled))
                members, total = await page.rows(
                    s,
                    query_members.order_by(User.email, User.id),
                    User.email,
                    User.display_name,
                    WorkspaceMember.role,
                    case(
                        {
                            "OWNER": "所有者 Owner",
                            "ADMIN": "管理员 Administrator",
                            "EDITOR": "编辑者 Editor",
                            "EXECUTOR": "执行者 Executor",
                            "VIEWER": "查看者 Viewer",
                        },
                        value=WorkspaceMember.role,
                    ),
                )
                self.respond(page.result([member_dto(m, u) for m, u in members], total))
            else:
                query_invites = select(WorkspaceInvite).where(
                    WorkspaceInvite.workspace_id == workspace_id
                )
                if (target_user := identifier_filter(self, "userId")) is not None:
                    query_members = query_members.where(WorkspaceMember.user_id == target_user)
                roles = enums(
                    self, "role", {"OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER"}, multiple=True
                )
                if roles:
                    query_invites = query_invites.where(WorkspaceInvite.role.in_(roles))
                observed_at = now()
                statuses = enums(self, "status", {"REVOKED", "ACCEPTED", "EXPIRED", "PENDING"})
                if statuses:
                    state = case(
                        (WorkspaceInvite.revoked, "REVOKED"),
                        (WorkspaceInvite.consumed, "ACCEPTED"),
                        (WorkspaceInvite.expires_at <= observed_at, "EXPIRED"),
                        else_="PENDING",
                    )
                    query_invites = query_invites.where(state.in_(statuses))
                rows, total = await page.rows(
                    s,
                    query_invites.order_by(WorkspaceInvite.email, WorkspaceInvite.id),
                    WorkspaceInvite.email,
                )
                self.respond(page.result([invitation_dto(i, observed_at) for (i,) in rows], total))

    async def post(self, workspace_id: str | None = None) -> None:
        """POST 创建 Workspace（创建者即 OWNER）或签发七天有效邀请；可选邮件失败不撤销可复制链接；写路径一律先
        lock_installation 再解析会话身份。
        post 必须坚持 Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
        """
        if self.action == "accept-invitation":
            await self.accept_invitation()
            return
        data = self.body("WorkspaceWrite" if self.action == "workspaces" else "InviteRequest")
        result: dict[str, Any]
        async with self.db.sessions.begin() as s:
            await lock_installation(s)
            user, _ = await self.identity(s)
            if self.action == "workspaces":
                exists = (
                    await s.execute(select(Workspace.id).where(Workspace.key == data["key"]))
                ).scalar_one_or_none()
                if exists:
                    raise Problem(
                        409,
                        "WORKSPACE_KEY_EXISTS",
                        "Workspace key already exists, including archived Workspaces",
                    )
                workspace = Workspace(
                    id=str(uuid4()),
                    key=data["key"],
                    name=data["name"],
                    archived=False,
                    created_at=now(),
                )
                s.add(workspace)
                await s.flush()
                s.add(
                    WorkspaceMember(
                        workspace_id=workspace.id, user_id=user.id, role="OWNER", status="ACTIVE"
                    )
                )
                audit(s, "workspace.created", user.id, workspace.id, workspace_id=workspace.id)
                result = workspace_dto(workspace, "OWNER")
            else:
                assert workspace_id is not None
                repo = WorkspaceRepository(s, WorkspaceScope(workspace_id))
                await repo.authorize(user, Permission.MANAGE_MEMBERS, write=True)
                if data.get("sendEmail") and not self.application.settings["mail_delivery"]:
                    raise Problem(
                        409,
                        "SMTP_UNAVAILABLE",
                        "Email delivery is not configured; use a copyable link",
                    )
                token = secrets.token_urlsafe(32)
                invitation = WorkspaceInvite(
                    id=str(uuid4()),
                    workspace_id=workspace_id,
                    email=data["email"].lower(),
                    role=data["role"],
                    token_hash=digest(token),
                    expires_at=now() + timedelta(days=7),
                    created_at=now(),
                    consumed=False,
                    revoked=False,
                )
                s.add(invitation)
                audit(s, "workspace.invited", user.id, invitation.id, workspace_id=workspace_id)
                await record_form_receipt(
                    s,
                    self.request.headers.get(FORM_ORIGIN_HEADER),
                    user,
                    workspace_id,
                    action="workspace.invited",
                    target_id=invitation.id,
                    capability="WORKSPACE_MEMBERS",
                )
                await record_invitation(s, invitation, user)
                result = {
                    "id": invitation.id,
                    "expiresAt": stamp(invitation.expires_at),
                    "invitationUrl": self.config.public_url + "/invitations/accept#token=" + token,
                    "delivery": "NOT_REQUESTED",
                }
        if self.action == "invitations" and data.get("sendEmail"):
            try:
                await self.application.settings["mail_delivery"].send(
                    data["email"].lower(),
                    "VeriQ Workspace invitation",
                    "Accept your Workspace invitation: " + result["invitationUrl"],
                )
                result["delivery"] = "SENT"
            except Exception:
                # 投递适配层负责记录调用结果；邮件发送失败只标记投递状态，仍返回已创建邀请的可复制接受链接。
                result["delivery"] = "FAILED"
        self.respond(result, 201)

    async def accept_invitation(self) -> None:
        """接受邀请：校验令牌与归档态，既有账户需匹配会话，新账户要求姓名与口令；令牌只存哈希，
        明文仅出现在一次性可复制链接中。（WorkspaceAPI.accept_invitation）
        accept_invitation 必须坚持 Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
        """
        data = self.body("InvitationAcceptRequest")
        async with self.db.sessions.begin() as s:
            await lock_installation(s)
            invitation = (
                await s.execute(
                    select(WorkspaceInvite).where(
                        WorkspaceInvite.token_hash == digest(data["token"])
                    )
                )
            ).scalar_one_or_none()
            repo = await require_open_invitation(s, invitation)
            assert invitation is not None
            user = (
                await s.execute(select(User).where(User.email == invitation.email))
            ).scalar_one_or_none()
            if user:
                if user.disabled:
                    raise Problem(403, "USER_DISABLED", "Account is disabled")
                authenticated, _ = await self.identity(s)
                # 邀请邮箱若已有账户，只允许该账户当前会话接受邀请；身份不一致即拒绝，防止持有链接的人代为接受。
                if authenticated.id != user.id:
                    raise Problem(
                        403, "INVITATION_IDENTITY_MISMATCH", "Sign in with the invited account"
                    )
                if "password" in data or "displayName" in data:
                    raise Problem(
                        400,
                        "EXISTING_ACCOUNT",
                        "Existing accounts accept using their current identity",
                    )
            else:
                if "password" not in data or "displayName" not in data:
                    raise Problem(
                        400,
                        "ACCOUNT_DETAILS_REQUIRED",
                        "New accounts require display name and password",
                    )
                user = await create_user(s, {**data, "email": invitation.email})
            await add_invited_member(repo, invitation, user)
            result = user_dto(user)
        self.respond(result)

    async def patch(self, workspace_id: str) -> None:
        """PATCH 重命名 Workspace：要求 MANAGE_WORKSPACE 写权限，不改动 key；仅允许改 name，key
        作为稳定标识永不在此端点变更。
        patch 必须坚持 Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
        """
        data = self.body("WorkspaceRename")
        async with self.db.sessions.begin() as s:
            await lock_installation(s)
            user, _ = await self.identity(s)
            workspace, actor = await WorkspaceRepository(s, WorkspaceScope(workspace_id)).authorize(
                user, Permission.MANAGE_WORKSPACE, write=True
            )
            workspace.name = data["name"]
            audit(s, "workspace.updated", user.id, workspace_id, workspace_id=workspace_id)
            await invalidate_workspace_inboxes(s, workspace_id)
            result = workspace_dto(workspace, actor.role)
        self.respond(result)

    async def put(self, workspace_id: str, user_id: str) -> None:
        """PUT 调整成员角色/状态；触及 OWNER 角色需 OWNERSHIP，并保护最后一位活跃 Owner；角色变更写入审计
        workspace.member_updated。
        put 必须坚持 Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
        """
        data = self.body("MemberWrite")
        async with self.db.sessions.begin() as s:
            await lock_installation(s)
            user, _ = await self.identity(s)
            scope = WorkspaceScope(workspace_id)
            repo = WorkspaceRepository(s, scope)
            _, actor = await repo.authorize(user, Permission.MANAGE_MEMBERS, write=True)
            member = await repo.member(user_id)
            target = await s.get(User, user_id)
            if not member or not target:
                raise Problem(404, "MEMBER_NOT_FOUND", "Workspace member not found")
            if member.role == "OWNER" or data["role"] == "OWNER":
                Authorization.require(actor, scope, Permission.OWNERSHIP)
            if data["role"] != "OWNER" or data["status"] != "ACTIVE":
                await repo.protect_owner(user_id)
            if (
                data["role"] == "OWNER"
                and member.role != "OWNER"
                and (target.disabled or data["status"] != "ACTIVE")
            ):
                raise Problem(409, "OWNER_DISABLED", "OWNER must be an enabled active member")
            if (member.role, member.status) != (data["role"], data["status"]):
                await record_form_receipt(
                    s,
                    self.request.headers.get(FORM_ORIGIN_HEADER),
                    user,
                    workspace_id,
                    action="workspace.member_updated",
                    target_id=member.user_id,
                    capability="WORKSPACE_MEMBERS",
                )
            member.role, member.status = data["role"], data["status"]
            audit(s, "workspace.member_updated", user.id, user_id, workspace_id=workspace_id)
            await invalidate_inbox(s, user_id)
            result = member_dto(member, target)
        self.respond(result)

    async def delete(self, workspace_id: str, identifier: str | None = None) -> None:
        """DELETE 归档 Workspace、移除成员或撤销邀请；归档与移除 Owner 均需 OWNERSHIP；归档为逻辑归档，
        不物理删除历史成员与资源。delete 必须坚持 Workspace 归属与成员授权，

        嵌套资源引用不得跨空间隐式放行。
        """
        async with self.db.sessions.begin() as s:
            await lock_installation(s)
            user, _ = await self.identity(s)
            scope = WorkspaceScope(workspace_id)
            repo = WorkspaceRepository(s, scope)
            permission = (
                Permission.OWNERSHIP if self.action == "workspace" else Permission.MANAGE_MEMBERS
            )
            workspace, actor = await repo.authorize(user, permission, write=True)
            if self.action == "workspace":
                await record_form_receipt(
                    s,
                    self.request.headers.get(FORM_ORIGIN_HEADER),
                    user,
                    workspace_id,
                    action="workspace.archived",
                    target_id=workspace.id,
                    capability="WORKSPACE_ARCHIVE",
                )
                workspace.archived = True
                audit(s, "workspace.archived", user.id, workspace_id, workspace_id=workspace_id)
                await invalidate_workspace_inboxes(s, workspace_id)
            elif self.action == "member":
                assert identifier is not None
                member = await repo.member(identifier)
                if not member:
                    raise Problem(404, "MEMBER_NOT_FOUND", "Workspace member not found")
                if member.role == "OWNER":
                    Authorization.require(actor, scope, Permission.OWNERSHIP)
                await repo.protect_owner(identifier)
                await record_form_receipt(
                    s,
                    self.request.headers.get(FORM_ORIGIN_HEADER),
                    user,
                    workspace_id,
                    action="workspace.member_removed",
                    target_id=member.user_id,
                    capability="WORKSPACE_MEMBERS",
                )
                await s.delete(member)
                audit(s, "workspace.member_removed", user.id, identifier, workspace_id=workspace_id)
                await invalidate_inbox(s, identifier)
            else:
                assert identifier is not None
                invitation = await repo.invite(identifier)
                if not invitation.revoked:
                    await record_form_receipt(
                        s,
                        self.request.headers.get(FORM_ORIGIN_HEADER),
                        user,
                        workspace_id,
                        action="workspace.invitation_revoked",
                        target_id=invitation.id,
                        capability="WORKSPACE_MEMBERS",
                    )
                invitation.revoked = True
                await invalidate_invitation_inbox(s, invitation)
                audit(
                    s,
                    "workspace.invitation_revoked",
                    user.id,
                    identifier,
                    workspace_id=workspace_id,
                )
        self.respond({})

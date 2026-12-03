"""在工作区写事务内接纳已验证邀请，更新成员关系及消费状态，同时推进收件箱和领域审计。"""

from srv.core.problem import Problem
from srv.notifications.notification_write_orm import invalidate_member_inbox
from srv.operations.domain_audit_orm import record_domain_audit
from srv.workspaces.models import InvitationRow, MemberRow


def accept_invitation_membership(
    alias: str, actor: str, workspace_id: str, invitation: InvitationRow, user_id: str
) -> None:
    """调用方验证邀请和员工身份后，同一写事务内接纳成员、消费邀请、推进收件箱并记入业务审计。"""
    members = MemberRow.objects.using(alias)
    if members.filter(workspace_id=workspace_id, user_id=user_id).exists():
        raise Problem(409, "MEMBER_EXISTS", "Account is already a Workspace member")
    members.create(
        workspace_id=workspace_id,
        user_id=user_id,
        role=invitation.role,
        status="ACTIVE",
        created_by=actor,
        updated_by=actor,
    )
    invitation.consumed = True
    invitation.updated_by = actor
    invitation.save(update_fields=["consumed", "updated_by"])
    record_domain_audit(
        alias,
        actor,
        "workspace.invitation_accepted",
        invitation.business_id,
        workspace_id=workspace_id,
        actor_id=user_id,
    )
    invalidate_member_inbox(alias, actor, user_id)

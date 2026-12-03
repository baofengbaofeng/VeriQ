"""Accept a verified invitation within the workspace write transaction.

Membership and consumption state are updated while the inbox and domain audit advance together.
"""

from srv.core.problem import Problem
from srv.notifications.notification_write_orm import invalidate_member_inbox
from srv.operations.domain_audit_orm import record_domain_audit
from srv.workspaces.models import InvitationRow, MemberRow


def accept_invitation_membership(
    alias: str, actor: str, workspace_id: str, invitation: InvitationRow, user_id: str
) -> None:
    """After the caller verifies the invitation and employee identity, accept the member.

    The same write transaction consumes the invitation, advances the inbox, and records the business
    audit.
    """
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

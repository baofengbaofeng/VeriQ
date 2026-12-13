"""Native workspace endpoints reuse public business IDs, role matrices, and memberships.

Writes coordinate audit and business receipts within the installation transaction.
"""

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

# The installed Django filter package does not provide typing metadata.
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


# The external filter base is untyped even though its fields are declared here.
class WorkspaceFilter(filters.FilterSet):  # type: ignore[misc]
    """Run name search and structured filtering on the authorized workspace queryset.

    Counting and direct paging use the same result scope.
    """

    q = filters.CharFilter(method="search")
    key = filters.CharFilter(field_name="key")
    role = filters.CharFilter(method="roles")
    archived = filters.BooleanFilter()
    exclude = filters.CharFilter(field_name="business_id", exclude=True)

    def search(
        self, queryset: QuerySet[WorkspaceRow], name: str, value: str
    ) -> QuerySet[WorkspaceRow]:
        """Match display names or immutable business keys in the employee-visible workspace query.

        It combines with other filters before database counting and paging.
        """
        # django-filter supplies the declared filter field name; search is always determined by the
        # workspace name and immutable business key together.
        del name
        return search_workspaces(queryset, value)

    def roles(self, queryset: Any, name: str, value: str) -> Any:
        """Limit workspace results by the employee's effective roles, matching multiple roles as a union.

        The original archive and keyword query conditions are preserved.
        """
        # The generic filter supplies the field name per the endpoint contract; the role condition
        # always queries the current member's effective-role annotation before other filters.
        del name
        return queryset.filter(member_role__in=value.split(","))


class WorkspaceRepresentation(RepresentationSerializer[WorkspaceRow]):
    """Align workspace data and time precision for Web, desktop, and the public contract.

    Actual permissions are computed from the current member role.
    """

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
    """Keep the rename request name after shared-contract validation.

    The public representation keeps using the original workspace business key resolved from the path.
    """

    name = serializers.CharField(max_length=160, trim_whitespace=False, allow_blank=True)


class WorkspaceCreate(WorkspaceRename):
    """Creation uses the same display-name rules as rename.

    It additionally accepts a workspace business key that is fixed at creation and retained after
    archiving.
    """

    key = serializers.CharField(max_length=160, trim_whitespace=False)


class WorkspaceRolePolicy(RequestSerializer[Any]):
    """The request carries the current policy version and full role permission matrix.

    The domain layer validates again against the shared permission catalog and owner recovery rules.
    """

    version = serializers.IntegerField()
    roles = serializers.DictField()


class WorkspaceMemberChange(RequestSerializer[Any]):
    """The member write body explicitly provides the role and active state.

    The actual update is decided jointly by target workspace authorization and owner protection rules.
    """

    role = serializers.ChoiceField(choices=ROLES)
    status = serializers.ChoiceField(choices=("ACTIVE", "DISABLED"))


class InvitationWrite(RequestSerializer[Any]):
    """The invitation body specifies the target email, role, and whether to send mail.

    The creation entry point rechecks permission to grant that role in the current workspace.
    """

    email = serializers.CharField(trim_whitespace=False)
    role = serializers.ChoiceField(choices=ROLES[1:])
    sendEmail = serializers.BooleanField(default=False)


class InvitationAccept(RequestSerializer[Any]):
    """Accepting a single-use invitation requires the raw token.

    New accounts also provide a display name and password; registered employees are identified by the
    current session.
    """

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
    """Lists search and page by current membership and effective view permission.

    The creation transaction writes the workspace, first owner, and domain audit together.
    """

    def get(self, request: Request) -> Response:
        """First limit the view scope by the authenticated employee's active relations and role policy.

        Public catalog conditions then compute the total and a stable page.
        """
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
        """Allocate a globally unused workspace key and write the initial role matrix.

        The same transaction registers the creator as the active owner and records the related audit.
        """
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
    """Read the authorized workspace by path business ID.

    Rename needs management permission; archiving is performed by the workspace owner with recovery
    rights.
    """

    def get(self, request: Request, workspace_id: str) -> Response:
        """Read details and effective permissions under the current workspace view authorization.

        Current members may query public data of archived workspaces according to role policy.
        """
        return Response(
            WorkspaceRepresentation(
                authorize_workspace(request, workspace_id, Permission.VIEW)
            ).data
        )

    def patch(self, request: Request, workspace_id: str) -> Response:
        """Check workspace writability and management permission, then update the display name.

        The audit is recorded and affected inboxes advance to refresh the workspace title.
        """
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
        """After checking ownership, mark the workspace archived.

        The domain audit, Agent receipt, and notification visibility updates complete in the same
        transaction.
        """
        self.require_no_body(request)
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
    """Role policy managers can read authorization configuration and fixed recovery permissions.

    Updates submit the observed version and each role's capability list in full.
    """

    def get(self, request: Request, workspace_id: str) -> Response:
        """After verifying role-policy management capability, return the current version.

        Assignable permissions, default roles, and fixed recovery capabilities are included.
        """
        workspace = authorize_workspace(request, workspace_id, Permission.MANAGE_ROLE_POLICY)
        return Response(RolePolicy.load(workspace.role_policy).payload())

    def put(self, request: Request, workspace_id: str) -> Response:
        """Use the current version to check concurrent updates and owner recovery capabilities.

        The write transaction saves the new matrix, records the audit, and refreshes notification
        visibility.
        """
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


def _search_workspace_members(members: QuerySet[MemberRow], query: str) -> QuerySet[MemberRow]:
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
    term = query.lower()
    return members.alias(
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


class WorkspaceMembers(NativeAPIView):
    """The workspace member directory reads public member fields under current view authorization.

    Filtering, sorting, counting, and paging run in the same query view.
    """

    def get(self, request: Request, workspace_id: str) -> Response:
        """Query members of the authorized workspace, filtering by role, state, and public identity.

        A stable page is returned ordered by email and employee ID.
        """
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "members")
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
            members = _search_workspace_members(members, page.q)
        ordered_members = members.select_related("user").order_by(*page.ordering())
        total = ordered_members.count()
        offset = (page.page - 1) * page.size
        rows = ordered_members[offset : offset + page.size] if offset < total else []
        return Response(
            page.result(
                [_member_representation(row) for row in rows],
                total,
            )
        )


class WorkspaceMemberDetail(NativeAPIView):
    """Change current member roles and states or remove relations under the installation lock.

    Owner protection is checked while domain audit and form receipts are recorded.
    """

    def put(self, request: Request, workspace_id: str, user_id: str) -> Response:
        """Check grant permission for the target's old and new roles and protect owner state changes.

        Role, state, and the related audit are then saved.
        """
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
        if member.user_id == actor.user_id:
            raise Problem(
                409, "SELF_EDIT_FORBIDDEN", "You cannot edit your own Workspace membership"
            )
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
        """Verify member management permission and exclude the current employee.

        The last active owner is preserved; the target relation is removed and audited in the
        transaction.
        """
        self.require_no_body(request)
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
        """Read the member by authorized workspace and target employee ID.

        Before returning the linked account, recheck that the current caller may manage its role.
        """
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
    """The invitation directory and issuance require current member management permission.

    Lists distinguish accepted, revoked, expired, and pending states at the same observation time.
    """

    def get(self, request: Request, workspace_id: str) -> Response:
        """First check workspace member management permission.

        Invitations are filtered by role, lifecycle, and email, counted in the database, and returned
        as a public data page.
        """
        authorize_workspace(request, workspace_id, Permission.MANAGE_MEMBERS)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "invitations")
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
            invites.order_by(*page.ordering())[offset : offset + page.size]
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
        """Check the grantable role and create an invitation valid for seven days.

        After commit, mail is attempted as needed, and the response includes the current copyable
        invitation link.
        """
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
                # A delivery adapter can fail after commit. Keep its private diagnostic out of this response.
                except Exception:  # pylint: disable=broad-exception-caught
                    result["delivery"] = "FAILED"
                else:
                    result["delivery"] = "SENT"

            state.after_commit = deliver
        return Response(result, status=201)


class AcceptWorkspaceInvitation(NativeAPIView):
    """A valid single-use invitation provides an acceptance path for new and registered employees.

    An existing account must prove its session matches the invited email.
    """

    authentication_classes = []

    def post(self, request: Request) -> Response:
        """Validate an unrevoked, valid invitation and the current workspace.

        The invited employee is verified or a new account is created, and membership is accepted in
        the same transaction.
        """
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
    """Workspace invitation revocation is decided by member management permission and grantable roles.

    The invitation and related inbox progress are updated in the transaction.
    """

    def delete(self, request: Request, workspace_id: str, invitation_id: str) -> Response:
        """Locate the target by workspace and invitation ID.

        After checking the original invitation role, revoke it, record the audit, and advance related
        inboxes in the current transaction.
        """
        self.require_no_body(request)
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

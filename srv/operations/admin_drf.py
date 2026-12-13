"""A system administrator queries users and manages accounts through native DRF; writes share the installation lock.

Domain audit transaction.
"""

from collections.abc import Callable
from typing import Any

from django.db.models import CharField, Exists, OuterRef, Q, QuerySet, Subquery
from django.db.models.functions import Cast, Lower
from rest_framework import serializers
from rest_framework.permissions import BasePermission
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from srv.accounts.request_audit import record_request_employee_audit
from srv.accounts.auth.role_policy import ROLES
from srv.accounts.employee_orm import (
    create_employee,
    employee_payload,
    invalidate_employee_sessions,
    issue_employee_reset,
)
from srv.accounts.models import EmployeePasswordRow, EmployeeRow, ResetTokenRow
from srv.config.settings import Settings
from srv.core.clock import stamp
from srv.core.problem import Problem
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, boolean_filter, enums, identifier_filter
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import MemberRow, WorkspaceRow


class _SystemAdministrator(BasePermission):
    def has_permission(self, request: Request, view: APIView) -> bool:
        if not native_employee(request).system_admin:
            raise Problem(403, "ADMIN_REQUIRED", "System administrator permission required")
        return True


class _CreateEmployee(RequestSerializer[Any]):
    email = serializers.CharField(trim_whitespace=False)
    displayName = serializers.CharField(trim_whitespace=False)
    password = serializers.CharField(trim_whitespace=False)
    systemAdmin = serializers.BooleanField()


class _UpdateEmployee(RequestSerializer[Any]):
    disabled = serializers.BooleanField(required=False)
    systemAdmin = serializers.BooleanField(required=False)


class _Empty(RequestSerializer[Any]):
    """Empty object fields are validated by the shared HTTP contract."""


def _admin_payload(employee: EmployeeRow | EmployeePasswordRow) -> dict[str, str | bool]:
    return {**employee_payload(employee), "systemAdmin": employee.system_admin}


def _other_target(request: Request, user_id: str) -> EmployeeRow:
    """Resolve the persisted target and reject management operations on the authenticated account."""
    employee = (
        EmployeeRow.objects.using(native_state(request).alias).filter(business_id=user_id).first()
    )
    if employee is None:
        raise Problem(404, "USER_NOT_FOUND", "User not found")
    if employee.business_id == native_employee(request).business_id:
        raise Problem(
            409,
            "SELF_USER_OPERATION_FORBIDDEN",
            "You cannot perform this action on your own account",
        )
    return employee


def _protect_owned_workspaces(alias: str, user_id: str) -> None:
    """Prevent a non-archived workspace from losing its last enabled active owner before disabling."""
    owners = MemberRow.objects.using(alias).filter(
        workspace_id=OuterRef("business_id"), role="OWNER", status="ACTIVE"
    )
    if (
        WorkspaceRow.objects.using(alias)
        .filter(
            Exists(owners.filter(user_id=user_id)),
            ~Exists(owners.exclude(user_id=user_id).filter(user__disabled=False)),
            archived=False,
        )
        .exists()
    ):
        raise Problem(409, "LAST_OWNER", "Assign another enabled OWNER first")


class _AdminView(NativeAPIView):
    permission_classes = [_SystemAdministrator]


def _filter_employees(
    employees: QuerySet[EmployeeRow], args: DjangoQueryArguments
) -> QuerySet[EmployeeRow]:
    """Combine installation permissions with membership and role on the scoped employee query."""
    disabled = boolean_filter(args, "disabled")
    system_admin = boolean_filter(args, "systemAdmin")
    account_roles = enums(args, "accountRole", {"administrator", "standard"}, multiple=True)
    permissions = enums(args, "permissions", {"administrator", "standard"}, multiple=True)
    membership = next(iter(enums(args, "membership", {"member", "non-member"})), None)
    roles = enums(args, "role", set(ROLES), multiple=True)
    if disabled is not None:
        employees = employees.filter(disabled=disabled)
    if system_admin is not None:
        employees = employees.filter(system_admin=system_admin)
    for selection in (account_roles, permissions):
        if selection:
            employees = employees.filter(
                system_admin__in=[value == "administrator" for value in selection]
            )
    if membership == "member":
        employees = employees.filter(member_status="ACTIVE")
    elif membership == "non-member":
        employees = employees.filter(Q(member_status__isnull=True) | ~Q(member_status="ACTIVE"))
    if roles:
        employees = employees.filter(member_role__in=roles)
    return employees


class _Employees(_AdminView):
    def get(self, request: Request) -> Response:
        """Page through installation employees within the administrator query scope."""
        args = DjangoQueryArguments(request.query_params)
        workspace_id = identifier_filter(args, "workspaceId")
        page = Page.read(args, "workspaceUsers" if workspace_id else "users")
        alias = native_state(request).alias
        member = MemberRow.objects.using(alias).filter(
            workspace_id=workspace_id, user_id=OuterRef("business_id")
        )
        employees = EmployeeRow.objects.using(alias).annotate(
            member_role=Subquery(member.values("role")[:1]),
            member_status=Subquery(member.values("status")[:1]),
        )
        employees = _filter_employees(employees, args)
        if page.q:
            term = page.q.lower()
            employees = employees.alias(
                folded_email=Lower(Cast("email", CharField())),
                folded_name=Lower(Cast("display_name", CharField())),
            ).filter(Q(folded_email__contains=term) | Q(folded_name__contains=term))
        total = employees.count()
        start = (page.page - 1) * page.size
        rows = (
            employees.order_by(*page.ordering())[start : start + page.size] if start < total else ()
        )
        return Response(
            page.result(
                [
                    {
                        **_admin_payload(user),
                        "role": user.member_role,
                        "isMember": user.member_status == "ACTIVE",
                    }
                    for user in rows
                ],
                total,
            )
        )

    def post(self, request: Request) -> Response:
        """Validate the administrator request and create an employee under the installation lock."""
        data = self.body(request, "CreateUserRequest", _CreateEmployee)
        state = native_state(request)
        user = create_employee(
            state.alias,
            email=data["email"],
            name=data["displayName"],
            password=data["password"],
            system_admin=data["systemAdmin"],
            editor=state.actor,
        )
        record_request_employee_audit(request, "user.created", user.business_id)
        return Response(_admin_payload(user), status=201)


class _UpdateUser(_AdminView):
    def patch(self, request: Request, user_id: str) -> Response:
        """Validate and apply the requested employee update under the installation lock."""
        data = self.body(request, "UpdateUserRequest", _UpdateEmployee)
        state = native_state(request)
        user = _other_target(request, user_id)
        disabled = data.get("disabled", user.disabled)
        admin = data.get("systemAdmin", user.system_admin)
        if user.system_admin and not user.disabled and (disabled or not admin):
            enabled = EmployeeRow.objects.using(state.alias).filter(
                system_admin=True, disabled=False
            )
            if not enabled.exclude(business_id=user_id).exists():
                raise Problem(
                    409, "LAST_ADMIN", "Create another enabled system administrator first"
                )
        if disabled and not user.disabled:
            _protect_owned_workspaces(state.alias, user_id)
        if user.disabled != disabled or user.system_admin != admin:
            user.disabled, user.system_admin, user.updated_by = disabled, admin, state.actor
            user.save(update_fields=["disabled", "system_admin", "updated_by"])
        if disabled:
            invalidate_employee_sessions(state.alias, user_id, state.actor)
            ResetTokenRow.objects.using(state.alias).filter(user_id=user_id).delete()
        record_request_employee_audit(request, "user.updated", user_id)
        return Response(_admin_payload(user))


class _ResetLink(_AdminView):
    config: Settings | None = None

    def post(self, request: Request, user_id: str) -> Response:
        """Issue a password reset link for the requested employee."""
        self.body(request, "Empty", _Empty)
        user = _other_target(request, user_id)
        if user.disabled:
            raise Problem(409, "USER_DISABLED", "Enable this user before issuing a reset link")
        state = native_state(request)
        assert self.config is not None
        token, expiry = issue_employee_reset(
            state.alias, user_id, state.actor, self.config.reset_minutes
        )
        record_request_employee_audit(request, "reset.issued", user_id)
        return Response(
            {
                "url": f"{self.config.public_url}/reset/confirm#token={token}",
                "expiresAt": stamp(expiry),
            }
        )


class _RevokeUserSessions(_AdminView):
    def post(self, request: Request, user_id: str) -> Response:
        """Revoke current Web sessions for the requested employee and record the action."""
        self.body(request, "Empty", _Empty)
        user = _other_target(request, user_id)
        state = native_state(request)
        invalidate_employee_sessions(state.alias, user.business_id, state.actor)
        record_request_employee_audit(request, "sessions.revoked", user.business_id)
        return Response({})


def admin_views(config: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """Register the employee administration operations and their HTTP methods."""
    collection = _Employees.as_view()
    return {
        ("users", "GET"): collection,
        ("users", "POST"): collection,
        ("user", "PATCH"): _UpdateUser.as_view(),
        ("reset-link", "POST"): _ResetLink.as_view(config=config),
        ("revoke-user", "POST"): _RevokeUserSessions.as_view(),
    }

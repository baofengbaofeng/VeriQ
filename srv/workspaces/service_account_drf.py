"""Workspace service accounts and their tokens scope management hierarchically.

Issue, disable, and revoke record business audits in the same installation transaction.
"""

from collections.abc import Callable
from datetime import timedelta
from secrets import token_urlsafe
from typing import Any
from uuid import uuid4

from django.db.models import (
    BooleanField,
    Case,
    CharField,
    Count,
    F,
    Func,
    JSONField,
    Max,
    Q,
    QuerySet,
    Value,
    When,
)
from django.db.models.expressions import Combinable
from django.db.models.functions import Cast, Lower
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.accounts.models import EmployeeRow
from srv.agent.native_receipts import record_workspace_form_receipt
from srv.agent.services.agent_form_receipts import FORM_ORIGIN_HEADER
from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.devices.models import RuntimeBindingRow
from srv.execution.models import ExecutionPlanRow
from srv.operations.audit_context import UNATTRIBUTED
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, boolean_filter, enums, identifier_filter
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import ServiceAccountRow, ServiceTokenRow, WorkspaceRow
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit
from srv.workspaces.services.service_account import (
    SERVICE_TOKEN_PURPOSES,
    require_form_token_purpose,
    validate_service_token_scope,
)


class _NewAccount(RequestSerializer[Any]):
    name = serializers.CharField(trim_whitespace=False)


class _IssueToken(RequestSerializer[Any]):
    purpose = serializers.ChoiceField(choices=sorted(SERVICE_TOKEN_PURPOSES))
    operations = serializers.ListField(
        child=serializers.CharField(trim_whitespace=False), required=False
    )
    planIds = serializers.ListField(
        child=serializers.CharField(trim_whitespace=False), required=False
    )


class _Empty(RequestSerializer[Any]):
    """Disabling a service account and revoking a token use the public empty object.

    The authorized workspace path and lower-level business IDs select the target.
    """


def _account_payload(row: ServiceAccountRow) -> dict[str, str | bool]:
    return {
        "id": row.business_id,
        "workspaceId": row.workspace_id,
        "name": row.name,
        "disabled": row.disabled,
    }


def _account_directory_items(
    alias: str, workspace: WorkspaceRow, rows: list[ServiceAccountRow]
) -> list[dict[str, Any]]:
    """Enrich the authorized account page with its creators, token statistics, and owned registrations."""
    if not rows:
        return []
    account_ids = [row.business_id for row in rows]
    creator_ids = {
        row.created_by.removeprefix("USER:")
        for row in rows
        if row.created_by.startswith("USER:") or row.created_by == row.initiator_user_id
    }
    creators = dict(
        EmployeeRow.objects.using(alias)
        .filter(business_id__in=creator_ids)
        .values_list("business_id", "display_name")
    )
    token_stats = {
        account_id: (last_issued, active_count)
        for account_id, last_issued, active_count in (
            ServiceTokenRow.objects.using(alias)
            .filter(service_account_id__in=account_ids)
            .values("service_account_id")
            .annotate(
                last_issued=Max("created_at"),
                active_count=Count(
                    "id",
                    filter=Q(expires_at__gt=now(), has_consumed_at=False, has_revoked_at=False),
                ),
            )
            .values_list("service_account_id", "last_issued", "active_count")
        )
    }
    device_counts = dict(
        RuntimeBindingRow.objects.using(alias)
        .filter(
            workspace_id=workspace.business_id,
            active=True,
            runtime__has_owner_service_account_id=True,
            runtime__owner_service_account_id__in=account_ids,
        )
        .values("runtime__owner_service_account_id")
        .annotate(registered_count=Count("id"))
        .values_list("runtime__owner_service_account_id", "registered_count")
    )
    items = []
    for row in rows:
        last_issued, active_count = token_stats.get(row.business_id, (None, 0))
        creator_name = creators.get(row.created_by.removeprefix("USER:"))
        created_by = None
        if creator_name is not None:
            created_by = {"kind": "USER", "displayName": creator_name}
        elif row.created_by.startswith("SYSTEM:") and row.created_by != UNATTRIBUTED:
            created_by = {"kind": "SYSTEM", "displayName": None}
        items.append(
            {
                **_account_payload(row),
                "createdAt": stamp(row.created_at),
                "createdBy": created_by,
                "lastIssuedAt": stamp(last_issued) if last_issued is not None else None,
                "activeTokenCount": 0 if workspace.archived or row.disabled else active_count,
                "registeredDeviceCount": device_counts.get(row.business_id, 0),
            }
        )
    return items


def _token_payload(row: ServiceTokenRow) -> dict[str, Any]:
    return {
        "id": row.business_id,
        "purpose": row.purpose,
        "operations": row.operation_scopes or [],
        "planIds": row.plan_scopes or [],
        "expiresAt": stamp(row.expires_at),
        "revoked": row.has_revoked_at,
        "consumed": row.has_consumed_at,
    }


def _account(request: Request, workspace_id: str, account_id: str) -> ServiceAccountRow:
    account = (
        ServiceAccountRow.objects.using(native_state(request).alias)
        .filter(workspace_id=workspace_id, business_id=account_id)
        .first()
    )
    if account is None:
        raise Problem(404, "SERVICE_ACCOUNT_NOT_FOUND", "Service account not found")
    return account


def _record_change(request: Request, workspace: WorkspaceRow, action: str, target: str) -> None:
    record_workspace_audit(request, workspace, action, target)
    record_workspace_form_receipt(
        request, workspace.business_id, action, target, capability="CI_PLAN_TOKENS"
    )


TOKEN_STATUS = {
    "ISSUED": Q(has_revoked_at=False, has_consumed_at=False),
    "CONSUMED": Q(has_consumed_at=True),
    "REVOKED": Q(has_revoked_at=True),
}


def _token_search(query: QuerySet[ServiceTokenRow], text: str) -> QuerySet[ServiceTokenRow]:
    local_expiry = Func(F("expires_at"), Value("+00:00"), Value("+08:00"), function="CONVERT_TZ")
    fields: tuple[Combinable, ...] = (
        F("business_id"),
        F("purpose"),
        F("operation_scopes"),
        F("plan_scopes"),
        F("expires_at"),
        Case(
            When(purpose="EXECUTION", then=Value("计划执行 Plan execution")),
            When(purpose="RUNTIME_ENROLLMENT", then=Value("设备登记 Runtime enrollment")),
            When(purpose="MAINTENANCE", then=Value("维护 Maintenance")),
            output_field=CharField(),
        ),
        Case(When(TOKEN_STATUS["REVOKED"], then=Value("已吊销 Revoked"))),
        Case(When(TOKEN_STATUS["CONSUMED"], then=Value("已使用 Consumed"))),
        Case(When(TOKEN_STATUS["ISSUED"], then=Value("已签发 Issued"))),
        *(
            Case(
                When(
                    Func(
                        F("operation_scopes"),
                        Func(Value(operation), function="JSON_QUOTE"),
                        function="JSON_CONTAINS",
                        output_field=BooleanField(),
                    ),
                    then=Value(label),
                )
            )
            for operation, label in (("read", "读取"), ("cancel", "取消"), ("trigger", "触发"))
        ),
        *(
            Func(local_expiry, Value(format_), function="DATE_FORMAT", output_field=CharField())
            for format_ in ("%Y/%c/%e %H:%i:%s", "%c/%e/%Y, %l:%i:%s %p")
        ),
    )
    matches = Q()
    aliases = {}
    for index, expression in enumerate(fields):
        label = f"search_value_{index}"
        aliases[label] = Lower(Cast(expression, CharField()))
        matches |= Q(**{f"{label}__contains": text.lower()})
    return query.alias(**aliases).filter(matches)


class _ServiceAccounts(NativeAPIView):
    def get(self, request: Request, workspace_id: str) -> Response:
        """Check workspace management permission, then filter accounts by ID, disabled state, and search.

        The stable page and total are returned within the same workspace scope.
        """
        workspace = authorize_workspace(request, workspace_id, Permission.MANAGE_WORKSPACE)
        alias = native_state(request).alias
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "serviceAccounts")
        accounts = ServiceAccountRow.objects.using(alias).filter(workspace_id=workspace_id)
        if (target := identifier_filter(args, "id")) is not None:
            accounts = accounts.filter(business_id=target)
        if (disabled := boolean_filter(args, "disabled")) is not None:
            accounts = accounts.filter(disabled=disabled)
        if page.q:
            term = page.q.lower()
            accounts = accounts.alias(
                folded_name=Lower("name"), folded_id=Lower("business_id")
            ).filter(Q(folded_name__contains=term) | Q(folded_id__contains=term))
        count = accounts.count()
        start = (page.page - 1) * page.size
        rows = (
            list(accounts.order_by(*page.ordering())[start : start + page.size])
            if start < count
            else []
        )
        return Response(page.result(_account_directory_items(alias, workspace, rows), count))

    def post(self, request: Request, workspace_id: str) -> Response:
        """Check current workspace writability and management permission, then create the service account.

        The current employee is recorded as initiator and the audit is registered in the same
        transaction.
        """
        data = self.body(request, "ServiceAccountCreate", _NewAccount)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        state = native_state(request)
        account = ServiceAccountRow.objects.using(state.alias).create(
            business_id=str(uuid4()),
            workspace_id=workspace_id,
            name=data["name"],
            disabled=False,
            initiator_user_id=native_employee(request).business_id,
            created_at=now(),
            created_by=state.actor,
            updated_by=state.actor,
        )
        _record_change(request, workspace, "service_account.created", account.business_id)
        return Response(_account_payload(account), status=201)


class _DisableServiceAccount(NativeAPIView):
    def post(self, request: Request, workspace_id: str, account_id: str) -> Response:
        """Check workspace and account ownership before disabling the account.

        The first disable writes the restricted machine principal's disabled state and an audit;
        repeated operations return the current account.
        """
        self.body(request, "EmptyObject", _Empty)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        account = _account(request, workspace_id, account_id)
        if not account.disabled:
            account.disabled, account.updated_by = True, native_state(request).actor
            account.save(update_fields=["disabled", "updated_by"])
            _record_change(request, workspace, "service_account.disabled", account_id)
        return Response(_account_payload(account))


class _ServiceTokens(NativeAPIView):
    def get(self, request: Request, workspace_id: str, account_id: str) -> Response:
        """First verify the service account belongs to a manageable workspace.

        Token metadata is paged by purpose, status and search, with the current match total.
        """
        authorize_workspace(request, workspace_id, Permission.MANAGE_WORKSPACE)
        _account(request, workspace_id, account_id)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "serviceTokens")
        tokens = ServiceTokenRow.objects.using(native_state(request).alias).filter(
            service_account_id=account_id
        )
        if purposes := enums(args, "purpose", set(SERVICE_TOKEN_PURPOSES)):
            tokens = tokens.filter(purpose__in=purposes)
        if statuses := enums(args, "status", set(TOKEN_STATUS)):
            tokens = tokens.filter(TOKEN_STATUS[statuses[0]])
        if page.q:
            tokens = _token_search(tokens, page.q)
        count = tokens.count()
        start = (page.page - 1) * page.size
        rows = tokens.order_by(*page.ordering())[start : start + page.size] if start < count else ()
        return Response(page.result([_token_payload(row) for row in rows], count))

    def post(self, request: Request, workspace_id: str, account_id: str) -> Response:
        """Issue a token by purpose and scope, checking the current active plan.

        The token digest and audit are written in the same transaction; the current response
        delivers the plaintext.
        """
        data = self.body(request, "ServiceTokenIssue", _IssueToken)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        account = _account(request, workspace_id, account_id)
        purpose, operations, plans = data["purpose"], data.get("operations"), data.get("planIds")
        require_form_token_purpose(request.headers.get(FORM_ORIGIN_HEADER), purpose)
        if account.disabled:
            raise Problem(403, "SERVICE_ACCOUNT_DISABLED", "Service account is disabled")
        validate_service_token_scope(purpose, operations, plans)
        state = native_state(request)
        if plans and ExecutionPlanRow.objects.using(state.alias).filter(
            business_id__in=plans, workspace_id=workspace_id, archived=False
        ).count() != len(plans):
            raise Problem(422, "INVALID_PLAN_SCOPE", "Active Workspace plan required")
        secret, issued = token_urlsafe(32), now()
        expiry = issued + (
            timedelta(minutes=10) if purpose == "RUNTIME_ENROLLMENT" else timedelta(hours=24)
        )
        row = ServiceTokenRow.objects.using(state.alias).create(
            business_id=str(uuid4()),
            service_account_id=account_id,
            token_hash=digest(secret),
            purpose=purpose,
            operation_scopes=(
                operations if operations is not None else Value(None, output_field=JSONField())
            ),
            plan_scopes=plans if plans is not None else Value(None, output_field=JSONField()),
            expires_at=expiry,
            created_at=issued,
            created_by=state.actor,
            updated_by=state.actor,
        )
        _record_change(request, workspace, "service_token.issued", row.business_id)
        return Response(
            {
                "id": row.business_id,
                "token": secret,
                "purpose": purpose,
                "expiresAt": stamp(expiry),
            },
            status=201,
        )


class _RevokeServiceToken(NativeAPIView):
    def post(self, request: Request, workspace_id: str, account_id: str, token_id: str) -> Response:
        """Check the parent-child ownership of account and token in the authorized workspace.

        The first revoke writes the time and audit; repeated operations return an empty object.
        """
        self.body(request, "EmptyObject", _Empty)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        _account(request, workspace_id, account_id)
        token = (
            ServiceTokenRow.objects.using(native_state(request).alias)
            .filter(service_account_id=account_id, business_id=token_id)
            .first()
        )
        if token is None:
            raise Problem(404, "SERVICE_TOKEN_NOT_FOUND", "Service token not found")
        require_form_token_purpose(request.headers.get(FORM_ORIGIN_HEADER), token.purpose)
        if not token.has_revoked_at:
            token.has_revoked_at, token.revoked_at = True, now()
            token.updated_by = native_state(request).actor
            token.save(update_fields=["has_revoked_at", "revoked_at", "updated_by"])
            _record_change(request, workspace, "service_token.revoked", token_id)
        return Response({})


def service_account_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Register service accounts, tokens, and their revoke operations on production workspace paths.

    Each method uses the authorized list, write, and disable handlers.
    """
    accounts, tokens = _ServiceAccounts.as_view(), _ServiceTokens.as_view()
    return {
        ("service-accounts", "GET"): accounts,
        ("service-accounts", "POST"): accounts,
        ("service-token-issue", "GET"): tokens,
        ("service-token-issue", "POST"): tokens,
        ("service-account-disable", "POST"): _DisableServiceAccount.as_view(),
        ("service-token-revoke", "POST"): _RevokeServiceToken.as_view(),
    }

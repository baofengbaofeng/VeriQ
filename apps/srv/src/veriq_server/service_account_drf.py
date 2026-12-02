"""工作区服务账号与令牌治理使用现行表、工作区授权和同事务审计。"""

from collections.abc import Callable
from datetime import timedelta
from secrets import token_urlsafe
from typing import Any
from uuid import uuid4

from django.db.models import (
    BooleanField,
    Case,
    CharField,
    F,
    Func,
    JSONField,
    Q,
    QuerySet,
    Value,
    When,
)
from django.db.models.functions import Cast, Lower
from django.db.models.expressions import Combinable
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Permission
from .control_orm import ExecutionPlanRow, ServiceAccountRow, ServiceTokenRow, WorkspaceRow
from .native_control import DjangoQueryArguments, NativeAPIView, native_employee, native_state
from .pagination import Page, enums, identifier_filter
from .service import Problem, digest, now, stamp
from .services.agent_form_receipts import FORM_ORIGIN_HEADER
from .services.service_account import (
    SERVICE_TOKEN_PURPOSES,
    require_form_token_purpose,
    validate_service_token_scope,
)
from .workspace_drf import (
    authorize_workspace,
    record_workspace_audit,
    record_workspace_form_receipt,
)


class _NewAccount(serializers.Serializer[Any]):
    name = serializers.CharField(trim_whitespace=False)


class _IssueToken(serializers.Serializer[Any]):
    purpose = serializers.ChoiceField(choices=sorted(SERVICE_TOKEN_PURPOSES))
    operations = serializers.ListField(
        child=serializers.CharField(trim_whitespace=False), required=False
    )
    planIds = serializers.ListField(
        child=serializers.CharField(trim_whitespace=False), required=False
    )


class _Empty(serializers.Serializer[Any]):
    """空对象由共享 HTTP 契约校验。"""


def _account_payload(row: ServiceAccountRow) -> dict[str, str | bool]:
    return {
        "id": row.business_id,
        "workspaceId": row.workspace_id,
        "name": row.name,
        "disabled": row.disabled,
    }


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
        Case(When(has_revoked_at=True, then=Value("已吊销 Revoked"))),
        Case(When(has_consumed_at=True, then=Value("已使用 Consumed"))),
        Case(When(has_revoked_at=False, has_consumed_at=False, then=Value("已签发 Issued"))),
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
        authorize_workspace(request, workspace_id, Permission.MANAGE_WORKSPACE)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        accounts = ServiceAccountRow.objects.using(native_state(request).alias).filter(
            workspace_id=workspace_id
        )
        if (target := identifier_filter(args, "id")) is not None:
            accounts = accounts.filter(business_id=target)
        if page.q:
            term = page.q.lower()
            accounts = accounts.alias(
                folded_name=Lower("name"), folded_id=Lower("business_id")
            ).filter(Q(folded_name__contains=term) | Q(folded_id__contains=term))
        count = accounts.count()
        start = (page.page - 1) * page.size
        rows = accounts.order_by("business_id")[start : start + page.size] if start < count else ()
        return Response(page.result([_account_payload(row) for row in rows], count))

    def post(self, request: Request, workspace_id: str) -> Response:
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
        authorize_workspace(request, workspace_id, Permission.MANAGE_WORKSPACE)
        _account(request, workspace_id, account_id)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        tokens = ServiceTokenRow.objects.using(native_state(request).alias).filter(
            service_account_id=account_id
        )
        if purposes := enums(args, "purpose", set(SERVICE_TOKEN_PURPOSES)):
            tokens = tokens.filter(purpose__in=purposes)
        if page.q:
            tokens = _token_search(tokens, page.q)
        count = tokens.count()
        start = (page.page - 1) * page.size
        rows = tokens.order_by("business_id")[start : start + page.size] if start < count else ()
        return Response(page.result([_token_payload(row) for row in rows], count))

    def post(self, request: Request, workspace_id: str, account_id: str) -> Response:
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
    accounts, tokens = _ServiceAccounts.as_view(), _ServiceTokens.as_view()
    return {
        ("service-accounts", "GET"): accounts,
        ("service-accounts", "POST"): accounts,
        ("service-token-issue", "GET"): tokens,
        ("service-token-issue", "POST"): tokens,
        ("service-account-disable", "POST"): _DisableServiceAccount.as_view(),
        ("service-token-revoke", "POST"): _RevokeServiceToken.as_view(),
    }

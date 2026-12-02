"""设备目录在数据库内应用工作区、共享范围、状态和搜索条件，再计数与分页。"""

from collections.abc import Callable
from datetime import datetime
from typing import Any

from django.db.models import BooleanField, Case, CharField, Exists, OuterRef, Q, Value, When
from django.db.models import QuerySet
from django.db.models.functions import Cast, Collate, Lower
from django.db.models.lookups import Contains
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Permission
from .auth.role_policy import RolePolicy
from .control_orm import (
    MemberRow,
    RuntimeBindingRow,
    RuntimeGrantRow,
    ServiceAccountRow,
    WorkspaceRow,
)
from .native_control import DjangoQueryArguments, NativeAPIView, native_employee, native_state
from .pagination import Page, enums
from .service import Problem, now, stamp
from .services.mcp_queries import RUNTIME_STATUSES
from .services.runtime import RUNTIME_ONLINE_WINDOW
from .workspace_drf import (
    authorize_workspace,
    record_workspace_audit,
    record_workspace_form_receipt,
)


def runtime_directory_payload(
    binding: RuntimeBindingRow, grants: list[str], observed: datetime
) -> dict[str, Any]:
    """登记、当前设备和工作区目录共用同一设备表示。"""
    runtime = binding.runtime
    status = "OFFLINE"
    if runtime.trust_status == "REVOKED":
        status = "REVOKED"
    elif runtime.has_last_seen_at and runtime.last_seen_at > observed - RUNTIME_ONLINE_WINDOW:
        status = "ONLINE"
    return {
        "id": runtime.business_id,
        "ownerId": (
            runtime.owner_user_id if runtime.has_owner_user_id else runtime.owner_service_account_id
        ),
        "ownerType": "USER" if runtime.has_owner_user_id else "SERVICE_ACCOUNT",
        "workspaceId": binding.workspace_id,
        "name": runtime.name,
        "location": runtime.location,
        "trustStatus": runtime.trust_status,
        "status": status,
        **({"lastSeenAt": stamp(runtime.last_seen_at)} if runtime.has_last_seen_at else {}),
        "capabilities": runtime.capabilities,
        "capabilitiesSource": "DEVICE_REPORTED",
        "sharedWithWorkspace": binding.shared_with_workspace,
        "sharedWithUserIds": grants,
        "allowCredentialDelivery": binding.allow_credential_delivery,
        "canManage": binding.can_manage,
    }


def _runtime_rows(
    request: Request, workspace: WorkspaceRow
) -> tuple[QuerySet[RuntimeBindingRow], QuerySet[RuntimeGrantRow], Q]:
    workspace_id = workspace.business_id
    employee_id = native_employee(request).business_id
    alias = native_state(request).alias
    grants = RuntimeGrantRow.objects.using(alias).filter(workspace_id=workspace_id)
    granted = Exists(grants.filter(runtime_id=OuterRef("runtime_id"), user_id=employee_id))
    owned = Q(runtime__has_owner_user_id=True, runtime__owner_user_id=employee_id)
    management = owned
    visibility = owned | Q(shared_with_workspace=True) | Q(has_grant=True)
    if Permission.MANAGE_WORKSPACE in RolePolicy.load(workspace.role_policy).grants(
        workspace.member_role
    ):
        service_owned = Q(runtime__has_owner_service_account_id=True)
        account = ServiceAccountRow.objects.using(alias).filter(
            workspace_id=workspace_id, business_id=OuterRef("runtime__owner_service_account_id")
        )
        management = owned | (service_owned & Q(Exists(account)))
        visibility |= service_owned
    rows = (
        RuntimeBindingRow.objects.using(alias)
        .filter(workspace_id=workspace_id)
        .select_related("runtime")
        .annotate(
            can_manage=Case(
                When(management, then=True), default=False, output_field=BooleanField()
            ),
            has_grant=granted,
        )
    )
    return rows, grants, visibility


def _bound(
    rows: QuerySet[RuntimeBindingRow], runtime_id: str, *, manager: bool = False
) -> RuntimeBindingRow:
    row = rows.filter(runtime_id=runtime_id).first()
    if row is None:
        raise Problem(404, "RUNTIME_NOT_FOUND", "Runtime is not bound to this Workspace")
    if not row.can_manage and (manager or not (row.shared_with_workspace or row.has_grant)):
        raise Problem(403, "PRIVATE_RUNTIME_FORBIDDEN", "Runtime owner consent required")
    return row


def _users(grants: QuerySet[RuntimeGrantRow]) -> list[str]:
    return list(grants.order_by("user_id").values_list("user_id", flat=True))


class RuntimeDirectory(NativeAPIView):
    """同一次快照读取设备的成员可见范围和凭据投递配置，响应不含凭据。"""

    def get(self, request: Request, workspace_id: str, runtime_id: str | None = None) -> Response:
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        observed = now()
        rows, grants, visibility = _runtime_rows(request, workspace)
        if runtime_id is not None:
            row = _bound(rows, runtime_id)
            return Response(
                runtime_directory_payload(
                    row, _users(grants.filter(runtime_id=runtime_id)), observed
                )
            )

        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        excluded = enums(args, "excludeStatus", RUNTIME_STATUSES)
        rows = rows.filter(visibility)
        if excluded:
            status = Case(
                When(runtime__trust_status="REVOKED", then=Value("REVOKED")),
                When(
                    runtime__has_last_seen_at=True,
                    runtime__last_seen_at__gt=observed - RUNTIME_ONLINE_WINDOW,
                    then=Value("ONLINE"),
                ),
                default=Value("OFFLINE"),
            )
            rows = rows.alias(online_status=status).exclude(online_status__in=excluded)
        if page.q:
            collation = "utf8mb4_0900_as_cs"
            term = Lower(Collate(Value(page.q), collation))
            rows = rows.filter(
                Q(Contains(Lower(Collate(Cast("runtime_id", CharField()), collation)), term))
                | Q(Contains(Lower(Collate(Cast("runtime__name", CharField()), collation)), term))
                | Q(
                    Contains(
                        Lower(Collate(Cast("runtime__location", CharField()), collation)), term
                    )
                )
                | Q(
                    Contains(
                        Lower(Collate(Cast("runtime__trust_status", CharField()), collation)), term
                    )
                )
            )
        total = rows.count()
        offset = (page.page - 1) * page.size
        if offset >= total:
            return Response(page.result([], total))
        selected = list(rows.order_by("runtime_id")[offset : offset + page.size])
        identifiers = [row.runtime_id for row in selected]
        shared: dict[str, list[str]] = {identifier: [] for identifier in identifiers}
        for identifier, user in (
            grants.filter(runtime_id__in=identifiers)
            .order_by("user_id")
            .values_list("runtime_id", "user_id")
        ):
            shared[identifier].append(user)
        return Response(
            page.result(
                [
                    runtime_directory_payload(row, shared[row.runtime_id], observed)
                    for row in selected
                ],
                total,
            )
        )


def runtime_views() -> dict[tuple[str, str], Callable[..., Response]]:
    view = RuntimeDirectory.as_view()
    return {
        ("runtimes", "GET"): view,
        ("runtime", "GET"): view,
        ("runtime-grants", "PUT"): RuntimeGrants.as_view(),
        ("runtime-trust", "PUT"): RuntimeTrust.as_view(),
        ("runtime-delivery", "PUT"): RuntimeDelivery.as_view(),
        ("runtime-revoke", "POST"): RuntimeRevoke.as_view(),
    }


def runtime_active_members(alias: str, workspace_id: str) -> QuerySet[MemberRow]:
    """查询可接受登记共享及维持设备所有者资格的当前成员。"""
    return MemberRow.objects.using(alias).filter(
        workspace_id=workspace_id, status="ACTIVE", user__disabled=False
    )


def require_current_runtime_owner(
    request: Request, workspace: WorkspaceRow, binding: RuntimeBindingRow
) -> None:
    """要求设备所有者、所在工作区及绑定仍能授权执行。"""
    runtime = binding.runtime
    if runtime.trust_status == "REVOKED" or not binding.active:
        raise Problem(401, "DEVICE_REVOKED", "Runtime authorization is revoked")
    alias = native_state(request).alias
    if runtime.has_owner_service_account_id:
        owner = ServiceAccountRow.objects.using(alias).filter(
            business_id=runtime.owner_service_account_id,
            workspace_id=workspace.business_id,
            disabled=False,
        )
        if workspace.archived or not owner.exists():
            raise Problem(401, "DEVICE_REVOKED", "Service account authorization is inactive")
    else:
        if workspace.archived:
            raise Problem(401, "DEVICE_REVOKED", "Runtime owner or Workspace is inactive")
        role = (
            runtime_active_members(alias, workspace.business_id)
            .filter(user_id=runtime.owner_user_id)
            .values_list("role", flat=True)
            .first()
        )
        if role is None or Permission.EXECUTE not in RolePolicy.load(workspace.role_policy).grants(
            role
        ):
            raise Problem(401, "DEVICE_REVOKED", "Runtime owner authorization is inactive")


def _update_runtime(
    request: Request,
    workspace: WorkspaceRow,
    binding: RuntimeBindingRow,
    action: str,
    *,
    trust: str | None = None,
    capability: str = "DEVICE_ACCESS",
    shared: bool | None = None,
    delivery: bool,
    revoke: bool = False,
    grants_changed: bool = False,
) -> None:
    state = native_state(request)
    runtime = binding.runtime
    binding_fields = ["updated_by", "allow_credential_delivery"]
    changed = grants_changed or binding.allow_credential_delivery != delivery
    binding.updated_by = state.actor
    binding.allow_credential_delivery = delivery
    if shared is not None:
        changed |= binding.shared_with_workspace != shared
        binding.shared_with_workspace = shared
        binding_fields.append("shared_with_workspace")
    if revoke:
        changed |= binding.active
        binding.active = False
        binding_fields.append("active")
    if trust is not None and runtime.trust_status != trust:
        changed = True
        runtime.trust_status = trust
        runtime.updated_by = state.actor
        runtime.save(using=state.alias, update_fields=["trust_status", "updated_by"])
    if revoke and not changed:
        return
    binding.save(using=state.alias, update_fields=binding_fields)
    record_workspace_audit(request, workspace, action, runtime.business_id)
    if changed:
        record_workspace_form_receipt(
            request, workspace.business_id, action, runtime.business_id, capability=capability
        )


def _mutation_target(
    request: Request,
    workspace_id: str,
    runtime_id: str,
    *,
    manager: bool = False,
) -> tuple[WorkspaceRow, RuntimeBindingRow, QuerySet[RuntimeGrantRow]]:
    workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
    rows, grants, _ = _runtime_rows(request, workspace)
    return (
        workspace,
        _bound(rows, runtime_id, manager=manager),
        grants.filter(runtime_id=runtime_id),
    )


class _Grants(serializers.Serializer[dict[str, Any]]):
    workspaceId = serializers.CharField(trim_whitespace=False)
    userIds = serializers.ListField(child=serializers.CharField(trim_whitespace=False))
    sharedWithWorkspace = serializers.BooleanField()


class _Delivery(serializers.Serializer[dict[str, Any]]):
    allowCredentialDelivery = serializers.BooleanField()


class _Trust(_Delivery):
    trustStatus = serializers.CharField(trim_whitespace=False)


class _Empty(serializers.Serializer[dict[str, Any]]):
    pass


class RuntimeGrants(NativeAPIView):
    """更新所有者明确签署的共享范围，并使既有托管批准和设备凭据投递失效。"""

    def put(self, request: Request, workspace_id: str, runtime_id: str) -> Response:
        data = self.body(request, "RuntimeGrantWrite", _Grants)
        workspace, binding, grants = _mutation_target(
            request, workspace_id, runtime_id, manager=True
        )
        if data["workspaceId"] != workspace.business_id:
            raise Problem(422, "INVALID_REFERENCE", "Grant belongs to another Workspace")
        if binding.runtime.trust_status == "REVOKED":
            raise Problem(409, "DEVICE_REVOKED", "Revoked Runtime cannot be shared")
        authorize_workspace(request, workspace_id, Permission.EXECUTE, write=True)
        state = native_state(request)
        users = sorted(data["userIds"])
        if runtime_active_members(state.alias, workspace_id).filter(
            user_id__in=users
        ).count() != len(users):
            raise Problem(
                422, "INVALID_REFERENCE", "Share target must be a current Workspace member"
            )
        previous = _users(grants)
        grants.exclude(user_id__in=users).delete()
        RuntimeGrantRow.objects.using(state.alias).bulk_create(
            [
                RuntimeGrantRow(
                    runtime_id=runtime_id,
                    workspace_id=workspace_id,
                    user_id=user,
                    created_by=state.actor,
                    updated_by=state.actor,
                )
                for user in users
                if user not in previous
            ]
        )
        _update_runtime(
            request,
            workspace,
            binding,
            "runtime.grants_changed",
            trust="USER_REGISTERED",
            shared=data["sharedWithWorkspace"],
            delivery=False,
            grants_changed=previous != users,
        )
        return Response(runtime_directory_payload(binding, users, now()))


class RuntimeTrust(NativeAPIView):
    """系统管理员仅能批准当前所有者已共享的 Runtime 为托管设备。"""

    def put(self, request: Request, workspace_id: str, runtime_id: str) -> Response:
        data = self.body(request, "RuntimeTrustWrite", _Trust)
        workspace, binding, grants = _mutation_target(request, workspace_id, runtime_id)
        if not native_employee(request).system_admin:
            raise Problem(
                403, "ADMIN_REQUIRED", "Only a system administrator can approve Runtime trust"
            )
        require_current_runtime_owner(request, workspace, binding)
        users = _users(grants)
        trust = data["trustStatus"]
        delivery = data["allowCredentialDelivery"]
        if trust == "MANAGED" and not (binding.shared_with_workspace or users):
            raise Problem(
                403, "OWNER_CONSENT_REQUIRED", "Owner must share the Runtime before trust approval"
            )
        if delivery and trust != "MANAGED":
            raise Problem(400, "INVALID_REQUEST", "Credential delivery requires MANAGED trust")
        if delivery:
            authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
        _update_runtime(
            request, workspace, binding, "runtime.trust_changed", trust=trust, delivery=delivery
        )
        return Response(runtime_directory_payload(binding, users, now()))


class RuntimeDelivery(NativeAPIView):
    """凭据只可投递给所有者仍有效且维持托管信任的共享设备。"""

    def put(self, request: Request, workspace_id: str, runtime_id: str) -> Response:
        data = self.body(request, "RuntimeCredentialDeliveryWrite", _Delivery)
        workspace, binding, grants = _mutation_target(request, workspace_id, runtime_id)
        authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
        delivery = data["allowCredentialDelivery"]
        users = _users(grants)
        if delivery:
            require_current_runtime_owner(request, workspace, binding)
            if (
                not (binding.shared_with_workspace or users)
                or binding.runtime.trust_status != "MANAGED"
            ):
                raise Problem(
                    403,
                    "CREDENTIAL_DELIVERY_FORBIDDEN",
                    "Credential delivery requires owner consent and MANAGED trust",
                )
        _update_runtime(
            request,
            workspace,
            binding,
            "runtime.credential_delivery_changed",
            capability="DEVICE_CREDENTIAL_DELIVERY",
            delivery=delivery,
        )
        return Response(runtime_directory_payload(binding, users, now()))


class RuntimeRevoke(NativeAPIView):
    """设备管理者可幂等撤销当前绑定和凭据投递。"""

    def post(self, request: Request, workspace_id: str, runtime_id: str) -> Response:
        self.body(request, "EmptyObject", _Empty)
        workspace, binding, grants = _mutation_target(
            request, workspace_id, runtime_id, manager=True
        )
        _update_runtime(
            request,
            workspace,
            binding,
            "runtime.revoked",
            trust="REVOKED",
            delivery=False,
            revoke=True,
        )
        return Response(runtime_directory_payload(binding, _users(grants), now()))

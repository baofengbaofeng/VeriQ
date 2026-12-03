"""工作区设备目录先限定成员、所有权和共享范围，再执行状态、搜索及分页，写入复用安装锁和审计事务。"""

from collections.abc import Callable
from datetime import datetime
from typing import Any

from django.db.models import (
    QuerySet,
)
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.agent.native_receipts import record_workspace_form_receipt
from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.devices.models import RuntimeBindingRow, RuntimeGrantRow
from srv.devices.services.runtime_directory_orm import (
    RUNTIME_STATUSES,
    runtime_directory_page,
    runtime_presence,
    workspace_runtime_rows,
)
from srv.devices.services.runtime_access_orm import (
    require_current_runtime_owner,
    runtime_active_members,
)
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, enums
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit


def runtime_directory_payload(
    binding: RuntimeBindingRow, grants: list[str], observed: datetime
) -> dict[str, Any]:
    """为登记、设备自身和工作区目录构造统一投影，使用同一观测时间决定在线状态并附带已核验共享信息。"""
    runtime = binding.runtime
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
        "status": runtime_presence(runtime, observed),
        **({"lastSeenAt": stamp(runtime.last_seen_at)} if runtime.has_last_seen_at else {}),
        "capabilities": runtime.capabilities,
        "capabilitiesSource": "DEVICE_REPORTED",
        "sharedWithWorkspace": binding.shared_with_workspace,
        "sharedWithUserIds": grants,
        "allowCredentialDelivery": binding.allow_credential_delivery,
        "canManage": binding.can_manage,
    }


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
    """在同一数据库快照读取设备可见范围、授权名单与投递配置，返回可管理标记等公开目录字段。"""

    def get(self, request: Request, workspace_id: str, runtime_id: str | None = None) -> Response:
        """验证工作区查看权限后按所有权和共享范围读取一个设备，或在授权结果上筛选、计数和分页。"""
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        observed = now()
        rows, grants, visibility = workspace_runtime_rows(
            native_state(request).alias, native_employee(request).business_id, workspace
        )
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
        selected, total = runtime_directory_page(rows, visibility, page, observed, excluded)
        if not selected:
            return Response(page.result([], total))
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
    """将工作区设备目录、共享、信任、凭据投递和撤销注册为生产 Django 方法回调，沿用员工鉴权。"""
    view = RuntimeDirectory.as_view()
    return {
        ("runtimes", "GET"): view,
        ("runtime", "GET"): view,
        ("runtime-grants", "PUT"): RuntimeGrants.as_view(),
        ("runtime-trust", "PUT"): RuntimeTrust.as_view(),
        ("runtime-delivery", "PUT"): RuntimeDelivery.as_view(),
        ("runtime-revoke", "POST"): RuntimeRevoke.as_view(),
    }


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
    rows, grants, _ = workspace_runtime_rows(
        native_state(request).alias, native_employee(request).business_id, workspace
    )
    return (
        workspace,
        _bound(rows, runtime_id, manager=manager),
        grants.filter(runtime_id=runtime_id),
    )


class _Grants(RequestSerializer[dict[str, Any]]):
    workspaceId = serializers.CharField(trim_whitespace=False)
    userIds = serializers.ListField(child=serializers.CharField(trim_whitespace=False))
    sharedWithWorkspace = serializers.BooleanField()


class _Delivery(RequestSerializer[dict[str, Any]]):
    allowCredentialDelivery = serializers.BooleanField()


class _Trust(_Delivery):
    trustStatus = serializers.CharField(trim_whitespace=False)


class _Empty(RequestSerializer[dict[str, Any]]):
    pass


class RuntimeGrants(NativeAPIView):
    """设备管理者可更新工作区共享和明确受众，改写共享范围的事务同时复位托管批准及凭据投递。"""

    def put(self, request: Request, workspace_id: str, runtime_id: str) -> Response:
        """验证设备管理权和执行权限，解析工作区内有效受众，并在安装事务内保存授权及审计结果。"""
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
    """系统管理员更新设备信任前复核所有者，托管批准要求已开启工作区共享或已登记共享受众。"""

    def put(self, request: Request, workspace_id: str, runtime_id: str) -> Response:
        """校验设备绑定与管理员角色，设置托管信任需所有者同意，同时开启凭据投递还须具有环境管理权。"""
        data = self.body(request, "RuntimeTrustWrite", _Trust)
        workspace, binding, grants = _mutation_target(request, workspace_id, runtime_id)
        if not native_employee(request).system_admin:
            raise Problem(
                403, "ADMIN_REQUIRED", "Only a system administrator can approve Runtime trust"
            )
        require_current_runtime_owner(native_state(request).alias, workspace, binding)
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
    """更新设备的显式凭据投递许可，开启时要求当前所有者仍有效且共享设备维持已批准的托管信任。"""

    def put(self, request: Request, workspace_id: str, runtime_id: str) -> Response:
        """在当前工作区核对环境管理权，按新的投递设置复核共享与信任条件，并返回更新后的设备信息。"""
        data = self.body(request, "RuntimeCredentialDeliveryWrite", _Delivery)
        workspace, binding, grants = _mutation_target(request, workspace_id, runtime_id)
        authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
        delivery = data["allowCredentialDelivery"]
        users = _users(grants)
        if delivery:
            require_current_runtime_owner(native_state(request).alias, workspace, binding)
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
    """设备管理者可重复提交撤销，在安装事务内让当前绑定和设备凭据授权失效，并关闭设备凭据投递。"""

    def post(self, request: Request, workspace_id: str, runtime_id: str) -> Response:
        """接受空请求对象并确认当前设备管理权，在安装事务写入撤销及首次审计，再返回设备目录表示。"""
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

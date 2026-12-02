"""Runtime 登记通过独立机器凭据和员工审批推进，在现行 MySQL 表上保留令牌及审计事务。"""

from base64 import b32encode
from collections.abc import Callable
from datetime import timedelta
from secrets import token_bytes, token_urlsafe
from typing import Any
from uuid import uuid4

from django.http import HttpResponseBase
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Permission
from .control_orm import (
    AuditRow,
    EmployeeRow,
    RuntimeBindingRow,
    RuntimeEnrollmentRow,
    RuntimeGrantRow,
    RuntimeRow,
    ServiceAccountRow,
    ServiceTokenRow,
    WorkspaceRow,
)
from .device_drf import issue_native_runtime_token
from .native_control import (
    NativeAPIView,
    NativeMachineAPIView,
    bind_native_machine,
    native_employee,
    native_state,
)
from .runtime_drf import (
    runtime_directory_payload,
    runtime_active_members,
    require_current_runtime_owner,
)
from .service import Problem, digest, now, stamp
from .workspace_drf import (
    authorize_workspace,
    record_workspace_audit,
    record_workspace_form_receipt,
)


class _Details(serializers.Serializer[dict[str, Any]]):
    name = serializers.CharField(max_length=160, trim_whitespace=False)
    capabilities = serializers.JSONField()


class _EnrollmentRequest(_Details):
    location = serializers.ChoiceField(choices=["CONNECTED_LOCAL"])


class _ServiceRequest(_Details):
    sharedWithWorkspace = serializers.BooleanField()


class _Inspection(serializers.Serializer[dict[str, Any]]):
    userCode = serializers.CharField(trim_whitespace=False)


class _Approval(_Inspection):
    workspaceId = serializers.CharField(trim_whitespace=False)
    private = serializers.BooleanField()
    sharedWithUserIds = serializers.ListField(child=serializers.CharField(trim_whitespace=False))


class _Poll(serializers.Serializer[dict[str, Any]]):
    deviceCode = serializers.CharField(max_length=128, trim_whitespace=False)


def _enrollment_for_user(request: Request, code: str) -> RuntimeEnrollmentRow:
    row = (
        RuntimeEnrollmentRow.objects.using(native_state(request).alias)
        .select_for_update()
        .filter(user_code_hash=digest(code), expires_at__gt=now(), consumed=False)
        .first()
    )
    if row is None:
        raise Problem(401, "ENROLLMENT_INVALID", "Enrollment is invalid or expired")
    if row.has_runtime_id:
        raise Problem(409, "ENROLLMENT_APPROVED", "Enrollment already approved")
    return row


def _create_binding(
    request: Request,
    *,
    name: str,
    capabilities: dict[str, Any],
    workspace_id: str,
    owner: EmployeeRow | ServiceAccountRow,
    shared: bool,
) -> RuntimeBindingRow:
    state = native_state(request)
    employee = isinstance(owner, EmployeeRow)
    runtime = RuntimeRow.objects.using(state.alias).create(
        business_id=str(uuid4()),
        name=name,
        capabilities=capabilities,
        location="CONNECTED_LOCAL" if employee else "MANAGED_CLOUD",
        trust_status="USER_REGISTERED",
        owner_user_id=owner.business_id if employee else "",
        has_owner_user_id=employee,
        owner_service_account_id="" if employee else owner.business_id,
        has_owner_service_account_id=not employee,
        created_by=state.actor,
        updated_by=state.actor,
    )
    return RuntimeBindingRow.objects.using(state.alias).create(
        runtime=runtime,
        workspace_id=workspace_id,
        shared_with_workspace=shared,
        allow_credential_delivery=False,
        active=True,
        created_by=state.actor,
        updated_by=state.actor,
    )


class EnrollmentRequest(NativeMachineAPIView):
    """建立限时登记，并只向设备返回分离的审批码和轮询密钥。"""

    def post(self, request: Request) -> Response:
        """按连接来源限流，在同一个写事务中保存登记摘要。"""
        data = self.body(request, "EnrollmentRequest", _EnrollmentRequest)
        state = native_state(request)
        observed = now()
        source = digest(request.META.get("REMOTE_ADDR") or "unknown")
        rows = RuntimeEnrollmentRow.objects.using(state.alias)
        if (
            rows.filter(
                request_hash=source, created_at__gt=observed - timedelta(minutes=10)
            ).count()
            >= 20
        ):
            raise Problem(429, "ENROLLMENT_RATE_LIMIT", "Try enrollment again after ten minutes")
        user_code = b32encode(token_bytes(8)).decode()[:12]
        device_code = token_urlsafe(32)
        row = rows.create(
            business_id=str(uuid4()),
            name=data["name"],
            capabilities=data["capabilities"],
            user_code_hash=digest(user_code),
            device_code_hash=digest(device_code),
            request_hash=source,
            created_at=observed,
            expires_at=observed + timedelta(minutes=10),
            created_by=state.actor,
            updated_by=state.actor,
        )
        return Response(
            {
                "id": row.business_id,
                "userCode": user_code,
                "deviceCode": device_code,
                "expiresAt": stamp(row.expires_at),
                "verificationUrl": state.public_url + "/runtimes",
                "intervalSeconds": 5,
            },
            status=201,
        )


class EnrollmentInspection(NativeAPIView):
    """使用员工会话查看尚未批准的登记摘要。"""

    def post(self, request: Request) -> Response:
        """审批码只返回设备名称和能力，保持设备轮询密钥不可见。"""
        data = self.body(request, "EnrollmentInspect", _Inspection)
        row = _enrollment_for_user(request, data["userCode"])
        return Response({"id": row.business_id, "name": row.name, "capabilities": row.capabilities})


class EnrollmentApproval(NativeAPIView):
    """员工审批、设备归属、共享和 Agent 表单回执作为同一个事务生效。"""

    def post(self, request: Request, enrollment_id: str) -> Response:
        """核对当前执行权限与共享人员，再绑定登记请求供设备单次领取。"""
        data = self.body(request, "EnrollmentApprove", _Approval)
        users: list[str] = data["sharedWithUserIds"]
        private = data["private"]
        if private and users:
            raise Problem(400, "INVALID_REQUEST", "Private registration cannot include shares")
        row = _enrollment_for_user(request, data["userCode"])
        if row.business_id != enrollment_id:
            raise Problem(401, "ENROLLMENT_INVALID", "Enrollment does not match code")
        workspace = authorize_workspace(
            request, data["workspaceId"], Permission.EXECUTE, write=True
        )
        state = native_state(request)
        targets = runtime_active_members(state.alias, workspace.business_id).filter(
            user_id__in=users
        )
        if users and targets.count() != len(users):
            raise Problem(
                422, "INVALID_REFERENCE", "Share target must be a current Workspace member"
            )
        binding = _create_binding(
            request,
            name=row.name,
            capabilities=row.capabilities,
            workspace_id=workspace.business_id,
            owner=native_employee(request),
            shared=not private and not users,
        )
        RuntimeGrantRow.objects.using(state.alias).bulk_create(
            [
                RuntimeGrantRow(
                    runtime_id=binding.runtime_id,
                    workspace_id=binding.workspace_id,
                    user_id=user_id,
                    created_by=state.actor,
                    updated_by=state.actor,
                )
                for user_id in users
            ]
        )
        row.runtime_id, row.has_runtime_id, row.updated_by = binding.runtime_id, True, state.actor
        row.save(using=state.alias, update_fields=["runtime_id", "has_runtime_id", "updated_by"])
        record_workspace_audit(request, workspace, "runtime.grants_changed", binding.runtime_id)
        record_workspace_audit(request, workspace, "runtime.enrolled", binding.runtime_id)
        record_workspace_form_receipt(
            request,
            workspace.business_id,
            "runtime.enrolled",
            binding.runtime_id,
            capability="DEVICE_ACCESS",
        )
        binding.can_manage = True
        return Response(runtime_directory_payload(binding, sorted(users), now()))


async def _approval_pending() -> HttpResponseBase | None:
    raise Problem(409, "ENROLLMENT_PENDING", "Waiting for owner approval")


class EnrollmentPoll(NativeMachineAPIView):
    """设备轮询在审批前提交节流时间，审批后原子消费登记并签发凭据。"""

    def post(self, request: Request) -> Response:
        """仅接受当前轮询密钥，并于签发前核对所有者和工作区仍有资格。"""
        data = self.body(request, "EnrollmentPoll", _Poll)
        state = native_state(request)
        observed = now()
        row = (
            RuntimeEnrollmentRow.objects.using(state.alias)
            .select_for_update()
            .filter(
                device_code_hash=digest(data["deviceCode"]), expires_at__gt=observed, consumed=False
            )
            .first()
        )
        if row is None:
            raise Problem(401, "ENROLLMENT_INVALID", "Enrollment is invalid or expired")
        if not row.has_runtime_id:
            if row.has_last_polled_at and row.last_polled_at > observed - timedelta(seconds=5):
                raise Problem(429, "ENROLLMENT_SLOW_DOWN", "Poll at most once every five seconds")
            row.last_polled_at, row.has_last_polled_at = observed, True
            row.save(using=state.alias, update_fields=["last_polled_at", "has_last_polled_at"])
            state.after_commit = _approval_pending
            return Response({})
        binding = (
            RuntimeBindingRow.objects.using(state.alias)
            .select_related("runtime")
            .get(runtime_id=row.runtime_id)
        )
        workspace = (
            WorkspaceRow.objects.using(state.alias).filter(business_id=binding.workspace_id).first()
        )
        if workspace is None:
            raise Problem(401, "DEVICE_REVOKED", "Runtime owner or Workspace is inactive")
        require_current_runtime_owner(request, workspace, binding)
        bind_native_machine(state, "RUNTIME", binding.runtime_id, workspace_id=binding.workspace_id)
        row.consumed, row.updated_by = True, state.actor
        row.save(using=state.alias, update_fields=["consumed", "updated_by"])
        return Response(issue_native_runtime_token(request, binding))


class ServiceEnrollment(NativeMachineAPIView):
    """只在单次且用途正确的服务账号令牌所绑定的工作区内登记云端设备。"""

    def post(self, request: Request) -> Response:
        """在同一安装锁事务中验证并消费登记令牌，创建绑定、凭据和审计。"""
        data = self.body(request, "ServiceEnrollmentRequest", _ServiceRequest)
        secret = request.headers.get("Authorization", "")
        if not secret.startswith("Bearer ") or not 43 <= len(secret[7:]) <= 128:
            raise Problem(401, "SERVICE_TOKEN_INVALID", "Valid service enrollment token required")
        state = native_state(request)
        token = (
            ServiceTokenRow.objects.using(state.alias)
            .select_for_update()
            .filter(
                token_hash=digest(secret[7:]),
                purpose="RUNTIME_ENROLLMENT",
                expires_at__gt=now(),
                has_consumed_at=False,
                has_revoked_at=False,
            )
            .first()
        )
        account = (
            ServiceAccountRow.objects.using(state.alias)
            .filter(business_id=token.service_account_id, disabled=False)
            .first()
            if token is not None
            else None
        )
        if token is None or account is None:
            raise Problem(
                401, "SERVICE_TOKEN_INVALID", "Service enrollment token is expired or revoked"
            )
        workspace = (
            WorkspaceRow.objects.using(state.alias)
            .filter(business_id=account.workspace_id, archived=False)
            .first()
        )
        if workspace is None:
            bind_native_machine(state, "SERVICE", account.business_id)
            raise Problem(401, "SERVICE_TOKEN_INVALID", "Workspace is inactive")
        bind_native_machine(
            state, "SERVICE", account.business_id, workspace_id=workspace.business_id
        )
        token.consumed_at, token.has_consumed_at, token.updated_by = now(), True, state.actor
        token.save(
            using=state.alias, update_fields=["consumed_at", "has_consumed_at", "updated_by"]
        )
        binding = _create_binding(
            request,
            name=data["name"],
            capabilities=data["capabilities"],
            workspace_id=workspace.business_id,
            owner=account,
            shared=data["sharedWithWorkspace"],
        )
        AuditRow.objects.using(state.alias).create(
            business_id=str(uuid4()),
            action="runtime.service_enrolled",
            target_id=binding.runtime_id,
            has_target_id=True,
            workspace_id=workspace.business_id,
            has_workspace_id=True,
            actor_id="",
            has_actor_id=False,
            created_at=now(),
            created_by=state.actor,
            updated_by=state.actor,
        )
        return Response(issue_native_runtime_token(request, binding), status=201)


def enrollment_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """生产 Django 路由使用分离的员工审批和机器登记回调。"""
    return {
        ("enrollment-request", "POST"): EnrollmentRequest.as_view(),
        ("enrollment-inspect", "POST"): EnrollmentInspection.as_view(),
        ("enrollment-approve", "POST"): EnrollmentApproval.as_view(),
        ("enrollment-poll", "POST"): EnrollmentPoll.as_view(),
        ("service-enroll", "POST"): ServiceEnrollment.as_view(),
    }

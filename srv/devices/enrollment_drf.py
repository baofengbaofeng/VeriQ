"""Runtime enrollment advances through an independent machine credential and employee approval, preserving tokens.

Audit transactions on current MySQL tables.
"""

from base64 import b32encode
from collections.abc import Callable
from dataclasses import dataclass
from datetime import timedelta
from secrets import token_bytes, token_urlsafe
from typing import Any
from uuid import uuid4

from django.http import HttpResponseBase
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.accounts.models import EmployeeRow
from srv.agent.native_receipts import record_workspace_form_receipt
from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.devices.device_drf import issue_native_runtime_token
from srv.devices.models import RuntimeBindingRow, RuntimeEnrollmentRow, RuntimeGrantRow, RuntimeRow
from srv.devices.runtime_drf import runtime_directory_payload
from srv.devices.services.runtime_access_orm import (
    require_current_runtime_owner,
    runtime_active_members,
)
from srv.operations.domain_audit_orm import record_domain_audit
from srv.transport.native_control import (
    NativeAPIView,
    NativeMachineAPIView,
    bind_native_machine,
    native_employee,
    native_state,
)
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import ServiceAccountRow, ServiceTokenRow, WorkspaceRow
from srv.workspaces.services.access_orm import active_token_account
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit


class _Details(RequestSerializer[dict[str, Any]]):
    name = serializers.CharField(max_length=160, trim_whitespace=False)
    capabilities = serializers.JSONField()


class _EnrollmentRequest(_Details):
    location = serializers.ChoiceField(choices=["CONNECTED_LOCAL"])


class _ServiceRequest(_Details):
    sharedWithWorkspace = serializers.BooleanField()


class _Inspection(RequestSerializer[dict[str, Any]]):
    userCode = serializers.CharField(trim_whitespace=False)


class _Approval(_Inspection):
    workspaceId = serializers.CharField(trim_whitespace=False)
    private = serializers.BooleanField()
    sharedWithUserIds = serializers.ListField(child=serializers.CharField(trim_whitespace=False))


class _Poll(RequestSerializer[dict[str, Any]]):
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


@dataclass(frozen=True)
class _EnrolledDevice:
    """Use the requested device name and advertised capabilities when creating its first binding."""

    name: str
    capabilities: dict[str, Any]


def _create_binding(
    request: Request,
    *,
    device: _EnrolledDevice,
    workspace_id: str,
    owner: EmployeeRow | ServiceAccountRow,
    shared: bool,
) -> RuntimeBindingRow:
    state = native_state(request)
    employee = isinstance(owner, EmployeeRow)
    runtime = RuntimeRow.objects.using(state.alias).create(
        business_id=str(uuid4()),
        name=device.name,
        capabilities=device.capabilities,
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
    """Accept enrollment requests from local devices, issue time-limited secrets separately for employee approval.

    Device polling, and store both digests in the database.
    """

    def post(self, request: Request) -> Response:
        """Rate-limit by connection source within ten minutes, save the approval code and polling credential digests.

        Return the verification page and recommended polling interval.
        """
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
    """Before approval, an employee queries a pending enrollment by approval code.

    Verifying the enrollment is still valid and returning the device name and declared capabilities.
    """

    def post(self, request: Request) -> Response:
        """Validate the approval code in the current employee's request and return the enrollment ID, device name.

        Capabilities for the owner to confirm the source.
        """
        data = self.body(request, "EnrollmentInspect", _Inspection)
        row = _enrollment_for_user(request, data["userCode"])
        return Response({"id": row.business_id, "name": row.name, "capabilities": row.capabilities})


class EnrollmentApproval(NativeAPIView):
    """The current employee approves device ownership, workspace sharing, and explicit audience; binding, domain audit.

    Form receipt take effect in the same transaction.
    """

    def post(self, request: Request, enrollment_id: str) -> Response:
        """Verify the approval code against the path enrollment ID, employee execution permission.

        Shared member state, then create a binding for the device to claim once.
        """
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
            device=_EnrolledDevice(row.name, row.capabilities),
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
    """The device waits for approval with an independent polling credential.

    The pending state first commits the throttle time, and an approved enrollment is atomically consumed when issuing
    the token.
    """

    def post(self, request: Request) -> Response:
        """Verify the unconsumed, unexpired polling credential; after approval, re-check that the workspace.

        Device owner are still eligible, then issue the device token.
        """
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
        require_current_runtime_owner(native_state(request).alias, workspace, binding)
        bind_native_machine(state, "RUNTIME", binding.runtime_id, workspace_id=binding.workspace_id)
        row.consumed, row.updated_by = True, state.actor
        row.save(using=state.alias, update_fields=["consumed", "updated_by"])
        return Response(issue_native_runtime_token(request, binding))


class ServiceEnrollment(NativeMachineAPIView):
    """A cloud device with a single-use service enrollment token establishes a workspace binding.

    Both the owning service account and target workspace must be currently usable.
    """

    def post(self, request: Request) -> Response:
        """Verify the token purpose, lifetime, and consumption state.

        Consume the enrollment token within the installation lock, and write the device binding, credential, and domain
        audit.
        """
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
        account = active_token_account(state.alias, token)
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
            device=_EnrolledDevice(data["name"], data["capabilities"]),
            workspace_id=workspace.business_id,
            owner=account,
            shared=data["sharedWithWorkspace"],
        )
        record_domain_audit(
            state.alias,
            state.actor,
            "runtime.service_enrolled",
            binding.runtime_id,
            workspace_id=workspace.business_id,
        )
        return Response(issue_native_runtime_token(request, binding), status=201)


def enrollment_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Register production callbacks for local enrollment and polling, employee inspection and approval.

    Service account enrollment, preserving machine and employee authentication respectively.
    """
    return {
        ("enrollment-request", "POST"): EnrollmentRequest.as_view(),
        ("enrollment-inspect", "POST"): EnrollmentInspection.as_view(),
        ("enrollment-approve", "POST"): EnrollmentApproval.as_view(),
        ("enrollment-poll", "POST"): EnrollmentPoll.as_view(),
        ("service-enroll", "POST"): ServiceEnrollment.as_view(),
    }

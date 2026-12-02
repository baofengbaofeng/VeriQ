"""Runtime 激活和心跳使用持安装锁的原生事务核对当前租约、围栏与发起人授权。"""

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from hmac import compare_digest
import json
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .artifact_orm import database_utc, read_native_artifact
from .auth.authorization import Actor, Authorization, Permission, WorkspaceScope
from .auth.role_policy import RolePolicy
from .control_orm import (
    AttemptRow,
    CaseExecutionRow,
    EmployeeRow,
    JobRow,
    RunRow,
    RuntimeBindingRow,
    RuntimeGrantRow,
    ServiceAccountRow,
    ServiceTokenRow,
    WorkspaceRow,
)
from .credentials.resolve import CredentialProofTransport
from .device_drf import require_native_device
from .native_control import NativeMachineAPIView, native_state
from .run_drf import execution_bearer, require_plan, require_plan_runtime
from .runtime_drf import require_current_runtime_owner, runtime_active_members
from .service import Problem, digest, stamp

_PHASES = ("LEASED", "PREPARING", "RUNNING", "CLEANING", "FINALIZING")


class _LeaseProof(serializers.Serializer[dict[str, Any]]):
    leaseToken = serializers.CharField(trim_whitespace=False)
    fencingToken = serializers.JSONField()


class _Heartbeat(_LeaseProof):
    progress = serializers.JSONField()


@dataclass(frozen=True)
class AttemptAuthority:
    """同一事务中已与当前设备及工作区匹配的 Attempt 和执行上下文。"""

    attempt: AttemptRow
    job: JobRow
    workspace: WorkspaceRow
    binding: RuntimeBindingRow
    run: RunRow | None


def _require_employee_dispatch(
    request: Request, workspace: WorkspaceRow, job: JobRow, binding: RuntimeBindingRow
) -> None:
    alias = native_state(request).alias
    initiator = job.initiator_user_id
    if not EmployeeRow.objects.using(alias).filter(business_id=initiator, disabled=False).exists():
        raise Problem(403, "REQUESTER_REVOKED", "Execution requester authorization is inactive")
    role = (
        runtime_active_members(alias, workspace.business_id)
        .filter(user_id=initiator)
        .values_list("role", flat=True)
        .first()
    )
    if role is None:
        raise Problem(403, "WORKSPACE_FORBIDDEN", "Workspace permission required")
    permissions = RolePolicy.load(workspace.role_policy).grants(role)
    scope = WorkspaceScope(workspace.business_id)
    actor = Actor(initiator, workspace.business_id, role, permissions=permissions)
    Authorization.require(actor, scope, Permission.EXECUTE)
    if workspace.archived:
        raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")
    Authorization.require(actor, scope, Permission.VIEW)
    runtime = binding.runtime
    manages = runtime.has_owner_user_id and runtime.owner_user_id == initiator
    if runtime.has_owner_service_account_id and Permission.MANAGE_WORKSPACE in permissions:
        manages = (
            ServiceAccountRow.objects.using(alias)
            .filter(
                business_id=runtime.owner_service_account_id, workspace_id=workspace.business_id
            )
            .exists()
        )
    if (
        not (manages or binding.shared_with_workspace)
        and not RuntimeGrantRow.objects.using(alias)
        .filter(
            workspace_id=workspace.business_id, runtime_id=binding.runtime_id, user_id=initiator
        )
        .exists()
    ):
        raise Problem(403, "PRIVATE_RUNTIME_FORBIDDEN", "Runtime owner consent required")
    require_current_runtime_owner(request, workspace, binding)


def require_native_requester(
    request: Request,
    workspace: WorkspaceRow,
    job: JobRow,
    binding: RuntimeBindingRow,
    run: RunRow | None,
) -> None:
    """重新核对当前设备获得原始员工、计划执行令牌或维护令牌的派发授权。"""
    if not job.has_requester_service_token_id:
        _require_employee_dispatch(request, workspace, job, binding)
        return
    alias = native_state(request).alias
    tokens = ServiceTokenRow.objects.using(alias).filter(business_id=job.requester_service_token_id)
    plan_id = (
        job.required_capabilities.get("revalidationPlanId") if job.kind == "VALIDATE" else None
    )
    if job.kind == "TEST":
        if (
            run is None
            or not run.has_plan_id
            or not run.has_requester_service_token_id
            or run.requester_service_token_id != job.requester_service_token_id
        ):
            raise Problem(403, "REQUESTER_REVOKED", "Frozen service plan association required")
        plan_id = run.plan_id
    if plan_id:
        bearer = execution_bearer(alias, tokens)
        plan = require_plan(alias, workspace, bearer, plan_id, "trigger")
        require_plan_runtime(request, workspace, plan, bearer, binding)
        return

    if job.kind == "CLEANUP" and binding.active and binding.shared_with_workspace:
        token = tokens.filter(
            purpose="MAINTENANCE", has_revoked_at=False, expires_at__gt=database_utc(alias)
        ).first()
        if token is not None and "fixture-cleanups/reconcile" in (token.operation_scopes or []):
            if (
                ServiceAccountRow.objects.using(alias)
                .filter(
                    business_id=token.service_account_id,
                    workspace_id=workspace.business_id,
                    disabled=False,
                )
                .exists()
            ):
                return
    raise Problem(
        403, "REQUESTER_REVOKED", "Current scoped maintenance grant and shared Runtime required"
    )


def require_native_attempt(
    request: Request,
    attempt_id: str,
    proof: CredentialProofTransport,
    *,
    active: bool = True,
    requester: bool = True,
) -> AttemptAuthority:
    """在安装事务内核对设备绑定、当前 Job、围栏、租约、期限及可选的激活与发起人授权。"""
    alias = native_state(request).alias
    binding, _ = require_native_device(request, proof.authorization)
    attempt = (
        AttemptRow.objects.using(alias)
        .filter(
            workspace_id=binding.workspace_id, runtime_id=binding.runtime_id, business_id=attempt_id
        )
        .first()
    )
    if attempt is None:
        raise Problem(403, "ATTEMPT_FORBIDDEN", "Attempt is not assigned to this Runtime")
    job = JobRow.objects.using(alias).get(
        workspace_id=binding.workspace_id, business_id=attempt.job_id
    )
    workspace = WorkspaceRow.objects.using(alias).get(business_id=binding.workspace_id)
    run = (
        RunRow.objects.using(alias)
        .filter(workspace_id=binding.workspace_id, business_id=job.run_id)
        .first()
        if job.has_run_id
        else None
    )
    if requester:
        require_native_requester(request, workspace, job, binding, run)
    if (
        attempt.fencing_token != proof.fencing_token
        or job.fence != proof.fencing_token
        or job.active_attempt_id != attempt.business_id
        or not compare_digest(attempt.lease_token_hash, digest(proof.lease_token))
    ):
        raise Problem(409, "STALE_FENCE", "Attempt proof is no longer current")
    if attempt.lease_expires_at <= database_utc(alias) or attempt.phase == "FINISHED":
        raise Problem(409, "LEASE_EXPIRED", "Expired lease cannot authorize work")
    if active and not attempt.has_activated_at:
        raise Problem(409, "ACTIVATION_REQUIRED", "Activate before any execution side effect")
    return AttemptAuthority(attempt, job, workspace, binding, run)


def _body_proof(request: Request, data: dict[str, Any]) -> CredentialProofTransport:
    return CredentialProofTransport.parse(
        request.headers.get("Authorization", ""), data["leaseToken"], str(data["fencingToken"])
    )


def native_attempt_header_proof(request: Request) -> CredentialProofTransport:
    """解析设备 Bearer、租约与围栏头，沿用统一的证明边界和错误码。"""
    return CredentialProofTransport.parse(
        request.headers.get("Authorization", ""),
        request.headers.get("X-VeriQ-Lease-Token", ""),
        request.headers.get("X-VeriQ-Fencing-Token", ""),
    )


def _activation_record(alias: str, scope: AttemptAuthority) -> dict[str, Any]:
    job, binding = scope.job, scope.binding
    runtime = binding.runtime
    snapshot = json.loads(read_native_artifact(alias, job.workspace_id, job.snapshot_hash).content)
    grants = RuntimeGrantRow.objects.using(alias).filter(
        workspace_id=job.workspace_id, runtime_id=runtime.business_id
    )
    formal = bool(
        job.case_execution_id
        and runtime.trust_status == "MANAGED"
        and CaseExecutionRow.objects.using(alias)
        .filter(
            workspace_id=job.workspace_id,
            run_id=job.run_id,
            business_id=job.case_execution_id,
            has_published_case_version_id=True,
        )
        .exists()
    )
    return {
        "runtimeId": runtime.business_id,
        "trustStatus": runtime.trust_status,
        "source": runtime.location,
        "workspaceId": job.workspace_id,
        "requesterId": job.initiator_user_id,
        "ownerUserId": runtime.owner_user_id if runtime.has_owner_user_id else None,
        "sharedWithUserIds": list(grants.order_by("user_id").values_list("user_id", flat=True)),
        "credentialDeliveryAllowed": binding.allow_credential_delivery,
        "credentialDeliveryRequired": bool(snapshot.get("secretVersions")),
        "bindingActive": binding.active,
        "sharedWithWorkspace": binding.shared_with_workspace,
        "requesterAuthorized": True,
        "dirty": False,
        "formalEligible": formal,
    }


class Activate(NativeMachineAPIView):
    """记录一次已认证的激活及正式性所需的授权和快照证据。"""

    def post(self, request: Request, attempt_id: str) -> Response:
        data = self.body(request, "LeaseProofRequest", _LeaseProof)
        scope = require_native_attempt(
            request, attempt_id, _body_proof(request, data), active=False
        )
        attempt, job = scope.attempt, scope.job
        if job.state == "CANCEL_REQUESTED":
            raise Problem(409, "CANCEL_REQUESTED", "Execution was cancelled")
        if attempt.has_activated_at:
            raise Problem(
                409,
                "ATTEMPT_ALREADY_ACTIVATED",
                "Activation has already been acknowledged; reconcile local process state",
            )
        state = native_state(request)
        attempt.activated_at_value = database_utc(state.alias)
        attempt.execution_provenance = _activation_record(state.alias, scope)
        attempt.has_activated_at, attempt.phase, attempt.updated_by = True, "PREPARING", state.actor
        attempt.save(
            using=state.alias,
            update_fields=[
                "activated_at_value",
                "has_activated_at",
                "execution_provenance",
                "phase",
                "updated_by",
            ],
        )
        job.state, job.updated_by = "RUNNING", state.actor
        job.save(using=state.alias, update_fields=["state", "updated_by"])
        return Response(
            {
                "attemptId": attempt.business_id,
                "activated": True,
                "fencingToken": attempt.fencing_token,
            }
        )


def _cancel_heartbeat(
    request: Request, authority: AttemptAuthority, observed: datetime
) -> tuple[bool, bool]:
    state = native_state(request)
    job, run = authority.job, authority.run
    if run is not None:
        cancel = (
            job.state == "CANCEL_REQUESTED"
            or run.state == "CANCEL_REQUESTED"
            or run.created_at + timedelta(minutes=30) <= observed
        )
        if cancel and run.state != "CANCEL_REQUESTED":
            run.state, run.updated_by = "CANCEL_REQUESTED", state.actor
            run.save(using=state.alias, update_fields=["state", "updated_by"])
    else:
        cancel = job.state == "CANCEL_REQUESTED"
    requester_allowed = True
    try:
        require_native_requester(request, authority.workspace, job, authority.binding, run)
    except Problem:
        requester_allowed, cancel = False, True
    if cancel and job.state != "CANCEL_REQUESTED":
        job.state, job.updated_by = "CANCEL_REQUESTED", state.actor
        job.save(using=state.alias, update_fields=["state", "updated_by"])
    return cancel, requester_allowed


class Heartbeat(NativeMachineAPIView):
    """合法设备更新尝试状态，同时按当前授权与运行预算决定是否续租。"""

    def post(self, request: Request, attempt_id: str) -> Response:
        """仅显式取消且仍在原有期限内的已激活测试继续拥有页面清理许可。"""
        data = self.body(request, "HeartbeatRequest", _Heartbeat)
        scope = require_native_attempt(
            request, attempt_id, _body_proof(request, data), active=False, requester=False
        )
        attempt, run = scope.attempt, scope.run
        phase = data["progress"]["phase"]
        if (not attempt.has_activated_at and phase != "LEASED") or _PHASES.index(
            phase
        ) < _PHASES.index(attempt.phase):
            raise Problem(
                409, "INVALID_PHASE", "Heartbeat cannot activate or regress Attempt phase"
            )
        state = native_state(request)
        explicit = (
            run is not None
            and run.state == "CANCEL_REQUESTED"
            and run.reason_code == "USER_CANCELLED"
        )
        deadline = run.created_at + timedelta(minutes=30) if run is not None else None
        cancel, requester_allowed = _cancel_heartbeat(request, scope, database_utc(state.alias))
        current = database_utc(state.alias)
        fields = []
        if attempt.phase != phase:
            attempt.phase = phase
            fields.append("phase")
        if not cancel:
            runtime = scope.binding.runtime
            runtime.last_seen_at, runtime.has_last_seen_at, runtime.updated_by = (
                current,
                True,
                state.actor,
            )
            runtime.save(
                using=state.alias, update_fields=["last_seen_at", "has_last_seen_at", "updated_by"]
            )
            expires = current + timedelta(seconds=60)
            attempt.lease_expires_at = min(expires, deadline) if deadline is not None else expires
            fields.append("lease_expires_at")
        if fields:
            attempt.updated_by = state.actor
            attempt.save(using=state.alias, update_fields=[*fields, "updated_by"])
        cleanup = (
            explicit
            and requester_allowed
            and scope.job.kind == "TEST"
            and attempt.has_activated_at
            and phase in {"PREPARING", "RUNNING", "CLEANING"}
            and deadline is not None
            and current < min(deadline, attempt.lease_expires_at)
        )
        return Response(
            {
                "leaseExpiresAt": stamp(attempt.lease_expires_at),
                "cancelRequested": cancel,
                **({"pageCleanupAllowed": True} if cleanup else {}),
                "serverTime": stamp(current),
                "leaseDurationMs": max(
                    0, int((attempt.lease_expires_at - current).total_seconds() * 1000)
                ),
            }
        )


def attempt_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """绑定原生 Runtime 尝试操作。"""
    return {("activate", "POST"): Activate.as_view(), ("heartbeat", "POST"): Heartbeat.as_view()}

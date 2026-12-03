"""Runtime 激活和心跳使用持安装锁的原生事务核对当前租约、围栏与发起人授权。"""

import json
from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.core.clock import stamp
from srv.core.problem import Problem
from srv.devices.models import RuntimeGrantRow
from srv.execution.attempt_proof import CredentialProofTransport
from srv.execution.models import CaseExecutionRow
from srv.execution.native_attempt_access import require_native_attempt
from srv.execution.services.attempt_access_orm import AttemptAuthority, require_native_requester
from srv.persistence.django_orm import database_utc
from srv.reports.artifact_orm import read_native_artifact
from srv.transport.native_control import NativeMachineAPIView, native_state
from srv.transport.serializers import RequestSerializer

_PHASES = ("LEASED", "PREPARING", "RUNNING", "CLEANING", "FINALIZING")


class _LeaseProof(RequestSerializer[dict[str, Any]]):
    leaseToken = serializers.CharField(trim_whitespace=False)
    fencingToken = serializers.JSONField()


class _Heartbeat(_LeaseProof):
    progress = serializers.JSONField()


def _body_proof(request: Request, data: dict[str, Any]) -> CredentialProofTransport:
    return CredentialProofTransport.parse(
        request.headers.get("Authorization", ""), data["leaseToken"], str(data["fencingToken"])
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
    """确认设备和发起人仍有资格后登记首次激活，在同一写事务保存冻结执行来源与当前授权事实。"""

    def post(self, request: Request, attempt_id: str) -> Response:
        """核对租约及围栏并拒绝已激活或已请求取消的状态，以数据库时钟登记激活并推进作业状态。"""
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
        require_native_requester(
            native_state(request).alias, authority.workspace, job, authority.binding, run
        )
    except Problem:
        requester_allowed, cancel = False, True
    if cancel and job.state != "CANCEL_REQUESTED":
        job.state, job.updated_by = "CANCEL_REQUESTED", state.actor
        job.save(using=state.alias, update_fields=["state", "updated_by"])
    return cancel, requester_allowed


class Heartbeat(NativeMachineAPIView):
    """按当前租约、阶段及发起人资格处理心跳，在运行预算内续租并及时传播取消与有限清理权限。"""

    def post(self, request: Request, attempt_id: str) -> Response:
        """检查阶段单向推进及原租约，显式取消的已激活测试仅在有效时限和原发起人授权内允许页面清理。"""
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
            # Django 外键已经解析到 RuntimeRow，通过同一连接更新这台现行设备的活动时间。
            runtime.save(  # pylint: disable=no-member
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
    """将激活和心跳装配到已发布 Runtime 路径，统一使用原生设备凭据、租约证明和安装事务。"""
    return {("activate", "POST"): Activate.as_view(), ("heartbeat", "POST"): Heartbeat.as_view()}

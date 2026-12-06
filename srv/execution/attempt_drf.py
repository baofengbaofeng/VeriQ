"""Runtime activation and heartbeat use installation-locked native transactions.

They check the current lease, fence, and initiator authorization.
"""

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
from srv.transport.native_control import NativeMachineAPIView, NativeRequestState, native_state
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
    """After confirming device and initiator eligibility, register the first activation.

    The same write transaction saves the frozen execution source and current authorization facts.
    """

    def post(self, request: Request, attempt_id: str) -> Response:
        """Check the lease and fence and reject already-activated or cancellation-requested states.

        Register activation with the database clock and advance the job state.
        """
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


def _record_heartbeat(
    state: NativeRequestState,
    scope: AttemptAuthority,
    phase: str,
    current: datetime,
    *,
    renew: bool,
) -> None:
    attempt = scope.attempt
    fields = []
    if attempt.phase != phase:
        attempt.phase = phase
        fields.append("phase")
    if renew:
        runtime = scope.binding.runtime
        runtime.last_seen_at, runtime.has_last_seen_at, runtime.updated_by = (
            current,
            True,
            state.actor,
        )
        # The Django foreign key has already resolved to RuntimeRow; update this current
        # device's activity time through the same connection.
        runtime.save(  # pylint: disable=no-member
            using=state.alias, update_fields=["last_seen_at", "has_last_seen_at", "updated_by"]
        )
        deadline = scope.run.created_at + timedelta(minutes=30) if scope.run is not None else None
        expires = current + timedelta(seconds=60)
        attempt.lease_expires_at = min(expires, deadline) if deadline is not None else expires
        fields.append("lease_expires_at")
    if fields:
        attempt.updated_by = state.actor
        attempt.save(using=state.alias, update_fields=[*fields, "updated_by"])


class Heartbeat(NativeMachineAPIView):
    """Handle heartbeats by current lease, phase, and initiator eligibility.

    Renew within the run budget and promptly propagate cancellation and limited cleanup permission.
    """

    def post(self, request: Request, attempt_id: str) -> Response:
        """Check one-way phase advancement and the original lease.

        Page cleanup for an explicitly cancelled activated test is allowed only within the valid
        deadline and original initiator authorization.
        """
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
        _record_heartbeat(state, scope, phase, current, renew=not cancel)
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
    """Assemble activation and heartbeat on published Runtime paths.

    Native device credentials, lease proof, and installation transactions apply uniformly.
    """
    return {("activate", "POST"): Activate.as_view(), ("heartbeat", "POST"): Heartbeat.as_view()}

"""Verify attempts by current device, workspace, lease, and fence.

Recheck in-flight execution eligibility under the original employee or service authorization.
"""

from dataclasses import dataclass
from hmac import compare_digest

from srv.accounts.auth.authorization import Actor, Authorization, Permission, WorkspaceScope
from srv.accounts.auth.role_policy import RolePolicy
from srv.accounts.models import EmployeeRow
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.devices.models import RuntimeBindingRow, RuntimeGrantRow
from srv.devices.services.runtime_access_orm import (
    require_current_runtime_owner,
    runtime_active_members,
)
from srv.execution.attempt_proof import CredentialProofTransport
from srv.execution.models import AttemptRow, JobRow, RunRow
from srv.execution.services.run_access_orm import (
    execution_bearer,
    require_plan,
    require_plan_runtime,
)
from srv.persistence.django_orm import database_utc
from srv.workspaces.models import ServiceAccountRow, ServiceTokenRow, WorkspaceRow


@dataclass(frozen=True)
class AttemptAuthority:
    """Store the attempt, job, and run checked by device and workspace in the same transaction.

    Activation, heartbeat, and frozen reads reuse them.
    """

    attempt: AttemptRow
    job: JobRow
    workspace: WorkspaceRow
    binding: RuntimeBindingRow
    run: RunRow | None


def _require_employee_dispatch(
    alias: str, workspace: WorkspaceRow, job: JobRow, binding: RuntimeBindingRow
) -> None:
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
    require_current_runtime_owner(alias, workspace, binding)


def require_native_requester(
    alias: str,
    workspace: WorkspaceRow,
    job: JobRow,
    binding: RuntimeBindingRow,
    run: RunRow | None,
) -> None:
    """Recheck dispatch eligibility under the original initiating employee, execution token, or maintenance token.

    The current binding must also satisfy that principal's device access rules.
    """
    if not job.has_requester_service_token_id:
        _require_employee_dispatch(alias, workspace, job, binding)
        return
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
        require_plan_runtime(alias, workspace, plan, bearer, binding)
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


def verify_attempt(
    alias: str,
    binding: RuntimeBindingRow,
    attempt_id: str,
    proof: CredentialProofTransport,
    *,
    active: bool = True,
    requester: bool = True,
) -> AttemptAuthority:
    """Check device binding, current Job, fence, lease, and deadline.

    Optional activation and initiator authorization are checked in the installation transaction.
    """
    authority = assigned_attempt(alias, binding, attempt_id, requester=requester)
    require_attempt_proof(alias, authority, proof, active=active)
    return authority


def assigned_attempt(
    alias: str, binding: RuntimeBindingRow, attempt_id: str, *, requester: bool = True
) -> AttemptAuthority:
    """Read the attempt, dispatched job, and run for the current device and workspace.

    Completion replay can recheck the initiator without reissuing a terminated lease.
    """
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
        require_native_requester(alias, workspace, job, binding, run)
    return AttemptAuthority(attempt, job, workspace, binding, run)


def require_attempt_proof(
    alias: str, authority: AttemptAuthority, proof: CredentialProofTransport, *, active: bool = True
) -> None:
    """Grant execution permission only when the current fence, lease digest, and database deadline all match.

    New business facts usually also require the device to be activated.
    """
    attempt, job = authority.attempt, authority.job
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

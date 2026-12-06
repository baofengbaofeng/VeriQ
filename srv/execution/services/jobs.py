"""Current device claims check authorization, frozen candidates, and capacity.

Native installation transactions also check claim receipts, and the original request ID recovers an
unconfirmed response.
"""

import secrets
from collections.abc import Awaitable, Callable, Iterator
from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256
from typing import Any
from uuid import UUID, uuid4

from django.db import transaction
from django.db.models import CharField, Q
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast

from srv.config.settings import Settings
from srv.core.clock import stamp
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.devices.models import RuntimeBindingRow, RuntimeRow
from srv.execution.models import AttemptRow, CaseExecutionRow, ClaimReceiptRow, JobRow, RunRow
from srv.execution.services.attempt_access_orm import require_native_requester
from srv.execution.services.candidate_sources_orm import CandidateSources, FROZEN_JOB_FIELDS
from srv.execution.services.capacity_orm import (
    available_pools,
    reservations_match,
    reserve_capacity,
)
from srv.execution.services.compilation_provenance import validation_origin_matches
from srv.execution.services.revalidation_orm import (
    RevalidationRequest,
    ValidatedBundle,
    revalidate_bundle,
)
from srv.execution.services.settlement_orm import (
    LeaseSettlement,
    aggregate_run,
    expire_lease,
    has_execution_record,
    unactivated_lease,
)
from srv.notifications.notification_write_orm import record_run_transition
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.db import Database
from srv.persistence.django_orm import database_utc
from srv.persistence.optional_values import ABSENT_TIME
from srv.resources.datasets.services.connected_datasets import pending_validation
from srv.workspaces.models import WorkspaceRow

_FENCE_MAX = 9007199254740991
_LEASE = timedelta(seconds=60)
_RUN_BUDGET = timedelta(minutes=30)
_INTEGRITY_ERRORS = {"COMPILED_PROVENANCE_REQUIRED", "INVALID_ARTIFACT", "JOB_NOT_FOUND"}


@dataclass(frozen=True)
class ClosedClaim:
    """Register the original request ID only after the transaction ends the expired unactivated claim.

    The device can then clear the same ID and start the next claim.
    """

    client_request_id: str


@dataclass(frozen=True)
class DeviceClaim:
    """Hold this request's verified device binding and installation database.

    All candidates and the original claim receipt are fixed to the same authorized workspace.
    """

    alias: str
    actor: str
    settings: Settings
    database: Database
    workspace: WorkspaceRow
    binding: RuntimeBindingRow
    after_commit: Callable[[Callable[[], Awaitable[None]]], None]

    @property
    def runtime(self) -> RuntimeRow:
        """Return the current device verified by token and ownership rules.

        Enqueue candidates cannot replace device ownership with forgeable request capabilities.
        """
        return self.binding.runtime

    def _response(
        self, job: JobRow, attempt: AttemptRow, secret: str, current: datetime
    ) -> dict[str, Any]:
        remaining = (attempt.lease_expires_at - current).total_seconds()
        return {
            "jobId": job.business_id,
            "jobKind": job.kind,
            "attemptId": attempt.business_id,
            "leaseToken": secret,
            "fencingToken": attempt.fencing_token,
            "expiresAt": stamp(attempt.lease_expires_at),
            "serverTime": stamp(current),
            "leaseDurationMs": max(0, int(remaining * 1000)),
            "activationRequired": True,
            "snapshotUrl": (
                f"{self.settings.public_url}/api/v1/runtime/workspaces/{job.workspace_id}"
                f"/attempts/{attempt.business_id}/content/{job.manifest_hash}"
            ),
            "snapshotSha256": job.manifest_hash,
        }

    def _candidates(self, current: datetime) -> Iterator[JobRow]:
        # Django resolves RuntimeBindingRow.runtime to a RuntimeRow at instance access.
        # pylint: disable=no-member
        runtime = self.runtime
        query = (
            JobRow.objects.using(self.alias)
            .alias(
                engine=Cast(KeyTextTransform("engineVersion", "required_capabilities"), CharField())
            )
            .filter(
                Q(has_requested_runtime_id=False) | Q(requested_runtime_id=runtime.business_id),
                Q(has_requested_location=False) | Q(requested_location=runtime.location),
                workspace_id=self.workspace.business_id,
                state="QUEUED",
                created_at__lte=current,
                kind__in=runtime.capabilities.get("jobKinds", ["TEST", "CLEANUP"]),
                engine=runtime.capabilities["engineVersion"],
            )
            .exclude(kind="VALIDATE")
            .order_by("created_at", "business_id")
        )
        cursor: tuple[datetime, str] | None = None
        while True:
            page_query = query
            if cursor:
                page_query = page_query.filter(
                    Q(created_at__gt=cursor[0]) | Q(created_at=cursor[0], business_id__gt=cursor[1])
                )
            page = list(page_query[:100])
            if not page:
                return
            cursor = page[-1].created_at, page[-1].business_id
            yield from page
            if len(page) < 100:
                return

    def _earlier_plan_work(self, run: RunRow) -> bool:
        earlier = RunRow.objects.using(self.alias).filter(
            workspace_id=run.workspace_id, has_plan_id=True, plan_id=run.plan_id
        )
        if run.has_plan_sequence:
            earlier = earlier.filter(has_plan_sequence=True, plan_sequence__lt=run.plan_sequence)
        if earlier.exclude(state="FINISHED").exists():
            return True
        jobs = JobRow.objects.using(self.alias).filter(
            workspace_id=run.workspace_id,
            has_run_id=True,
            run_id__in=earlier.values("business_id"),
        )
        return (
            AttemptRow.objects.using(self.alias)
            .filter(workspace_id=run.workspace_id, job_id__in=jobs.values("business_id"))
            .exclude(capacity_state="RELEASED")
            .exists()
        )

    def _wait_for(self, job: JobRow, reason: str) -> None:
        if job.wait_reason != reason:
            job.wait_reason_value, job.has_wait_reason, job.updated_by = reason, True, self.actor
            job.save(
                using=self.alias,
                update_fields=["wait_reason_value", "has_wait_reason", "updated_by"],
            )

    def _fail_candidate(
        self, sources: CandidateSources, job: JobRow, run: RunRow | None, *, invalid_source: bool
    ) -> None:
        job.state, job.outcome_value, job.has_outcome = "FINISHED", "ERROR", True
        job.wait_reason_value, job.has_wait_reason, job.updated_by = "", False, self.actor
        job.save(
            using=self.alias,
            update_fields=[
                "state",
                "outcome_value",
                "has_outcome",
                "wait_reason_value",
                "has_wait_reason",
                "updated_by",
            ],
        )
        if invalid_source:
            record_domain_audit(
                self.alias,
                self.actor,
                "job.compiled_provenance_failed",
                job.business_id,
                workspace_id=job.workspace_id,
            )
        if job.has_case_execution_id and run is not None:
            case = sources.case(job)
            if case is not None and case.run_id == run.business_id:
                case.state, case.outcome_value, case.has_outcome, case.updated_by = (
                    "FINISHED",
                    "ERROR",
                    True,
                    self.actor,
                )
                case.save(
                    using=self.alias,
                    update_fields=["state", "outcome_value", "has_outcome", "updated_by"],
                )
            if invalid_source:
                run.reason_code_value = "COMPILED_PROVENANCE_REQUIRED"
                run.has_reason_code, run.updated_by = True, self.actor
                run.save(
                    using=self.alias,
                    update_fields=["reason_code_value", "has_reason_code", "updated_by"],
                )
            aggregate_run(self.alias, self.actor, self.workspace, run)

    def _prepare(
        self,
        sources: CandidateSources,
        job: JobRow,
        run: RunRow | None,
        compatible: bool,
        http_compatible: bool,
    ) -> bool:
        original = job.snapshot_hash, job.manifest_hash, job.required_capabilities
        upgraded = sources.upgrade_queued(job)
        if (upgraded and not compatible) or (
            job.required_capabilities.get("httpDatasets") and not http_compatible
        ):
            self._wait_for(job, "NO_CAPABILITY")
            result = False
        else:
            result = self._prepare_dependency(sources, job, run)
        if original != (job.snapshot_hash, job.manifest_hash, job.required_capabilities):
            job.updated_by = self.actor
            job.save(
                using=self.alias,
                update_fields=[
                    *FROZEN_JOB_FIELDS,
                    "updated_by",
                ],
            )
        return result

    def _prepare_dependency(
        self,
        sources: CandidateSources,
        job: JobRow,
        run: RunRow | None,
    ) -> bool:
        dependency = pending_validation(job)
        if dependency is None:
            return True
        receipt = sources.receipt(dependency)
        dependency_job = sources.job(dependency)
        if receipt is None:
            if dependency_job.state == "FINISHED":
                self._fail_candidate(sources, job, run, invalid_source=False)
            else:
                self._wait_for(job, "NO_CAPABILITY")
            return False
        frozen = sources.frozen(job.snapshot_hash)
        if not validation_origin_matches(
            dependency_job, receipt
        ) or receipt.source_hash != frozen.get("assetSourceHash"):
            raise Problem(
                409,
                "COMPILED_PROVENANCE_REQUIRED",
                "Draft validation receipt does not match frozen candidate",
            )
        manifest = sources.frozen(job.manifest_hash)
        if any(
            job.required_capabilities.get(key) and not dependency_job.required_capabilities.get(key)
            for key in ("connectedDatasets", "httpDatasets")
        ):
            source = sources.frozen(dependency_job.snapshot_hash, "AssetSnapshotV1")
            bundle = sources.frozen(receipt.compiled_bundle_sha256, "CompiledAssetBundle")
            validation, _ = revalidate_bundle(
                sources,
                RevalidationRequest(
                    self.database,
                    job.initiator_user_id,
                    job.requester_service_token_id if job.has_requester_service_token_id else None,
                    run.plan_id if run is not None and run.has_plan_id else None,
                    self.after_commit,
                ),
                ValidatedBundle(dependency_job, source, bundle, receipt),
            )
            job.required_capabilities = {
                **job.required_capabilities,
                "validationJobId": validation.business_id,
            }
            return False
        manifest.pop("pendingValidationJobId", None)
        manifest["compiledBundleSha256"] = receipt.compiled_bundle_sha256
        job.manifest_hash = sources.store(canonical_bytes(manifest))
        job.required_capabilities = {
            key: value
            for key, value in job.required_capabilities.items()
            if key != "validationJobId"
        }
        return True

    def _close_expired(self, job: JobRow, attempt: AttemptRow, current: datetime) -> None:
        if unactivated_lease(job, attempt):
            if not expire_lease(
                LeaseSettlement(self.alias, self.actor, self.settings, self.workspace),
                job,
                attempt,
                current,
            ):
                raise Problem(
                    409, "CAPACITY_INCONSISTENT", "Claim reservations require reconciliation"
                )
            return

        closed = (
            attempt.phase == "FINISHED"
            and attempt.outcome == "ERROR"
            and attempt.capacity_state == "RELEASED"
            and not has_execution_record(attempt)
            and attempt.finished_at is not None
            and attempt.finished_at >= attempt.lease_expires_at
            and job.active_attempt_id == attempt.business_id
            and job.fence == attempt.fencing_token
            and job.state == "FINISHED"
            and job.outcome == "ERROR"
        )
        legacy_reaped = attempt.facts == {
            "business": "UNKNOWN",
            "cleanup": "UNKNOWN",
            "evidence": "INCOMPLETE",
            "errorCode": "WORKER_LOST",
        }
        if not closed or not (
            legacy_reaped or attempt.facts.get("errorCode") == "UNACTIVATED_CLAIM_CLOSED"
        ):
            raise Problem(409, "LEASE_EXPIRED", "Claim lease cannot be recovered")
        if not reservations_match(self.alias, self.settings, job, attempt, "RELEASED"):
            raise Problem(409, "CAPACITY_INCONSISTENT", "Claim reservations require reconciliation")
        if legacy_reaped:
            attempt.facts = {
                **attempt.facts,
                "errorCode": "UNACTIVATED_CLAIM_CLOSED",
                "cleanup": "NOT_REQUIRED",
            }
            attempt.updated_by = self.actor
            attempt.save(using=self.alias, update_fields=["facts", "updated_by"])

    def _replay(
        self, sources: CandidateSources, old: ClaimReceiptRow, request_hash: str, current: datetime
    ) -> dict[str, Any] | ClosedClaim | None:
        if old.workspace_id != sources.workspace_id or old.request_hash != request_hash:
            raise Problem(409, "IDEMPOTENCY_CONFLICT", "Claim request changed")
        if not old.has_attempt_id:
            return None
        attempt = (
            AttemptRow.objects.using(self.alias)
            .filter(
                workspace_id=old.workspace_id,
                business_id=old.attempt_id,
                runtime_id=self.binding.runtime_id,
            )
            .first()
        )
        if attempt is None:
            raise Problem(409, "LEASE_EXPIRED", "Claim association cannot be verified")
        job = (
            JobRow.objects.using(self.alias)
            .filter(workspace_id=old.workspace_id, business_id=attempt.job_id)
            .first()
        )
        if job is None:
            raise Problem(409, "LEASE_EXPIRED", "Claim Job cannot be verified")
        require_native_requester(self.alias, self.workspace, job, self.binding, sources.run(job))
        if attempt.has_activated_at:
            raise Problem(
                409,
                "ATTEMPT_ALREADY_ACTIVATED",
                "Existing Attempt requires reconciliation; no new execution authority issued",
            )
        if attempt.lease_expires_at <= current:
            self._close_expired(job, attempt, current)
            return ClosedClaim(old.client_request_id)
        if not unactivated_lease(job, attempt):
            raise Problem(409, "LEASE_EXPIRED", "Claim lease cannot be recovered")
        secret = self._next_proof(job)
        job.save(using=self.alias, update_fields=["fence", "updated_by"])
        attempt.fencing_token, attempt.lease_token_hash, attempt.updated_by = (
            job.fence,
            digest(secret),
            self.actor,
        )
        attempt.save(
            using=self.alias, update_fields=["fencing_token", "lease_token_hash", "updated_by"]
        )
        record_domain_audit(
            self.alias,
            self.actor,
            "attempt.proof_rotated",
            attempt.business_id,
            workspace_id=job.workspace_id,
        )
        return self._response(job, attempt, secret, current)

    def _next_proof(self, job: JobRow) -> str:
        if job.fence >= _FENCE_MAX:
            raise Problem(409, "FENCE_EXHAUSTED", "Job fencing token is exhausted")
        job.fence += 1
        job.updated_by = self.actor
        return secrets.token_urlsafe(32)

    def _new_attempt(
        self,
        job: JobRow,
        run: RunRow | None,
        receipt: ClaimReceiptRow,
        current: datetime,
    ) -> dict[str, Any] | None:
        pools = available_pools(self.alias, self.actor, self.settings, job, receipt.runtime_id)
        if pools is None:
            self._wait_for(job, "CAPACITY")
            return None
        locked = (
            JobRow.objects.using(self.alias)
            .select_for_update(skip_locked=True)
            .filter(pk=job.pk, state="QUEUED")
            .exists()
        )
        if not locked:
            return None
        attempts = AttemptRow.objects.using(self.alias)
        number = attempts.filter(workspace_id=job.workspace_id, job_id=job.business_id).count() + 1
        if number > 2:
            return None
        secret = self._next_proof(job)
        expires = current + _LEASE
        if run is not None:
            expires = min(expires, run.created_at + _RUN_BUDGET)
        attempt = attempts.create(
            business_id=str(uuid4()),
            workspace_id=job.workspace_id,
            job_id=job.business_id,
            runtime_id=receipt.runtime_id,
            attempt_no=number,
            snapshot_hash=job.snapshot_hash,
            manifest_hash=job.manifest_hash,
            lease_token_hash=digest(secret),
            fencing_token=job.fence,
            lease_expires_at=expires,
            phase="LEASED",
            capacity_state="HELD",
            created_at=current,
            facts={},
            last_sequence=0,
            activated_at_value=ABSENT_TIME,
            has_activated_at=False,
            finished_at_value=ABSENT_TIME,
            has_finished_at=False,
            has_outcome=False,
            created_by=self.actor,
            updated_by=self.actor,
        )
        job.active_attempt_id_value, job.has_active_attempt_id = attempt.business_id, True
        job.state, job.wait_reason_value, job.has_wait_reason = "LEASED", "", False
        job.save(
            using=self.alias,
            update_fields=[
                "fence",
                "updated_by",
                "active_attempt_id_value",
                "has_active_attempt_id",
                "state",
                "wait_reason_value",
                "has_wait_reason",
            ],
        )
        receipt.attempt_id, receipt.has_attempt_id, receipt.updated_by = (
            attempt.business_id,
            True,
            self.actor,
        )
        receipt.save(using=self.alias, update_fields=["attempt_id", "has_attempt_id", "updated_by"])
        reserve_capacity(self.alias, self.actor, attempt, pools)
        if run is not None:
            previous = run.state
            run.state, run.updated_by = "RUNNING", self.actor
            run.save(using=self.alias, update_fields=["state", "updated_by"])
            record_run_transition(self.alias, self.actor, self.workspace, run, previous)
        if job.has_case_execution_id:
            CaseExecutionRow.objects.using(self.alias).filter(
                workspace_id=job.workspace_id, business_id=job.case_execution_id
            ).update(state="RUNNING", updated_by=self.actor)
        return self._response(job, attempt, secret, current)

    def _prepare_claimable(
        self, sources: CandidateSources, job: JobRow, run: RunRow | None, reported: dict[str, Any]
    ) -> bool:
        if (
            job.has_origin_attempt_id
            and not AttemptRow.objects.using(self.alias)
            .filter(
                workspace_id=job.workspace_id,
                business_id=job.origin_attempt_id,
                capacity_state="RELEASED",
            )
            .exists()
        ):
            self._wait_for(job, "QUARANTINED")
            return False
        try:
            # Each frozen upgrade uses an independent savepoint; when the source is
            # permanently inconsistent this item closes and later candidates can still try to
            # obtain capacity.
            with transaction.atomic(using=self.alias):
                return self._prepare(
                    sources,
                    job,
                    run,
                    reported.get("connectedDatasets") == "2.0",
                    reported.get("httpDatasets") == "1.0",
                )
        except Problem as error:
            if error.code not in _INTEGRITY_ERRORS:
                raise
            job = sources.job(job.business_id)
            self._fail_candidate(sources, job, run, invalid_source=True)
            return False

    def _dispatch(
        self,
        sources: CandidateSources,
        receipt: ClaimReceiptRow,
        current: datetime,
        reported: dict[str, Any],
    ) -> dict[str, Any] | None:
        # Django resolves RuntimeBindingRow.runtime to a RuntimeRow at instance access.
        # pylint: disable=no-member
        runtime = self.runtime
        last_verified_employee: str | None = None
        for job in self._candidates(current):
            required = job.required_capabilities
            if required.get("runtimeIds") and runtime.business_id not in required["runtimeIds"]:
                continue
            if (
                required.get("connectedDatasets") and reported.get("connectedDatasets") != "2.0"
            ) or (required.get("httpDatasets") and reported.get("httpDatasets") != "1.0"):
                self._wait_for(job, "NO_CAPABILITY")
                continue
            run = sources.run(job)
            if run and (
                run.state in {"CANCEL_REQUESTED", "FINISHED"}
                or run.created_at + _RUN_BUDGET <= current
            ):
                continue
            if run and run.has_plan_id and self._earlier_plan_work(run):
                self._wait_for(job, "RESOURCE_LOCK")
                continue
            employee = None if job.has_requester_service_token_id else job.initiator_user_id
            if employee is None or employee != last_verified_employee:
                try:
                    require_native_requester(self.alias, self.workspace, job, self.binding, run)
                except Problem:
                    continue
                last_verified_employee = employee
            if not self._prepare_claimable(sources, job, run, reported):
                continue
            browser = job.required_capabilities.get("browser")
            if browser and browser not in runtime.capabilities["browsers"]:
                continue
            claimed = self._new_attempt(job, run, receipt, current)
            if claimed is not None:
                return claimed
        return None

    def claim(self, request: dict[str, Any]) -> dict[str, Any] | ClosedClaim | None:
        """After checking the request ID, device, and empty-receipt limit, prefer restoring the original attempt.

        Otherwise atomically allocate a new attempt with current capacity and fence.
        """
        request = {
            **request,
            "clientRequestId": str(UUID(request["clientRequestId"])),
            "runnerId": str(UUID(request["runnerId"])),
        }
        # Django resolves RuntimeBindingRow.runtime to a RuntimeRow at instance access.
        # pylint: disable=no-member
        runtime = self.runtime
        if request["runnerId"] != runtime.business_id:
            raise Problem(403, "DEVICE_MISMATCH", "Claim must use the authenticated Runtime")
        current = database_utc(self.alias)
        runtime.last_seen_at, runtime.has_last_seen_at, runtime.updated_by = (
            current,
            True,
            self.actor,
        )
        runtime.save(
            using=self.alias, update_fields=["last_seen_at", "has_last_seen_at", "updated_by"]
        )
        workspace_id = self.workspace.business_id
        sources = CandidateSources(self.alias, self.actor, workspace_id)
        request_hash = sha256(canonical_bytes(request)).hexdigest()
        receipts = ClaimReceiptRow.objects.using(self.alias).filter(runtime_id=runtime.business_id)
        previous = receipts.filter(client_request_id=request["clientRequestId"]).first()
        if previous is not None:
            return self._replay(sources, previous, request_hash, current)
        if receipts.filter(has_attempt_id=False).count() >= 10000:
            raise Problem(
                429, "CLAIM_RECEIPT_LIMIT", "External claim-receipt maintenance is required"
            )
        receipt = receipts.create(
            runtime_id=runtime.business_id,
            workspace_id=workspace_id,
            client_request_id=request["clientRequestId"],
            request_hash=request_hash,
            created_at=current,
            created_by=self.actor,
            updated_by=self.actor,
        )
        reported = request["capabilities"]
        registered = runtime.capabilities
        # Old Mac probes label the same Apple Silicon as x64; only a re-report matching the original
        # device system and engine corrects that record.
        if (
            registered.get("os") == reported.get("os") == "darwin"
            and registered.get("arch") == "x64"
            and reported.get("arch") == "arm64"
            and registered["engineVersion"] == reported["engineVersion"]
        ):
            runtime.capabilities = {**registered, "arch": "arm64"}
            runtime.save(using=self.alias, update_fields=["capabilities", "updated_by"])
        if request["availableSlots"] == 0:
            return None
        return self._dispatch(sources, receipt, current, reported)

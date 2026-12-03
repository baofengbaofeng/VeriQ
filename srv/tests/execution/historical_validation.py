"""Construct a validation attempt holding a real device lease and capacity ledger, for verifying the current activation.

Upload, completion, and error-recovery endpoints.
"""

from datetime import timedelta
from secrets import token_urlsafe
from uuid import uuid4

from srv.core.clock import stamp
from srv.core.token_digest import digest as token_digest
from srv.execution.models import AttemptRow, JobRow
from srv.execution.services.capacity_orm import available_pools, reserve_capacity
from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction
from srv.persistence.optional_values import ABSENT_TIME


async def seed_historical_validation_attempt(db, job_id, runtime_id, public_url):
    """Register the test device's lease and fence for the validation job within the current installation lock.

    Later state advances through real report endpoints.
    """
    alias = orm_alias(db.settings)
    secret = token_urlsafe(32)

    def seed():
        job = JobRow.objects.using(alias).get(business_id=job_id)
        assert job.kind == "VALIDATE" and job.state == "QUEUED"
        assert not job.has_active_attempt_id and not job.has_server_compilation_id
        current = database_utc(alias)
        actor = f"RUNTIME:{runtime_id}"
        pools = available_pools(alias, actor, db.settings, job, runtime_id)
        assert pools is not None
        attempt = AttemptRow.objects.using(alias).create(
            business_id=str(uuid4()),
            workspace_id=job.workspace_id,
            job_id=job.business_id,
            runtime_id=runtime_id,
            attempt_no=1,
            snapshot_hash=job.snapshot_hash,
            manifest_hash=job.manifest_hash,
            lease_token_hash=token_digest(secret),
            fencing_token=job.fence + 1,
            lease_expires_at=current + timedelta(seconds=60),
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
            created_by=actor,
            updated_by=actor,
        )
        JobRow.objects.using(alias).filter(pk=job.pk).update(
            fence=attempt.fencing_token,
            active_attempt_id_value=attempt.business_id,
            has_active_attempt_id=True,
            state="LEASED",
            wait_reason_value="",
            has_wait_reason=False,
            updated_by=actor,
        )
        reserve_capacity(alias, actor, attempt, pools)
        return {
            "jobId": job.business_id,
            "jobKind": job.kind,
            "attemptId": attempt.business_id,
            "leaseToken": secret,
            "fencingToken": attempt.fencing_token,
            "expiresAt": stamp(attempt.lease_expires_at),
            "serverTime": stamp(current),
            "leaseDurationMs": 60_000,
            "activationRequired": True,
            "snapshotUrl": (
                f"{public_url}/api/v1/runtime/workspaces/{job.workspace_id}"
                f"/attempts/{attempt.business_id}/content/{job.manifest_hash}"
            ),
            "snapshotSha256": job.manifest_hash,
        }

    return await run_orm_transaction(alias, seed, lock_installation=True)

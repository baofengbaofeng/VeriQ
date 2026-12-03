"""Reserve, verify, isolate, and release attempt occupancy by fixed capacity-key order under the installation lock.

The same transaction updates pool counts and related leases.
"""

from django.db.models import Count

from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.execution.models import AttemptRow, CapacityPoolRow, JobRow, ResourceLeaseRow
from srv.execution.services.capacity_policy import capacity_requirements


def available_pools(
    alias: str, actor: str, settings: Settings, job: JobRow, runtime_id: str
) -> list[CapacityPoolRow] | None:
    """Lock capacity pools in order and check limits.

    When full, keep the valid configuration read but register no reservation for this claim.
    """
    rows = CapacityPoolRow.objects.using(alias)
    pools = []
    for key, limit in capacity_requirements(
        settings, job.workspace_id, job.kind, job.required_capabilities, runtime_id
    ):
        pool = rows.select_for_update().filter(key=key).first()
        if pool is None:
            pool = rows.create(key=key, limit=limit, used=0, created_by=actor, updated_by=actor)
        if pool.used > limit:
            return None
        if pool.limit != limit:
            pool.limit, pool.updated_by = limit, actor
            pool.save(using=alias, update_fields=["limit", "updated_by"])
        if pool.used >= limit:
            return None
        pools.append(pool)
    return pools


def reserve_capacity(
    alias: str, actor: str, attempt: AttemptRow, pools: list[CapacityPoolRow]
) -> None:
    """Register each attempt reservation under the held pool row lock while advancing counts.

    A failed transaction leaves no partial ledger or occupied capacity.
    """
    leases = ResourceLeaseRow.objects.using(alias)
    for pool in pools:
        pool.used += 1
        pool.updated_by = actor
        pool.save(using=alias, update_fields=["used", "updated_by"])
        leases.create(
            workspace_id=attempt.workspace_id,
            attempt_id=attempt.business_id,
            pool_key=pool.key,
            state="HELD",
            created_by=actor,
            updated_by=actor,
        )


def reservations_match(
    alias: str, settings: Settings, job: JobRow, attempt: AttemptRow, state: str
) -> bool:
    """Check each attempt reservation and state.

    While still occupied, compare with the shared pool's actual unreleased count across all
    workspaces.
    """
    leases = ResourceLeaseRow.objects.using(alias)
    recorded = {
        key: (workspace, status)
        for key, workspace, status in leases.filter(attempt_id=attempt.business_id).values_list(
            "pool_key", "workspace_id", "state"
        )
    }
    expected = {
        key: (job.workspace_id, state)
        for key, _ in capacity_requirements(
            settings, job.workspace_id, job.kind, job.required_capabilities, attempt.runtime_id
        )
    }
    if recorded != expected:
        return False
    if state == "RELEASED":
        return True
    held = dict(
        leases.filter(pool_key__in=expected)
        .exclude(state="RELEASED")
        .values("pool_key")
        .annotate(total=Count("pk"))
        .values_list("pool_key", "total")
    )
    pools = dict(
        CapacityPoolRow.objects.using(alias).filter(key__in=expected).values_list("key", "used")
    )
    return all(pools.get(key) == held.get(key, 0) for key in expected)


def quarantine_attempt_capacity(alias: str, attempt: AttemptRow, actor: str) -> None:
    """When a process cannot be proven stopped, isolate still-valid resource leases.

    Pool occupancy is retained to prevent overlap between an unknown process and the next execution.
    """
    ResourceLeaseRow.objects.using(alias).filter(
        workspace_id=attempt.workspace_id, attempt_id=attempt.business_id
    ).exclude(state="RELEASED").update(state="QUARANTINED", updated_by=actor)
    attempt.capacity_state = "QUARANTINED"


def release_attempt_capacity(alias: str, attempt: AttemptRow, actor: str) -> None:
    """Lock the attempt's valid leases by capacity pool key and deduct each.

    Released items keep their original count on replay; a conflict rolls back the transaction.
    """
    leases = (
        ResourceLeaseRow.objects.using(alias)
        .select_for_update()
        .filter(workspace_id=attempt.workspace_id, attempt_id=attempt.business_id)
        .exclude(state="RELEASED")
        .order_by("pool_key")
    )
    for lease in leases:
        pool = (
            CapacityPoolRow.objects.using(alias)
            .select_for_update()
            .filter(key=lease.pool_key, used__gt=0)
            .first()
        )
        if pool is None:
            raise Problem(409, "CAPACITY_CONFLICT", "Capacity reservation is inconsistent")
        pool.used -= 1
        pool.updated_by = actor
        pool.save(using=alias, update_fields=["used", "updated_by"])
        lease.state, lease.updated_by = "RELEASED", actor
        lease.save(using=alias, update_fields=["state", "updated_by"])
    attempt.capacity_state = "RELEASED"

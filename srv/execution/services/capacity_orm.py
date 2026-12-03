"""持安装锁按固定容量键顺序预留、核对、隔离和释放尝试占用，同一事务同时更新池计数与相关租约。"""

from django.db.models import Count

from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.execution.models import AttemptRow, CapacityPoolRow, JobRow, ResourceLeaseRow
from srv.execution.services.capacity_policy import capacity_requirements


def available_pools(
    alias: str, actor: str, settings: Settings, job: JobRow, runtime_id: str
) -> list[CapacityPoolRow] | None:
    """依次锁定容量池并核对上限，已满时保留读到的合法配置，但本次领取不会登记任何预留。"""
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
    """使用持有的池行锁登记每项尝试预留，同时推进计数，事务失败时不会留下部分账本或已占容量。"""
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
    """核对尝试的每一项预留及状态，仍然占用时还要和覆盖所有工作区的共有池实际未释放数量比较。"""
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
    """无法证明进程已停止时隔离仍有效的资源租约，保留池占用以阻止未知进程和下一次执行重叠。"""
    ResourceLeaseRow.objects.using(alias).filter(
        workspace_id=attempt.workspace_id, attempt_id=attempt.business_id
    ).exclude(state="RELEASED").update(state="QUARANTINED", updated_by=actor)
    attempt.capacity_state = "QUARANTINED"


def release_attempt_capacity(alias: str, attempt: AttemptRow, actor: str) -> None:
    """按容量池键锁定尝试的有效租约并分别扣减，已释放项在重放时保留原计数，冲突使事务回滚。"""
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

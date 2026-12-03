"""设备执行结算以当前尝试与原作业围栏为界，统一写入容量、用例结论、运行汇总及计划通知。"""

from datetime import datetime

from srv.config.settings import Settings
from srv.execution.models import AttemptRow, CaseExecutionRow, JobRow, RunRow
from srv.execution.services.capacity_orm import (
    quarantine_attempt_capacity,
    release_attempt_capacity,
    reservations_match,
)
from srv.execution.services.results import aggregate
from srv.notifications.notification_write_orm import record_run_transition
from srv.workspaces.models import WorkspaceRow


def has_execution_record(attempt: AttemptRow) -> bool:
    """已写入激活时刻、执行来源、事件或完成回执的尝试有实际活动证据，回收时必须避免误判为从未启动。"""
    return (
        attempt.has_activated_at
        or attempt.execution_provenance is not None
        or attempt.last_sequence != 0
        or attempt.has_finish_hash
        or attempt.finish_receipt is not None
    )


def unactivated_lease(job: JobRow, attempt: AttemptRow) -> bool:
    """只在相同围栏的活动尝试仍占有容量且缺少任何执行及完成证据时，才允许认定该领取还未激活。"""
    return (
        job.active_attempt_id == attempt.business_id
        and job.fence == attempt.fencing_token
        and job.state in {"LEASED", "CANCEL_REQUESTED"}
        and attempt.phase == "LEASED"
        and attempt.capacity_state == "HELD"
        and not has_execution_record(attempt)
        and not attempt.has_finished_at
        and not attempt.has_outcome
        and not attempt.facts
    )


def aggregate_run(alias: str, actor: str, workspace: WorkspaceRow, run: RunRow) -> None:
    """当前运行所有用例终结后统一归约结果，状态及当时符合权限的通知受众在原结算事务中一次落账。"""
    cases = list(
        CaseExecutionRow.objects.using(alias).filter(
            workspace_id=workspace.business_id, run_id=run.business_id
        )
    )
    if all(case.state == "FINISHED" for case in cases):
        previous = run.state
        run.state, run.outcome_value, run.has_outcome, run.updated_by = (
            "FINISHED",
            aggregate([case.outcome or "INCOMPLETE" for case in cases]),
            True,
            actor,
        )
        run.save(using=alias, update_fields=["state", "outcome_value", "has_outcome", "updated_by"])
        record_run_transition(alias, actor, workspace, run, previous)


def aggregate_job(
    alias: str, actor: str, workspace: WorkspaceRow, job: JobRow, attempt: AttemptRow
) -> None:
    """使用该作业和工作区的尝试历史归约用例，只有重试通过时才将曾有非通过结果的用例标记为不稳定。"""
    if job.has_case_execution_id:
        execution = CaseExecutionRow.objects.using(alias).get(
            workspace_id=workspace.business_id, business_id=job.case_execution_id
        )
        outcome = attempt.outcome
        if outcome == "PASSED" and (
            AttemptRow.objects.using(alias)
            .filter(
                workspace_id=workspace.business_id,
                job_id=job.business_id,
                attempt_no__lt=attempt.attempt_no,
            )
            .exclude(has_outcome=True, outcome_value="PASSED")
            .exists()
        ):
            outcome = "UNSTABLE"
        execution.state, execution.outcome_value, execution.has_outcome, execution.updated_by = (
            "FINISHED",
            outcome or "",
            outcome is not None,
            actor,
        )
        execution.save(
            using=alias, update_fields=["state", "outcome_value", "has_outcome", "updated_by"]
        )
        job.outcome_value, job.has_outcome = execution.outcome_value, execution.has_outcome
    job.updated_by = actor
    job.save(using=alias, update_fields=["state", "outcome_value", "has_outcome", "updated_by"])
    if job.has_run_id:
        run = RunRow.objects.using(alias).get(
            workspace_id=workspace.business_id, business_id=job.run_id
        )
        aggregate_run(alias, actor, workspace, run)


def expire_lease(
    alias: str,
    actor: str,
    settings: Settings,
    workspace: WorkspaceRow,
    job: JobRow,
    attempt: AttemptRow,
    current: datetime,
) -> bool:
    """已过期尝试只在未激活且容量账本一致时释放，其他情形保留物理隔离并结束当前围栏的逻辑作业。"""
    unactivated = unactivated_lease(job, attempt) and reservations_match(
        alias, settings, job, attempt, "HELD"
    )
    attempt.phase, attempt.outcome_value, attempt.has_outcome = "FINISHED", "ERROR", True
    if not attempt.has_finished_at:
        attempt.finished_at_value, attempt.has_finished_at = current, True
    attempt.facts = {
        "business": "UNKNOWN",
        "cleanup": "NOT_REQUIRED" if unactivated else "UNKNOWN",
        "evidence": "INCOMPLETE",
        "errorCode": "UNACTIVATED_CLAIM_CLOSED" if unactivated else "WORKER_LOST",
    }
    if unactivated:
        release_attempt_capacity(alias, attempt, actor)
    else:
        quarantine_attempt_capacity(alias, attempt, actor)
    attempt.updated_by = actor
    attempt.save(
        using=alias,
        update_fields=[
            "phase",
            "outcome_value",
            "has_outcome",
            "finished_at_value",
            "has_finished_at",
            "facts",
            "capacity_state",
            "updated_by",
        ],
    )
    if job.active_attempt_id == attempt.business_id and job.fence == attempt.fencing_token:
        job.state, job.outcome_value, job.has_outcome = "FINISHED", "ERROR", True
        aggregate_job(alias, actor, workspace, job, attempt)
    return unactivated

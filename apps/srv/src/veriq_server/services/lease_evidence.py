"""根据任务与尝试的持久状态判断进程是否曾经激活，供领取重放和过期回收使用同一套证据规则。"""

from ..db import Attempt, Job


def has_execution_record(attempt: Attempt) -> bool:
    """检查激活时间、执行来源、事件序号及完成回执，任意已有记录都排除未启动证明，防止错误释放执行容量。"""
    return (
        attempt.activated_at is not None
        or attempt.execution_provenance is not None
        or attempt.last_sequence != 0
        or attempt.finish_hash is not None
        or attempt.finish_receipt is not None
    )


def unactivated_lease(job: Job, attempt: Attempt) -> bool:
    """只有原 Job 仍持有同一围栏、容量且无任何执行记录时，过期回收才能证明未启动。"""
    return (
        job.active_attempt_id == attempt.id
        and job.fence == attempt.fencing_token
        and job.state in {"LEASED", "CANCEL_REQUESTED"}
        and attempt.phase == "LEASED"
        and attempt.capacity_state == "HELD"
        and not has_execution_record(attempt)
        and attempt.finished_at is None
        and attempt.outcome is None
        and not attempt.facts
    )

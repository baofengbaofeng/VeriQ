"""计划触发与设备领取共用前序运行查询，共同检查前序运行的逻辑终态与物理容量，防止设备同时执行互斥的计划。"""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import Attempt, Job, Run


async def earlier_plan_work(
    session: AsyncSession, plan_id: str, sequence: int | None = None
) -> bool:
    """后续运行既等待前驱逻辑终态，也等待其真实进程占用已释放；序号由安装锁串行分配而不依赖同一微秒时间排序，
    未知物理进程即使已标记失败也继续阻止重叠运行领取。
    """
    query = select(Run.id).where(Run.has_plan_id.is_(True), Run.plan_id_value == plan_id)
    if sequence is not None:
        query = query.where(Run.has_plan_sequence.is_(True), Run.plan_sequence_value < sequence)
    pending = await session.scalar(query.where(Run.state != "FINISHED").limit(1))
    held = await session.scalar(
        select(Attempt.id)
        .join(Job, Attempt.job_id == Job.id)
        .where(
            Job.has_run_id.is_(True),
            Job.run_id_value.in_(query),
            Attempt.capacity_state != "RELEASED",
        )
        .limit(1)
    )
    return pending is not None or held is not None

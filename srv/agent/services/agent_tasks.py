"""后台跟踪器持久化私有任务，用短事务读取授权执行状态，等待期间不占用对话或模型调用预算。"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from typing import Any, TYPE_CHECKING

from django.db import DatabaseError

from srv.operations.audit_context import use_audit_actor
from srv.persistence.db import (
    Database,
)
from srv.config.settings import Settings
from srv.agent.services.agent_task_analysis import analyze_task
from srv.persistence.django_orm import orm_alias, run_orm_transaction

if TYPE_CHECKING:
    from srv.agent.models import AgentTaskRow


ACTIVE_TASK_STATES = ("QUEUED", "FOLLOWING", "ANALYZING")
MAX_ACTIVE_TASKS_PER_USER = 8
MAX_ACTIVE_TASKS_PER_WORKSPACE = 64
_ANALYSIS_SLOTS = 4
_log = logging.getLogger("veriq.agent_tasks")


def task_representation(
    task_id: str, run_id: str, task: AgentTaskRow, outcome: str | None
) -> dict[str, Any]:
    """按状态投影跟踪任务的标识和固定失败码，进入分析或完成后才附加关联运行已有的结论。"""
    result = {"id": task_id, "runId": run_id, "mode": task.mode, "state": task.state}
    if task.state in {"ANALYZING", "COMPLETED"} and outcome:
        result["outcome"] = outcome
    if task.error_code:
        result["errorCode"] = task.error_code
    return result


async def _take_due(db: Database, analysis_slots: int) -> tuple[int, list[tuple[str, datetime]]]:
    """在独立 Django 事务中读取到期任务，通过行锁跳过其他进程正在处理的批次，领取和审计一并提交。"""
    alias = orm_alias(db.settings)
    # 独立 CLI 已初始化 Django 注册表，再加载只映射现行物理表的领域实现。
    from srv.agent.services.agent_task_worker import take_due

    return await run_orm_transaction(
        alias, lambda: take_due(alias, analysis_slots), read_committed=True
    )


async def advance_tasks(db: Database, settings: Settings | None = None) -> int:
    """进行一批可重放的事实读取。付费分析需要部署配置，只在持久化领取提交后调用模型网关。"""
    with use_audit_actor("SYSTEM:AGENT_TASK_WORKER"):
        count, claimed = await _take_due(db, _ANALYSIS_SLOTS if settings is not None else 0)
        if claimed and settings is not None:
            async with asyncio.TaskGroup() as group:
                for task_id, deadline in claimed:
                    group.create_task(
                        analyze_task(db, settings, task_id, expected_deadline=deadline)
                    )
        return count


async def serve_agent_tasks(db: Database, settings: Settings) -> None:
    """重复处理已到期的有界批次，连接异常时按同一间隔重试，未提交的任务仍由数据库保留供其它进程接管。"""

    async def analyze_one(task_id: str, deadline: datetime) -> None:
        """分析事务失败时保留到期围栏，其他任务与运行跟踪仍可继续，日志不记录模型上下文或数据库输入。"""
        try:
            await analyze_task(db, settings, task_id, expected_deadline=deadline)
        except Exception as error:
            _log.warning("Test Agent background analysis failed (%s)", type(error).__name__)

    pending: set[asyncio.Task[None]] = set()
    with use_audit_actor("SYSTEM:AGENT_TASK_WORKER"):
        async with asyncio.TaskGroup() as group:
            while True:
                try:
                    count, claimed = await _take_due(db, _ANALYSIS_SLOTS - len(pending))
                except DatabaseError:
                    _log.warning("Test Agent background task refresh failed")
                    count, claimed = 0, []
                for task_id, deadline in claimed:
                    running = group.create_task(analyze_one(task_id, deadline))
                    pending.add(running)
                    running.add_done_callback(pending.discard)
                if count < 16:
                    await asyncio.sleep(1)

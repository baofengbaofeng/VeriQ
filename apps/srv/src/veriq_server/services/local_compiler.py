"""将提交节点的持久领取优先权与进程内唤醒绑定到同一次校验事务。"""

import asyncio
from datetime import timedelta
from uuid import uuid4

from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session

from ..db import Job
from ..settings import Settings
from .jobs import database_time

_SESSION_KEY = "local_compiler"
_PREFERENCE = timedelta(seconds=30)


class LocalCompiler:
    """服务每次启动使用独立标识，每个本地槽都有自己的唤醒事件。"""

    def __init__(self, settings: Settings) -> None:
        """将本地并发限制在配置值和部署总配额两者之间。"""
        self.node_id = str(uuid4())
        self.wakeups = tuple(
            asyncio.Event()
            for _ in range(min(settings.server_compiler_workers, settings.compile_slots))
        )
        self.versions = set(settings.server_compiler_release_dirs)
        if settings.server_compiler_release_dir:
            self.versions.add(settings.validation_engine_version)

    @property
    def session_info(self) -> dict[str, "LocalCompiler"]:
        """只给当前服务进程创建的写会话装配本地 Worker 引用。"""
        return {_SESSION_KEY: self}


def _wake_after_commit(session: Session) -> None:
    """外层事务提交后通知本地槽，保存点提交无法让 Worker 提前读取作业。"""
    if not session.in_nested_transaction():
        for wakeup in session.info[_SESSION_KEY].wakeups:
            wakeup.set()


async def queue_validation(session: AsyncSession, job: Job) -> None:
    """将草稿校验和派生重验证一起投递到持久队列，有匹配的本地发行时优先留给当前进程。"""
    local: LocalCompiler | None = session.info.get(_SESSION_KEY)
    if local is not None and job.required_capabilities["engineVersion"] in local.versions:
        clock = await database_time(session)
        job.server_compile_preferred_node = local.node_id
        job.server_compile_preferred_until = clock + _PREFERENCE
        if not event.contains(session.sync_session, "after_commit", _wake_after_commit):
            event.listen(session.sync_session, "after_commit", _wake_after_commit)
    session.add(job)

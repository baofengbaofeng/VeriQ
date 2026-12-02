"""在校验事务内写入提交节点的短期领取优先权，等外层提交完成才唤醒本机 Worker 读取持久作业。"""

import asyncio
from datetime import timedelta
from time import monotonic
from uuid import uuid4

from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session

from ..db import Database, Job, database_time
from ..settings import Settings

_SESSION_KEY = "local_compiler"
LOCAL_COMPILER_PREFERENCE = timedelta(seconds=30)


class LocalCompiler:
    """服务启动时生成独立节点标识，只有此次启动的本地槽共享该身份，各槽通过独立事件接收提交信号。"""

    def __init__(self, settings: Settings) -> None:
        """按本地 Worker 配置与部署编译总配额中的较小值分配槽，同时登记当前配置声明的本地引擎版本。"""
        self.node_id = str(uuid4())
        self.workers: list[asyncio.Task[None]] = []
        self.healthy_until = 0.0
        self.wakeups = tuple(
            asyncio.Event()
            for _ in range(min(settings.server_compiler_workers, settings.compile_slots))
        )
        self.versions = set(settings.server_compiler_release_dirs)
        if settings.server_compiler_release_dir:
            self.versions.add(settings.validation_engine_version)

    @property
    def session_info(self) -> dict[str, "LocalCompiler"]:
        """把当前进程的编译节点对象附到写会话的元数据，由同一会话决定提交的作业能否享有本地领取优先。"""
        return {_SESSION_KEY: self}

    def notify_queued(self) -> None:
        """唤醒本节点已启动的编译槽。"""
        for wakeup in self.wakeups:
            wakeup.set()


def local_compiler_for(db: Database, engine_version: str) -> LocalCompiler | None:
    """选出可优先领取指定引擎作业的服务端编译节点。"""
    local: LocalCompiler | None = (db.sessions.kw.get("info") or {}).get(_SESSION_KEY)
    return local if local is not None and engine_version in local.versions else None


def compiler_checks(db: Database) -> dict[str, bool]:
    """仅当前进程启动了内置编译槽才提供能力检查，公开响应复用采样结论且不返回全局队列数据。"""
    info = db.sessions.kw.get("info") or {}
    local: LocalCompiler | None = info.get(_SESSION_KEY)
    if local is None:
        return {}
    live = sum(not task.done() for task in local.workers)
    return {"compiler": live == len(local.wakeups) and monotonic() < local.healthy_until}


def _wake_after_commit(session: Session) -> None:
    """仅在外层事务提交后唤醒本地槽，避免保存点提交触发尚未持久化的作业读取或在最终回滚后留下通知。"""
    if not session.in_nested_transaction():
        session.info[_SESSION_KEY].notify_queued()


async def queue_validation(session: AsyncSession, job: Job) -> None:
    """草稿和派生重验证都进入持久队列，提交节点有匹配引擎时才以数据库时钟写入短期预留与提交后唤醒。"""
    local: LocalCompiler | None = session.info.get(_SESSION_KEY)
    if local is not None and job.required_capabilities["engineVersion"] in local.versions:
        clock = await database_time(session)
        job.server_compile_preferred_node = local.node_id
        job.server_compile_preferred_until = clock + LOCAL_COMPILER_PREFERENCE
        if not event.contains(session.sync_session, "after_commit", _wake_after_commit):
            event.listen(session.sync_session, "after_commit", _wake_after_commit)
    session.add(job)

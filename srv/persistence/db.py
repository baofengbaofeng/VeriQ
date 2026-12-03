"""持有已启动的 Django 控制服务和后台工作的安装配置，每次数据库使用在对应请求或维护阶段取得连接。"""

import asyncio
from datetime import datetime, timedelta
from logging import WARNING
from typing import TYPE_CHECKING

from django.db import DatabaseError

from srv.config.settings import Settings
from srv.core.log import log
from srv.core.logging_context import new_trace, use_trace
from srv.operations.audit_context import audit_actor, use_audit_actor
from srv.operations.services.audit_spool import OperationAuditSpool
from srv.persistence.django_orm import orm_alias, run_orm_transaction

if TYPE_CHECKING:
    from srv.execution.services.local_compiler import LocalCompiler

SESSION_ACTIVITY_INTERVAL = timedelta(minutes=1)
_SESSION_ACTIVITY_LIMIT = 64


class Database:
    """持有当前安装的配置、编译器与后台工作，数据库访问由本轮操作使用的 Django 安装别名负责。"""

    def __init__(self, settings: Settings):
        """登记编译和审计工作所需的配置及本机队列，创建服务上下文时保持离线并推迟打开数据库连接。"""
        self.settings = settings
        self.local_compiler: LocalCompiler | None = None
        self.operation_audit_spool = OperationAuditSpool(settings)
        self.pending_operation_audits: set[asyncio.Task[None]] = set()
        self._pending_activity: dict[str, datetime] = {}
        self._activity_writer: asyncio.Task[None] | None = None
        self._closing = False

    def record_session_activity(self, session_id: str, observed_at: datetime) -> None:
        """成功请求只将观察值加入有限队列，按会话合并重复记录，避免活动统计争占多个请求的数据库连接。

        身份认证和业务请求不等待写入；队列达到上限时暂缓登记新项，后续已认证请求仍会补充过期的活动记录。
        """
        if self._closing:
            return
        previous = self._pending_activity.get(session_id)
        if previous is not None:
            self._pending_activity[session_id] = max(previous, observed_at)
        elif len(self._pending_activity) < _SESSION_ACTIVITY_LIMIT:
            self._pending_activity[session_id] = observed_at
        if self._activity_writer is None and self._pending_activity:
            with use_trace(new_trace()), use_audit_actor("SYSTEM:SESSION_ACTIVITY"):
                self._activity_writer = asyncio.create_task(
                    self._write_session_activity()
                )

    async def _write_session_activity(self) -> None:
        """写入量限制为每个会话每分钟一次，由数据库判断时间门槛，跨进程乱序观察不会倒退或延长会话。

        独立事务只更新仍在有效期内的既有行，不创建记录；单个写入故障只丢弃该观察值，其他业务请求正常完成。
        """
        from srv.accounts.employee_orm import write_employee_session_activity

        try:
            alias = orm_alias(self.settings)
            actor = audit_actor()
            while self._pending_activity:
                session_id = next(iter(self._pending_activity))
                observed = self._pending_activity.pop(session_id)
                try:
                    await run_orm_transaction(
                        alias,
                        lambda: write_employee_session_activity(
                            alias,
                            session_id,
                            observed,
                            SESSION_ACTIVITY_INTERVAL,
                            actor,
                        ),
                    )
                except DatabaseError:
                    log("_undef", "accounts.session_activity_failed", level=WARNING)
        finally:
            self._activity_writer = None

    async def close(self) -> None:
        """停止会话活动更新并等待已接收的审计结算，每项数据库工作在自己的线程内归还所持连接。"""
        self._closing = True
        self._pending_activity.clear()
        if writer := self._activity_writer:
            writer.cancel()
            try:
                await writer
            except asyncio.CancelledError:
                pass
        if self.pending_operation_audits:
            try:
                async with asyncio.timeout(4):
                    await asyncio.gather(
                        *self.pending_operation_audits, return_exceptions=True
                    )
            except TimeoutError:
                log("_undef", "audit.shutdown_timeout", level=WARNING)

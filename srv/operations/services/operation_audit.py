"""追加独立操作审计，MySQL 不可用时保存本机副本供服务恢复后重放。"""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from logging import ERROR, WARNING
from pathlib import Path
from sqlite3 import Error as SpoolError

from django.db import DatabaseError, IntegrityError, transaction

from srv.operations.audit_context import audit_actor, use_audit_actor
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.core.log import log
from srv.core.logging_context import inbound_trace, use_trace
from srv.operations.operation_audit import OperationAuditEvent
from srv.core.clock import now
from srv.config.settings import Settings
from srv.operations.services.audit_spool import (
    AuditRecord,
    AuditReplayConflict,
    OperationAuditSpool,
)


def _record(event: OperationAuditEvent) -> AuditRecord:
    return AuditRecord(
        event.request_id, event.actor_id, event.workspace_id, event.action, audit_actor(), now()
    )


async def _write(db: Database, record: AuditRecord) -> None:
    """向现行审计表写入原始事件，提交回执丢失时按业务编号确认同一内容。"""
    alias = orm_alias(db.settings)
    from srv.operations.domain_audit_orm import record_domain_audit
    from srv.operations.models import AuditRow

    def write() -> None:
        """独立保存点隔离唯一索引冲突，使同一连接可以核对已提交的事件。"""
        try:
            with transaction.atomic(using=alias):
                record_domain_audit(
                    alias,
                    record.principal,
                    record.action,
                    actor_id=record.actor_id,
                    workspace_id=record.workspace_id,
                    record_id=record.request_id,
                    occurred_at=record.occurred_at,
                )
        except IntegrityError as error:
            row = AuditRow.objects.using(alias).filter(business_id=record.request_id).first()
            if row is None:
                cause = error.__cause__
                if (
                    record.workspace_id is not None
                    and cause is not None
                    and cause.args[:1] == (1452,)
                ):
                    raise AuditReplayConflict("Audit workspace no longer exists") from None
                raise
            if (
                row.actor_id if row.has_actor_id else None,
                row.workspace_id if row.has_workspace_id else None,
                row.action,
                row.created_by,
                row.has_target_id,
                row.has_source_version_id,
            ) != (
                record.actor_id,
                record.workspace_id,
                record.action,
                record.principal,
                False,
                False,
            ):
                raise AuditReplayConflict("Conflicting database audit event") from None

    with use_audit_actor(record.principal):
        await run_orm_transaction(alias, write, read_committed=True)


async def _defer(spool: OperationAuditSpool, record: AuditRecord, cause: str | None) -> None:
    fields = {
        "event_id": record.request_id,
        "actor_id": record.actor_id,
        "workspace_id": record.workspace_id,
        "action": record.action,
    }
    try:
        await asyncio.to_thread(spool.append, record)
    except (OSError, SpoolError, ValueError, TypeError) as error:
        log("_undef", "audit.write_failed", level=ERROR, **fields, error_type=type(error).__name__)
    else:
        if cause is not None:
            log("_undef", "audit.queued", level=WARNING, **fields, error_type=cause)


async def defer_operation_audit(settings: Settings, event: OperationAuditEvent) -> None:
    """将需要保持离线的 CLI 结果写入本机队列，落盘失败时发出诊断。"""
    try:
        spool = OperationAuditSpool(settings)
    except ValueError as error:
        log(
            "_undef",
            "audit.write_failed",
            level=ERROR,
            event_id=event.request_id,
            action=event.action,
            error_type=type(error).__name__,
        )
    else:
        await _defer(spool, _record(event), None)


async def record_operation_audit(db: Database, event: OperationAuditEvent) -> None:
    """审计写入由数据库生命周期持有，响应完成或客户端断开时继续结算。"""
    pending = asyncio.create_task(_persist(db, _record(event)))
    db.pending_operation_audits.add(pending)
    pending.add_done_callback(db.pending_operation_audits.discard)
    await asyncio.shield(pending)


async def _persist(db: Database, record: AuditRecord) -> None:
    """使用固定编号和原始时间；数据库重试耗尽时将完成结果提交本机队列。"""
    try:
        async with asyncio.timeout(2):
            for attempt in range(2):
                try:
                    await _write(db, record)
                    return
                except DatabaseError:
                    if attempt:
                        raise
                    await asyncio.sleep(0.05)
    except asyncio.CancelledError:
        await asyncio.shield(_defer(db.operation_audit_spool, record, "CancelledError"))
        raise
    except (DatabaseError, TimeoutError, AuditReplayConflict) as error:
        await _defer(db.operation_audit_spool, record, type(error).__name__)


async def replay_operation_audit_batch(db: Database) -> int:
    """按批恢复待送达记录，拒绝本地篡改和同 ID 异内容的冲突，保留重试项。"""
    spool = db.operation_audit_spool
    settled = 0
    unavailable: set[Path] = set()
    for pending in await asyncio.to_thread(spool.pending):
        if pending.path in unavailable:
            continue
        rejected = False
        try:
            record = pending.record()
            with use_trace(inbound_trace({}, record.request_id)):
                async with asyncio.timeout(2):
                    await _write(db, record)
        except (ValueError, TypeError) as error:
            rejected = True
            log("_undef", "audit.replay_rejected", level=ERROR, error_type=type(error).__name__)
        except (DatabaseError, TimeoutError):
            break
        try:
            await asyncio.to_thread(spool.settle, pending, reject=rejected)
        except (OSError, SpoolError) as error:
            unavailable.add(pending.path)
            log(
                "_undef",
                "audit.spool_unavailable",
                level=ERROR,
                phase="settle",
                error_type=type(error).__name__,
            )
            continue
        settled += 1
    return settled


@asynccontextmanager
async def replaying_operation_audits(db: Database) -> AsyncIterator[None]:
    """控制面和 MCP 启动即开启补传，退出时先停止重试，再释放 MySQL 连接池。"""

    async def replay() -> None:
        while True:
            await asyncio.sleep(0.05 if await replay_operation_audit_batch(db) else 2)

    worker = asyncio.create_task(replay())
    try:
        yield
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)

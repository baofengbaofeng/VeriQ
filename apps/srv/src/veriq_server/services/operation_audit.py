"""追加独立操作审计，MySQL 不可用时保存本机副本供服务恢复后重放。"""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from logging import ERROR, WARNING
from pathlib import Path
from sqlite3 import Error as SpoolError

from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from ..audit_context import audit_actor, use_audit_actor
from ..db import AuditLog, Database
from ..log import log
from ..logging_context import inbound_trace, use_trace
from ..operation_audit import OperationAuditEvent
from ..service import now
from ..settings import Settings
from .audit_spool import AuditRecord, AuditReplayConflict, OperationAuditSpool


def _record(event: OperationAuditEvent) -> AuditRecord:
    return AuditRecord(
        event.request_id, event.actor_id, event.workspace_id, event.action, audit_actor(), now()
    )


async def _write(db: Database, record: AuditRecord) -> None:
    with use_audit_actor(record.principal):
        try:
            async with db.sessions.begin() as session:
                session.add(
                    AuditLog(
                        id=record.request_id,
                        actor_id=record.actor_id,
                        workspace_id=record.workspace_id,
                        action=record.action,
                        created_at=record.occurred_at,
                    )
                )
        except IntegrityError as error:
            async with db.sessions() as session:
                row = await session.get(AuditLog, record.request_id)
            if row is None:
                # 逻辑引用触发器以 1452 报告已不存在的工作区，例如恢复到工作区创建之前。
                if (
                    record.workspace_id is not None
                    and error.orig is not None
                    and error.orig.args[:1] == (1452,)
                ):
                    raise AuditReplayConflict("Audit workspace no longer exists") from None
                raise
            if (
                row.actor_id,
                row.workspace_id,
                row.action,
                getattr(row, "created_by"),
                row.target_id,
                row.source_version_id,
            ) != (
                record.actor_id,
                record.workspace_id,
                record.action,
                record.principal,
                None,
                None,
            ):
                raise AuditReplayConflict("Conflicting database audit event") from None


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
    except (ValueError, SQLAlchemyError) as error:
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
                except SQLAlchemyError:
                    if attempt:
                        raise
                    await asyncio.sleep(0.05)
    except asyncio.CancelledError:
        await asyncio.shield(_defer(db.operation_audit_spool, record, "CancelledError"))
        raise
    except (SQLAlchemyError, TimeoutError, AuditReplayConflict) as error:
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
        except (SQLAlchemyError, TimeoutError):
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

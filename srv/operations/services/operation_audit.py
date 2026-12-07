"""Append independent operation audits and spool them locally during a MySQL outage.

The service replays the local copy after MySQL recovers.
"""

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
    """Write the raw event to the current audit table; when the commit receipt is lost.

    Confirm the same content by business ID.
    """
    alias = orm_alias(db.settings)
    # Early CLI operations can queue audit records before the Django model registry exists.
    # pylint: disable-next=import-outside-toplevel
    from srv.operations.domain_audit_orm import record_domain_audit

    # Replay reads mapped audit rows after Django has initialized the installation connection.
    # pylint: disable-next=import-outside-toplevel
    from srv.operations.models import AuditRow

    def write() -> None:
        """An independent savepoint isolates unique-index conflicts.

        The same connection can verify already-committed events.
        """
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
    """Write CLI results that must remain offline into the local queue, emitting diagnostics when persistence fails."""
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
    """Audit writes are held by the database lifecycle.

    Continue settling when the response completes or the client disconnects.
    """
    pending = asyncio.create_task(_persist(db, _record(event)))
    db.pending_operation_audits.add(pending)
    pending.add_done_callback(db.pending_operation_audits.discard)
    await asyncio.shield(pending)


async def _persist(db: Database, record: AuditRecord) -> None:
    """Use fixed IDs and original times; when database retries are exhausted.

    Submit the completion result to the local queue.
    """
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
    """Restore pending records in batches, reject local tampering and same-ID different-content conflicts.

    Keep retry items.
    """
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
    """The control plane and MCP start replay on startup, and on exit first stop retries.

    Then release the MySQL connection pool.
    """

    async def replay() -> None:
        while True:
            await asyncio.sleep(0.05 if await replay_operation_audit_batch(db) else 2)

    worker = asyncio.create_task(replay())
    try:
        yield
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)

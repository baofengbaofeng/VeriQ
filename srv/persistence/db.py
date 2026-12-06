"""Hold the installation configuration of the started Django control service and background work.

Each database use obtains a connection at the corresponding request or maintenance phase.
"""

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
    """Hold the configuration, compiler, and background work of the current installation.

    Database access is handled by the Django installation alias used in this operation round.
    """

    def __init__(self, settings: Settings):
        """Register the configuration and local queue needed by compilation and audit work.

        Stay offline when creating the service context and defer opening database connections.
        """
        self.settings = settings
        self.local_compiler: LocalCompiler | None = None
        self.operation_audit_spool = OperationAuditSpool(settings)
        self.pending_operation_audits: set[asyncio.Task[None]] = set()
        self._pending_activity: dict[str, datetime] = {}
        self._activity_writer: asyncio.Task[None] | None = None
        self._closing = False

    def record_session_activity(self, session_id: str, observed_at: datetime) -> None:
        """A successful request only adds the observation to a bounded queue and merges duplicate records per session.

        Preventing activity statistics from competing for multiple requests' database connections.

        Authentication and business requests do not wait for the write; when the queue reaches its limit, new items are
        deferred, and later authenticated requests still supplement expired activity records.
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
        """The write volume is limited to once per session per minute, with the database judging the time threshold.

        Out-of-order observations across processes do not move sessions backward or extend them.

        An independent transaction only updates existing rows still within their validity period and does not create
        records; a single write failure discards only that observation, and other business requests complete normally.
        """
        # This deferred job loads employee models only once Django has set up the native transaction.
        # pylint: disable-next=import-outside-toplevel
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
        """Stop session activity updates and wait for already-received audit settlement.

        Each database task returns its held connection in its own thread.
        """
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

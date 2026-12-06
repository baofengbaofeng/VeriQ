"""Coalesce notification version queries for active SSE connections and schedule due deliveries."""

import asyncio
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass, field
from itertools import batched
from logging import WARNING

from asgiref.sync import sync_to_async
from django.db import DatabaseError

from srv.operations.audit_context import use_audit_actor
from srv.core.log import log
from srv.core.logging_context import new_trace, use_trace
from srv.core.problem import Problem

_POLL_SECONDS = 2
_STREAM_LIMIT = 1024
_BATCH_SIZE = 100


async def _native_poll[**P, T](operation: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T:
    task = asyncio.create_task(sync_to_async(operation, thread_sensitive=False)(*args, **kwargs))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # Keep the cancellation task while the MySQL synchronous driver is still working; node shutdown waits for the
        # connection and transaction to exit.
        with suppress(DatabaseError):
            await task
        raise


@dataclass(eq=False)
class _Subscriber:
    """Each connection keeps only the latest delivery revision; slow clients need not retain per-event items.

    Re-fetching a snapshot can recover any coalesced intermediate version.
    """

    user_id: str
    session_id: str
    pending: asyncio.Queue[str | None] = field(default_factory=lambda: asyncio.Queue(maxsize=1))
    revision: str | None = None

    def send(self, revision: str | None) -> None:
        """Replace directly when the queue has an unwritten state; connection close.

        Authorization loss release the wait with an empty value, avoiding sustained backlog or connection occupation.
        """
        if self.pending.full():
            self.pending.get_nowait()
        self.pending.put_nowait(revision)
        self.revision = revision


class NotificationWatcher:
    """Each application node coalesces session checks and version reads for all its active connections.

    In-process subscriptions only deliver committed state from the database.
    """

    def __init__(self, alias: str):
        """The reader binds the current Django database alias and a bounded connection set.

        Construction does not start tasks, and reading stops when the last connection leaves.
        """
        self.alias = alias
        self._subscribers: set[_Subscriber] = set()
        self._task: asyncio.Task[None] | None = None
        self._delivery: asyncio.Task[None] | None = None
        self._draining: set[asyncio.Task[None]] = set()
        self._closed = False
        self._wake = asyncio.Event()

    def subscribe(self, user_id: str, session_id: str) -> _Subscriber:
        """Establish a local subscription after successfully verifying the session.

        Wake the node-shared reader to obtain the first persisted version, and do not accept version cursors from the
        client.
        """
        if self._closed:
            raise Problem(503, "NOTIFICATION_UNAVAILABLE", "Inbox stream is unavailable")
        if len(self._subscribers) >= _STREAM_LIMIT:
            raise Problem(429, "NOTIFICATION_STREAM_LIMIT", "Too many inbox streams on this node")
        subscriber = _Subscriber(user_id, session_id)
        self._subscribers.add(subscriber)
        self._wake.set()
        if self._task is None:
            with use_trace(new_trace()), use_audit_actor("SYSTEM:NOTIFICATION_WATCHER"):
                self._task = asyncio.create_task(self._read())
        return subscriber

    def unsubscribe(self, subscriber: _Subscriber) -> None:
        """Remove the connection before releasing the wait; when the node has no subscriptions.

        Cancel the current reading task, and a new subscription can start a new reading cycle to restore state.
        """
        self._subscribers.discard(subscriber)
        if not self._subscribers and self._task is not None:
            self._cancel(self._task)
            self._task = None
            self._stop_delivery()

    async def close(self) -> None:
        """After the application stops, release the node's remaining connections and database tasks.

        Wait for cancellation to complete before returning to the connection pool; other nodes can continue processing
        undelivered records.
        """
        self._closed = True
        tasks = self._draining | {task for task in (self._task, self._delivery) if task is not None}
        for subscriber in self._subscribers:
            subscriber.send(None)
        self._subscribers.clear()
        self._task = self._delivery = None
        for task in tasks:
            if task not in self._draining:
                task.cancel()
        for task in tasks:
            with suppress(asyncio.CancelledError):
                await task

    def _stop_delivery(self) -> None:
        """When the node stops listening, also abandon the locally waiting delivery transaction.

        The next request resumes from the still-incomplete persisted records.
        """
        if self._delivery is not None:
            self._cancel(self._delivery)
            self._delivery = None

    def _cancel(self, task: asyncio.Task[None]) -> None:
        """When the last subscription exits, keep the cancellation task until the database has rolled back.

        A node stopping afterward can wait for tasks already leaving the scheduler.
        """
        self._draining.add(task)
        task.add_done_callback(self._draining.discard)
        task.cancel()

    async def _deliver(self) -> None:
        """Due delivery may queue for the write lock; use a separate transaction.

        Task to avoid delaying session revocation and inbox version reads for all connections.
        """
        try:
            with use_audit_actor("SYSTEM:NOTIFICATION_DELIVERY"):
                # The ASGI bootstrap constructs the watcher before it can import model-backed operations.
                # pylint: disable-next=import-outside-toplevel
                from srv.notifications.services.inbox_orm import poll_native_notification_delivery

                await _native_poll(poll_native_notification_delivery, self.alias)
        except DatabaseError:
            log("_undef", "notification.delivery_scan_failed", level=WARNING)
        finally:
            if self._delivery is asyncio.current_task():
                self._delivery = None

    async def _read(self) -> None:
        """Advance due events and committed versions independently each round; after a database exception in one round.

        Re-read, and restore updates from persisted versions.
        """
        try:
            while self._subscribers:
                self._wake.clear()
                if self._delivery is None:
                    self._delivery = asyncio.create_task(self._deliver())
                try:
                    await self._refresh()
                except DatabaseError:
                    log("_undef", "notification.version_scan_failed", level=WARNING)
                if not self._subscribers:
                    break
                try:
                    await asyncio.wait_for(self._wake.wait(), timeout=_POLL_SECONDS)
                except TimeoutError:
                    continue
        finally:
            if self._task is asyncio.current_task():
                self._task = None
                self._stop_delivery()

    async def _refresh(self) -> None:
        """Batch-check the current owner, account state, and database expiration by real session primary key.

        Invalid connections receive no further delivery revisions.
        """
        # Resolve the model-backed polling operation after the Django app registry is ready.
        # pylint: disable-next=import-outside-toplevel
        from srv.notifications.services.inbox_orm import poll_native_notification_revisions

        subscribers = tuple(self._subscribers)
        grouped: dict[str, list[_Subscriber]] = {}
        for subscriber in subscribers:
            grouped.setdefault(subscriber.session_id, []).append(subscriber)
        for session_ids in batched(grouped, _BATCH_SIZE):
            active, revisions = await _native_poll(
                poll_native_notification_revisions, self.alias, session_ids
            )
            for session_id in session_ids:
                for subscriber in grouped[session_id]:
                    if subscriber not in self._subscribers:
                        continue
                    if active.get(session_id) != subscriber.user_id:
                        subscriber.send(None)
                        self._subscribers.discard(subscriber)
                        continue
                    revision = revisions.get(subscriber.user_id, "0")
                    if subscriber.revision != revision:
                        subscriber.send(revision)

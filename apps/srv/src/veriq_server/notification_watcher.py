"""为活跃 SSE 连接合并通知版本查询，并调度到期投递。"""

import asyncio
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass, field
from itertools import batched
from logging import WARNING

from asgiref.sync import sync_to_async
from django.db import DatabaseError
from sqlalchemy import func, select
from sqlalchemy.exc import SQLAlchemyError

from .audit_context import use_audit_actor
from .log import log
from .logging_context import new_trace, use_trace
from .db import Database, User, UserSession
from .service import Problem
from .services.notification_inbox import (
    deliver_due_notifications,
    notification_revisions,
)

_POLL_SECONDS = 2
_STREAM_LIMIT = 1024
_BATCH_SIZE = 100


async def _native_poll[**P, T](operation: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T:
    task = asyncio.create_task(sync_to_async(operation, thread_sensitive=False)(*args, **kwargs))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # MySQL 同步驱动仍在工作时保留取消任务，节点关闭会等连接与事务退出。
        with suppress(DatabaseError):
            await task
        raise


@dataclass(eq=False)
class _Subscriber:
    """每条连接只保留最新投递版本，慢客户端无需保留逐条事件，重新取快照可以恢复任意合并的中间版本。"""

    user_id: str
    session_id: str
    pending: asyncio.Queue[str | None] = field(default_factory=lambda: asyncio.Queue(maxsize=1))
    revision: str | None = None

    def send(self, revision: str | None) -> None:
        """队列中有尚未写出的状态时直接替换，连接关闭和授权失效以空值解除等待，避免持续积压或占用连接。"""
        if self.pending.full():
            self.pending.get_nowait()
        self.pending.put_nowait(revision)
        self.revision = revision


class NotificationWatcher:
    """每个应用节点合并本节点所有活跃连接的会话检查和版本读取，进程内订阅只负责把数据库中已提交的状态送出。"""

    def __init__(self, db: Database):
        """读取器只持有应用数据库和有限连接集合，构造应用时不启动任务，最后一条连接离开时停止读取。"""
        self.db = db
        self._subscribers: set[_Subscriber] = set()
        self._task: asyncio.Task[None] | None = None
        self._delivery: asyncio.Task[None] | None = None
        self._draining: set[asyncio.Task[None]] = set()
        self._closed = False
        self._wake = asyncio.Event()
        self.native_database: str | None = None

    def subscribe(self, user_id: str, session_id: str) -> _Subscriber:
        """在成功验证会话后建立本地订阅，唤醒节点共享读取器获取首个持久化版本，不从客户端接收版本游标。"""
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
        """先移除连接再释放等待，节点没有订阅时取消当前读取任务，新订阅可启动新的读取周期恢复状态。"""
        self._subscribers.discard(subscriber)
        if not self._subscribers and self._task is not None:
            self._cancel(self._task)
            self._task = None
            self._stop_delivery()

    async def close(self) -> None:
        """应用停止后解除本节点剩余连接与数据库任务，等待取消完成再归还连接池，其他节点可继续处理未投递记录。"""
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
        """节点停止监听时一并放弃本地正在等待的投递事务，下一次请求会从仍未完成的持久化记录继续恢复。"""
        if self._delivery is not None:
            self._cancel(self._delivery)
            self._delivery = None

    def _cancel(self, task: asyncio.Task[None]) -> None:
        """最后一个订阅退出时保留取消任务直到数据库已回滚，节点随后停止也可以等待已离开调度器的任务。"""
        self._draining.add(task)
        task.add_done_callback(self._draining.discard)
        task.cancel()

    async def _deliver(self) -> None:
        """到期投递可能排队获取写锁，使用单独的事务与任务，避免延误所有连接的会话撤销和收件箱版本读取。"""
        try:
            with use_audit_actor("SYSTEM:NOTIFICATION_DELIVERY"):
                if self.native_database is not None:
                    from .notification_drf import poll_native_notification_delivery

                    await _native_poll(poll_native_notification_delivery, self.native_database)
                else:
                    async with self.db.sessions.begin() as session:
                        await deliver_due_notifications(session, limit=_BATCH_SIZE)
        except (DatabaseError, SQLAlchemyError):
            log("_undef", "notification.delivery_scan_failed", level=WARNING)
        finally:
            if self._delivery is asyncio.current_task():
                self._delivery = None

    async def _read(self) -> None:
        """每轮独立推进到期事件和已提交版本，某一轮数据库异常后重新读取，恢复时由持久化版本补齐更新。"""
        try:
            while self._subscribers:
                self._wake.clear()
                if self._delivery is None:
                    self._delivery = asyncio.create_task(self._deliver())
                try:
                    await self._refresh()
                except (DatabaseError, SQLAlchemyError):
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
        """按真实会话主键批量核对当前所有者、账户状态和数据库过期时间，失效连接收不到后续投递版本。"""
        subscribers = tuple(self._subscribers)
        grouped: dict[str, list[_Subscriber]] = {}
        for subscriber in subscribers:
            grouped.setdefault(subscriber.session_id, []).append(subscriber)
        for session_ids in batched(grouped, _BATCH_SIZE):
            if self.native_database is not None:
                from .notification_drf import poll_native_notification_revisions

                active, revisions = await _native_poll(
                    poll_native_notification_revisions, self.native_database, session_ids
                )
            else:
                async with self.db.sessions() as session:
                    rows = await session.execute(
                        select(UserSession.id, UserSession.user_id)
                        .join(User, User.id == UserSession.user_id)
                        .where(
                            UserSession.id.in_(session_ids),
                            UserSession.expires_at > func.utc_timestamp(6),
                            User.disabled.is_(False),
                        )
                    )
                    active = dict(rows.tuples().all())
                    revisions = await notification_revisions(session, set(active.values()))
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

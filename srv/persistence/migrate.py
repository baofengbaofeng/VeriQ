"""使用同一物理 MySQL 连接持有数据库级命名锁，由 Django 执行首次结构迁移并确认双版本记录。"""

import asyncio
from contextlib import suppress
from hashlib import sha256
from threading import Event
from typing import TYPE_CHECKING

from django.db import connections
from django.db.migrations.executor import MigrationExecutor
from django.db.migrations.recorder import MigrationRecorder

from srv.config.settings import Settings
from srv.migrations.mysql_initial import (
    APP_LABEL,
    INITIAL_HEAD,
    INITIAL_NAME,
    INITIALIZING,
    RECORDER_TABLE,
    initial_inventory,
)
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.persistence.schema_inspection import read_signatures, read_trigger_signatures
from srv.persistence.schema_integrity import (
    audited_rows,
    inspect_schema_integrity,
    installed_heads,
    packaged_heads,
    recorder_rows,
    schema_session_violations,
)

if TYPE_CHECKING:
    from django.db.backends.base.base import BaseDatabaseWrapper


def _migration_lock_name(database: object) -> str:
    """从当前连接选中的逻辑数据库名派生迁移及恢复共用的命名锁，使同一安装的独立进程保持互斥。"""
    if not isinstance(database, str) or not database:
        raise RuntimeError("MIGRATION_SCHEMA_UNKNOWN")
    return "veriq_migrate_" + sha256(database.encode("utf-8")).hexdigest()[:48]


def _migrate_initial(connection: "BaseDatabaseWrapper") -> None:
    """区分空库、可信安装前缀和已应用版本，拒绝未标记的已有表、重复记录或物理结构漂移。"""
    if packaged_heads() != (INITIAL_HEAD,):
        raise RuntimeError("MIGRATION_PACKAGED_HEAD_UNEXPECTED")
    initial = (APP_LABEL, INITIAL_NAME)
    marker = (APP_LABEL, INITIALIZING)
    with connection.cursor() as cursor:
        if schema_session_violations(cursor):
            raise RuntimeError("MIGRATION_SESSION_UNSAFE")
        current = read_signatures(cursor)
        frozen = initial_inventory()["tables"]
        if any(frozen.get(name) != signature for name, signature in current.items()):
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        records = recorder_rows(cursor) if RECORDER_TABLE in current else ()
        if not records and (current.keys() - {RECORDER_TABLE} or read_trigger_signatures(cursor)):
            raise RuntimeError("MIGRATION_UNMARKED_SCHEMA")
        if records not in ((), (marker,), (initial,), (initial, marker)):
            raise RuntimeError("MIGRATION_RECORDER_DRIFT")

    framework = MigrationRecorder(connection)
    if initial not in records:
        if marker not in records:
            framework.record_applied(*marker)
        MigrationExecutor(connection).migrate([initial])

    if inspect_schema_integrity(connection):
        raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
    with connection.cursor() as cursor:
        records = recorder_rows(cursor)
        if records not in ((initial,), (initial, marker)) or audited_rows(cursor) != (
            (INITIAL_HEAD, 0),
        ):
            raise RuntimeError("MIGRATION_RECORDER_DRIFT")
    if marker in records:
        framework.record_unapplied(*marker)
    if installed_heads(connection) != (INITIAL_HEAD,):
        raise RuntimeError("MIGRATION_RECORDER_DRIFT")


def _release_lock(connection: "BaseDatabaseWrapper", name: str, owner: int, driver: object) -> None:
    """仅允许原物理 MySQL 连接在确认连接编号后释放锁，驱动重连或失效均作为未确认状态处理。"""
    if connection.connection is not driver:
        raise RuntimeError("MIGRATION_LOCK_RELEASE_UNCONFIRMED")
    with connection.cursor() as cursor:
        cursor.execute("SELECT CONNECTION_ID()")
        if cursor.fetchone() != (owner,):
            raise RuntimeError("MIGRATION_LOCK_RELEASE_UNCONFIRMED")
        cursor.execute("SELECT RELEASE_LOCK(%s)", (name,))
        if cursor.fetchone() != (1,):
            raise RuntimeError("MIGRATION_LOCK_RELEASE_UNCONFIRMED")


def _run_migration(alias: str, timeout: int, stopped: Event) -> None:
    """持数据库级命名锁，等待期间取消会放弃迁移，持锁后的主要异常优先于附加的清理故障。"""
    connection = connections[alias]
    with connection.cursor() as cursor:
        cursor.execute("SELECT VERSION(), DATABASE(), CONNECTION_ID()")
        version, database, owner = cursor.fetchone()
        if not str(version).startswith("8.4.") or "mariadb" in str(version).lower():
            raise ValueError("VeriQ requires MySQL 8.4")
        name = _migration_lock_name(database)
        driver = connection.connection
        try:
            cursor.execute("SELECT GET_LOCK(%s, %s)", (name, timeout))
            acquired = cursor.fetchone()
        except Exception:
            # 获取结果未知时由外层关闭同一专用连接释放可能持有的锁，新会话的状态无法证明原锁是否取得。
            raise RuntimeError("MIGRATION_LOCK_ACQUIRE_UNCONFIRMED") from None
    if acquired == (0,):
        raise RuntimeError("MIGRATION_LOCK_BUSY")
    if acquired != (1,):
        raise RuntimeError("MIGRATION_LOCK_ACQUIRE_UNCONFIRMED")

    try:
        if not stopped.is_set():
            _migrate_initial(connection)
    except BaseException as error:
        released = False
        with suppress(BaseException):
            _release_lock(connection, name, owner, driver)
            released = True
        if not released:
            error.add_note("MIGRATION_LOCK_RELEASE_UNCONFIRMED")
        raise
    try:
        _release_lock(connection, name, owner, driver)
    except Exception:
        raise RuntimeError("MIGRATION_LOCK_RELEASE_UNCONFIRMED") from None


async def migrate(settings: Settings, *, lock_timeout_seconds: int = 60) -> None:
    """在独立线程的专用 Django 连接上等待 MySQL 安装锁，应用并核对实际迁移后才报告完成。"""
    if (
        not isinstance(lock_timeout_seconds, int)
        or isinstance(lock_timeout_seconds, bool)
        or not 0 <= lock_timeout_seconds <= 60
    ):
        raise ValueError("MIGRATION_LOCK_TIMEOUT_INVALID")
    alias = orm_alias(settings)
    stopped = Event()
    worker = asyncio.create_task(
        run_orm_connection(alias, lambda: _run_migration(alias, lock_timeout_seconds, stopped))
    )
    try:
        await asyncio.shield(worker)
    except asyncio.CancelledError as cancellation:
        stopped.set()
        (outcome,) = await asyncio.shield(asyncio.gather(worker, return_exceptions=True))
        if isinstance(outcome, Exception):
            cancellation.add_note("MIGRATION_CANCELLED_WORKER_FAILED")
        raise

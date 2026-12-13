"""Use independent MySQL connections to verify the migration named lock, wait cancellation, release confirmation.

Real mutual exclusion between connections.
"""

import asyncio
from threading import Event
from typing import cast

from django.db import connections
from django.db.backends.utils import CursorWrapper
import pytest

from srv.config.settings import Settings
from srv.persistence import migrate as migration
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.persistence.schema_integrity import installed_heads, packaged_heads

_LOCK_QUERY = "SELECT CONCAT('veriq_migrate_', LEFT(SHA2(DATABASE(), 256), 48))"


def _observed_owner(alias: str) -> int | None:
    """Use the MySQL-computed lock name on another connection to observe the owner.

    This avoids reusing the Python naming calculation under test.
    """
    with connections[alias].cursor() as cursor:
        cursor.execute(f"SELECT IS_USED_LOCK(({_LOCK_QUERY}))")
        return cursor.fetchone()[0]


async def test_two_migrations_contend_on_the_same_real_lock(migration_settings, monkeypatch):
    """Pause the first real Django migration to check its physical connection owns the lock.

    The second connection is rejected immediately while a waiter eventually succeeds.
    """
    alias = orm_alias(migration_settings)
    entry = asyncio.Event()
    waiting = asyncio.Event()
    migrated = asyncio.Event()
    proceed = Event()
    release = Event()
    loop = asyncio.get_running_loop()
    owners = []
    wait_seconds = 30
    run = migration._migrate_release
    execute = CursorWrapper.execute

    def observe(connection):
        with connection.cursor() as cursor:
            cursor.execute("SELECT CONNECTION_ID()")
            owners.append(cursor.fetchone()[0])
        if len(owners) == 1:
            loop.call_soon_threadsafe(entry.set)
            assert proceed.wait(10)
        run(connection)
        # Hold the same real lock at the end of DDL. The waiter's timeout should measure lock
        # handoff, independently of how long a clean installation takes on the test machine.
        if len(owners) == 1:
            loop.call_soon_threadsafe(migrated.set)
            assert release.wait(10)

    def observe_wait(cursor, sql, params=None):
        if sql.startswith("SELECT GET_LOCK") and params[1] == wait_seconds:
            loop.call_soon_threadsafe(waiting.set)
        return execute(cursor, sql, params)

    monkeypatch.setattr(migration, "_migrate_release", observe)
    monkeypatch.setattr(CursorWrapper, "execute", observe_wait)
    first = asyncio.create_task(migration.migrate(migration_settings))
    second = None
    try:
        await asyncio.wait_for(entry.wait(), 5)
        assert await run_orm_connection(alias, lambda: _observed_owner(alias)) == owners[0]
        with pytest.raises(RuntimeError, match="^MIGRATION_LOCK_BUSY$"):
            await migration.migrate(migration_settings, lock_timeout_seconds=0)
        proceed.set()
        finished = asyncio.create_task(migrated.wait())
        try:
            done, _ = await asyncio.wait(
                {first, finished}, timeout=600, return_when=asyncio.FIRST_COMPLETED
            )
            if first in done:
                await first
                pytest.fail("The migration returned before the lock handoff")
            assert finished in done
        finally:
            finished.cancel()
            await asyncio.gather(finished, return_exceptions=True)
        assert await run_orm_connection(alias, lambda: _observed_owner(alias)) == owners[0]
        second = asyncio.create_task(
            migration.migrate(migration_settings, lock_timeout_seconds=wait_seconds)
        )
        await asyncio.wait_for(waiting.wait(), 5)
        assert not second.done() and len(owners) == 1
        release.set()
        await asyncio.wait_for(asyncio.gather(first, second), 45)
    finally:
        proceed.set()
        release.set()
        await asyncio.gather(first, *([second] if second else []), return_exceptions=True)
    assert len(set(owners)) == 2
    assert await run_orm_connection(alias, lambda: _observed_owner(alias)) is None
    assert (
        await run_orm_connection(alias, lambda: installed_heads(connections[alias]))
        == packaged_heads()
    )


async def test_cancelled_waiter_does_not_start_ddl_when_lock_becomes_available(
    migration_settings, monkeypatch
):
    """Cancel a waiter while an external connection holds the lock, then release the external lock.

    Verify the cancelled session performed no migration and returned the actual lock.
    """
    alias = orm_alias(migration_settings)
    locked = asyncio.Event()
    waiting = asyncio.Event()
    unlock = Event()
    loop = asyncio.get_running_loop()
    execute = CursorWrapper.execute

    def external() -> None:
        with connections[alias].cursor() as cursor:
            cursor.execute(_LOCK_QUERY)
            (name,) = cursor.fetchone()
            cursor.execute("SELECT GET_LOCK(%s, 0)", (name,))
            assert cursor.fetchone() == (1,)
            loop.call_soon_threadsafe(locked.set)
            assert unlock.wait(10)
            cursor.execute("SELECT RELEASE_LOCK(%s)", (name,))
            assert cursor.fetchone() == (1,)

    def observe_wait(cursor, sql, params=None):
        if sql.startswith("SELECT GET_LOCK") and params and len(params) == 2:
            loop.call_soon_threadsafe(waiting.set)
        return execute(cursor, sql, params)

    monkeypatch.setattr(CursorWrapper, "execute", observe_wait)
    holder = asyncio.create_task(run_orm_connection(alias, external))
    waiter = None
    try:
        await asyncio.wait_for(locked.wait(), 5)
        waiter = asyncio.create_task(migration.migrate(migration_settings, lock_timeout_seconds=8))
        await asyncio.wait_for(waiting.wait(), 5)
        waiter.cancel()
        await asyncio.sleep(0)
        unlock.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(waiter, 10)
    finally:
        unlock.set()
        await asyncio.gather(holder, *([waiter] if waiter else []), return_exceptions=True)
    assert await run_orm_connection(alias, lambda: _observed_owner(alias)) is None

    def verify_empty() -> None:
        with connections[alias].cursor() as cursor:
            cursor.execute("SHOW TABLES")
            assert not cursor.fetchall()

    await run_orm_connection(alias, verify_empty)


@pytest.mark.parametrize("has_primary", [True, False])
async def test_killed_session_reports_unconfirmed_release_and_allows_fresh_owner(
    migration_settings, monkeypatch, has_primary
):
    """Terminate the migration session from another real connection, verifying the first exception takes precedence.

    A new connection can truly reacquire and release the named lock.
    """
    alias = orm_alias(migration_settings)
    run = migration._migrate_release
    primary = RuntimeError("initial primary failure")

    def disconnect(connection) -> None:
        with connection.cursor() as cursor:
            cursor.execute("SELECT CONNECTION_ID()")
            (owner,) = cursor.fetchone()
        with connections[alias].copy(alias=alias).temporary_connection() as observer:
            observer.execute("KILL CONNECTION %s", (owner,))
        if has_primary:
            raise primary

    with monkeypatch.context() as patch:
        patch.setattr(migration, "_migrate_release", disconnect)
        expected = (
            "initial primary failure" if has_primary else "MIGRATION_LOCK_RELEASE_UNCONFIRMED"
        )
        with pytest.raises(RuntimeError, match=expected) as received:
            await migration.migrate(migration_settings)
    if has_primary:
        assert received.value is primary
        assert "MIGRATION_LOCK_RELEASE_UNCONFIRMED" in primary.__notes__
    assert await run_orm_connection(alias, lambda: _observed_owner(alias)) is None
    assert migration._migrate_release is run
    await migration.migrate(migration_settings, lock_timeout_seconds=0)


async def test_acquisition_unknown_does_not_apply_and_closes_uncertain_owner(
    migration_settings, monkeypatch
):
    """Simulate the server holding the lock while the client never receives the success receipt.

    An independent connection confirms no named lock or structure change remains after failure.
    """
    alias = orm_alias(migration_settings)
    execute = CursorWrapper.execute

    def lose_reply(cursor, sql, params=None):
        result = execute(cursor, sql, params)
        if sql.startswith("SELECT GET_LOCK"):
            assert cursor.fetchone() == (1,)
            raise RuntimeError("lost response after lock acquire")
        return result

    with monkeypatch.context() as patch:
        patch.setattr(CursorWrapper, "execute", lose_reply)
        with pytest.raises(RuntimeError, match="^MIGRATION_LOCK_ACQUIRE_UNCONFIRMED$"):
            await migration.migrate(migration_settings)
    assert await run_orm_connection(alias, lambda: _observed_owner(alias)) is None

    def verify_empty() -> None:
        with connections[alias].cursor() as cursor:
            cursor.execute("SHOW TABLES")
            assert not cursor.fetchall()

    await run_orm_connection(alias, verify_empty)


@pytest.mark.parametrize("timeout", [-1, 61, True, 1.0, None])
async def test_invalid_timeout_rejected_before_database_access(timeout):
    """An invalid wait limit should be rejected before reading installation configuration or opening a MySQL connection.

    Bounding the acceptable real integer range.
    """
    with pytest.raises(ValueError, match="^MIGRATION_LOCK_TIMEOUT_INVALID$"):
        await migration.migrate(cast(Settings, None), lock_timeout_seconds=timeout)


@pytest.mark.parametrize("schema", [None, "", 17])
def test_unknown_schema_rejected(schema):
    """When the actual database name cannot be determined, refuse to guess the lock identity.

    Preventing multiple unconfirmed installations from continuing migration with a default lock.
    """
    with pytest.raises(RuntimeError, match="^MIGRATION_SCHEMA_UNKNOWN$"):
        migration._migration_lock_name(schema)


def test_schema_lock_mapping_is_stable_bounded_and_distinct():
    """Use a fixed vector and multibyte name to verify lock length, hash input, and database isolation."""
    assert migration._migration_lock_name("veriq_test") == (
        "veriq_migrate_" + "48a230fc2a442dd6f0bbe2ca37ae4bff3d2b7179127332fd"
    )
    assert len(migration._migration_lock_name("另一个数据库")) == 62
    assert migration._migration_lock_name("veriq_test") != migration._migration_lock_name("other")

"""Cancel a waiter while the issuer file lock is still held open by a background thread.

Check that the late file descriptor is closed and the exclusive lock can be acquired again.
"""

import asyncio
import fcntl
import os
import threading
from srv.bundles.authority import authority_guard
from srv.bundles.issuer import Issuer
from srv.config.settings import Settings


async def test_cancelled_guard_open_releases_eventual_descriptor(tmp_path, monkeypatch):
    """After the background thread opens the lock file, cancel the waiting task.

    Wait for the corresponding descriptor to close, then attempt a non-blocking exclusive lock through
    an independent descriptor.
    """
    import srv.bundles.authority as authority

    path = tmp_path / "guard/keys.json"
    Issuer.initialize(path)
    settings = Settings(
        environment="development",
        database_url="mysql://unused/unused",
        public_url="http://localhost",
        master_key="a" * 64,
        signing_key="b" * 64,
        bundle_issuer_path=str(path),
    )
    started, finish = threading.Event(), threading.Event()
    original = authority.open_lock
    closed = asyncio.Event()
    captured: list[int] = []
    original_close = os.close

    def observe_close(fd):
        """Delegate closing the file descriptor to the system.

        Notify the waiting coroutine to continue verifying lock state only when the closed descriptor
        was captured by this lock operation.
        """
        original_close(fd)
        if fd in captured:
            closed.set()

    monkeypatch.setattr(authority.os, "close", observe_close)

    def delayed(lock_path):
        """Block the return after the thread opens the real lock file.

        The main coroutine can then cancel the acquisition after the descriptor is allocated but before
        it is handed to the waiter.
        """
        fd = original(lock_path)
        captured.append(fd)
        started.set()
        assert finish.wait(5)
        return fd

    monkeypatch.setattr(authority, "open_lock", delayed)

    async def enter():
        """Try to enter the issuer's exclusive critical section.

        The test arranges to cancel the task during acquisition and immediately fails if critical-section
        code still runs.
        """
        async with authority_guard(settings, True):
            raise AssertionError("Cancelled acquisition must never enter")

    task = asyncio.create_task(enter())
    assert await asyncio.to_thread(started.wait, 5)
    task.cancel()
    finish.set()
    try:
        await task
    except asyncio.CancelledError:
        pass
    else:
        raise AssertionError("Expected cancellation")
    await asyncio.wait_for(closed.wait(), 5)
    fd = os.open(path.with_suffix(".lock"), os.O_RDWR)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    finally:
        os.close(fd)

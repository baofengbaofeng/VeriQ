"""Obtain the same locked snapshot of the issuer and approved engine inventory for offline bundle export.

Draft export locks only the issuer and skips reading the production inventory. The guard covers the entire process in
which the caller uses the snapshot. A timeout waiting for the file lock returns configuration busy, and descriptors are
closed in the reverse order of acquisition on exit.
"""

import asyncio
import fcntl
import os
import stat
from contextlib import asynccontextmanager
from collections.abc import AsyncIterator
from pathlib import Path
from srv.core.problem import Problem
from srv.config.settings import Settings
from srv.execution.services.engines import ApprovedEngines
from srv.bundles.issuer import Issuer


def open_lock(path: Path) -> int:
    """Open a regular-file lock descriptor with O_NOFOLLOW, rejecting symlinks.

    Non-regular nodes to prevent configuration hijacking; mode 0o600 plus flock implements cross-process authoritative
    configuration mutual exclusion.
    """
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise Problem(503, "BUNDLE_CONFIGURATION_UNAVAILABLE", "Unsafe configuration lock")
    return fd


def load(settings: Settings, draft: bool) -> tuple[Issuer, ApprovedEngines]:
    """Load the issuer and approved engine inventory in the lock-holding thread.

    Draft mode skips reading the production inventory file; the inventory read has a hard limit of about 2MiB+1, and
    over-limit is handled by ApprovedEngines.
    """
    issuer = Issuer(settings.bundle_issuer_path)
    raw = b""
    if not draft and settings.approved_engine_inventory_path:
        with open(settings.approved_engine_inventory_path, "rb") as stream:
            raw = stream.read(2 * 1024 * 1024 + 1)
    return issuer, ApprovedEngines(settings, raw)


@asynccontextmanager
async def authority_guard(
    settings: Settings, draft: bool
) -> AsyncIterator[tuple[Issuer, ApprovedEngines]]:
    """Serialize Bundle authoritative configuration across processes: take the issuer lock first.

    Then the inventory lock, mapping timeout to CONFIGURATION_BUSY; on cancellation still ensure successfully opened fds
    are closed by callback to avoid leaks.
    """
    if not settings.bundle_issuer_path:
        raise Problem(503, "ISSUER_UNAVAILABLE", "Operator bundle issuer is unavailable")
    # Share a stable issuer lock with rotate/revoke; when writing configuration, fix the order: issuer lock -> inventory
    # lock.
    paths = [Path(settings.bundle_issuer_path).with_suffix(".lock")]
    if not draft and settings.approved_engine_inventory_path:
        paths.append(Path(settings.bundle_issuer_path).with_suffix(".inventory.lock"))
    fds: list[int] = []
    try:
        for path in paths:
            opened = asyncio.create_task(asyncio.to_thread(open_lock, path))
            try:
                fd = await asyncio.shield(opened)
            except asyncio.CancelledError:
                # After cancellation of the wait, the worker thread may still have opened successfully; the completion
                # callback takes over the result and closes the descriptor exactly once to avoid leaking a handle on the
                # cancellation path.
                def discard(task: asyncio.Task[int]) -> None:
                    if not task.cancelled() and task.exception() is None:
                        os.close(task.result())

                opened.add_done_callback(discard)
                raise
            fds.append(fd)
            deadline = asyncio.get_running_loop().time() + 5
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if asyncio.get_running_loop().time() >= deadline:
                        raise Problem(
                            409, "BUNDLE_CONFIGURATION_BUSY", "Configuration mutation in progress"
                        ) from None
                    await asyncio.sleep(0.025)
        yield await asyncio.to_thread(load, settings, draft)
    except OSError:
        raise Problem(
            503, "BUNDLE_CONFIGURATION_UNAVAILABLE", "Bundle configuration is unavailable"
        ) from None
    finally:
        for fd in reversed(fds):
            os.close(fd)

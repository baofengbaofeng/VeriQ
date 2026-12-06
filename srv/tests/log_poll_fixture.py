"""Run an isolated log worker with synchronization points around real source reads."""

import asyncio
import os
from pathlib import Path

from srv.config.django_setup import setup_django


def observe_in_process(settings, workspace_id, run_id, directory, before_read, after_read, renew):
    """Let the parent pause or terminate this node without sharing any application state."""
    setup_django()
    from srv.persistence.django_orm import orm_alias
    from srv.quality import system_logs, system_log_worker

    os.chdir(directory)
    original = system_logs.collect_events

    async def read(*args):
        Path("claimed").touch()
        if not await asyncio.to_thread(before_read.wait, 45):
            raise TimeoutError("Parent did not release the claimed read")
        events = await original(*args)
        Path("read").touch()
        if not await asyncio.to_thread(after_read.wait, 45):
            raise TimeoutError("Parent did not release the completed read")
        return events

    system_logs.collect_events = read
    system_log_worker._RENEW_SECONDS = renew
    asyncio.run(system_log_worker.observe_run(orm_alias(settings), settings, workspace_id, run_id))

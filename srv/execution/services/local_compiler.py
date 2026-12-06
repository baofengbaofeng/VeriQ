"""Write short-lived claim priority for the committing node within the validation transaction.

Wake the local Worker to read the persistent job only after the outer commit completes.
"""

import asyncio
from datetime import timedelta
from time import monotonic
from uuid import uuid4


from srv.persistence.db import Database
from srv.config.settings import Settings

LOCAL_COMPILER_PREFERENCE = timedelta(seconds=30)


class LocalCompiler:
    """Generate an independent node ID at service startup.

    Only local slots from this startup share the identity; each slot receives commit signals through
    its own event.
    """

    def __init__(self, settings: Settings) -> None:
        """Allocate slots from the smaller of the local Worker config and deployment compilation quota.

        The local engine versions declared by the current configuration are registered too.
        """
        self.node_id = str(uuid4())
        self.workers: list[asyncio.Task[None]] = []
        self.healthy_until = 0.0
        self.wakeups = tuple(
            asyncio.Event()
            for _ in range(min(settings.server_compiler_workers, settings.compile_slots))
        )
        self.versions = set(settings.server_compiler_release_dirs)
        if settings.server_compiler_release_dir:
            self.versions.add(settings.validation_engine_version)

    def healthy(self) -> bool:
        """Check that all configured slots are running and their last heartbeat is current."""
        live = sum(not task.done() for task in self.workers)
        return live == len(self.wakeups) and monotonic() < self.healthy_until

    def notify_queued(self) -> None:
        """Wake the compilation slots already started by this node."""
        for wakeup in self.wakeups:
            wakeup.set()


def local_compiler_for(db: Database, engine_version: str) -> LocalCompiler | None:
    """Choose a server compilation node that may preferentially claim jobs for the given engine."""
    local = db.local_compiler
    return local if local is not None and engine_version in local.versions else None


def compiler_checks(db: Database) -> dict[str, bool]:
    """Provide capability checks only when this process started built-in compilation slots.

    Public responses reuse sampling results and return no global queue data.
    """
    local = db.local_compiler
    if local is None:
        return {}
    return {"compiler": local.healthy()}

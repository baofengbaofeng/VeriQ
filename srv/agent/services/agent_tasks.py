"""The background tracker persists private tasks.

It reads authorized execution states in short transactions, and waiting does not consume conversation
or model-call budget.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from typing import Any, TYPE_CHECKING

from django.db import DatabaseError

from srv.operations.audit_context import use_audit_actor
from srv.persistence.db import (
    Database,
)
from srv.config.settings import Settings
from srv.agent.services.agent_task_analysis import analyze_task
from srv.persistence.django_orm import orm_alias, run_orm_transaction

if TYPE_CHECKING:
    from srv.agent.models import AgentTaskRow


ACTIVE_TASK_STATES = ("QUEUED", "FOLLOWING", "ANALYZING")
MAX_ACTIVE_TASKS_PER_USER = 8
MAX_ACTIVE_TASKS_PER_WORKSPACE = 64
_ANALYSIS_SLOTS = 4
_log = logging.getLogger("veriq.agent_tasks")


def task_representation(
    task_id: str, run_id: str, task: AgentTaskRow, outcome: str | None
) -> dict[str, Any]:
    """Project the follow task identity and fixed failure code by state.

    The related run's outcome is attached only once analysis or completion begins.
    """
    result = {"id": task_id, "runId": run_id, "mode": task.mode, "state": task.state}
    if task.state in {"ANALYZING", "COMPLETED"} and outcome:
        result["outcome"] = outcome
    if task.error_code:
        result["errorCode"] = task.error_code
    return result


async def _take_due(db: Database, analysis_slots: int) -> tuple[int, list[tuple[str, datetime]]]:
    """Read due tasks in an independent Django transaction.

    Row locks skip batches other processes are handling, and the claim and audit commit together.
    """
    alias = orm_alias(db.settings)
    # The standalone CLI has already initialized the Django registry, then loads the domain
    # implementation mapping only current physical tables.
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.agent.services.agent_task_worker import take_due

    return await run_orm_transaction(
        alias, lambda: take_due(alias, analysis_slots), read_committed=True
    )


async def advance_tasks(db: Database, settings: Settings | None = None) -> int:
    """Perform one batch of replayable fact reads.

    Paid analysis needs deployment configuration; the model gateway is called only after the
    persisted claim commits.
    """
    with use_audit_actor("SYSTEM:AGENT_TASK_WORKER"):
        count, claimed = await _take_due(db, _ANALYSIS_SLOTS if settings is not None else 0)
        if claimed and settings is not None:
            async with asyncio.TaskGroup() as group:
                for task_id, deadline in claimed:
                    group.create_task(
                        analyze_task(db, settings, task_id, expected_deadline=deadline)
                    )
        return count


async def serve_agent_tasks(db: Database, settings: Settings) -> None:
    """Repeatedly process bounded due task batches on a fixed interval.

    Connection errors retry at the same interval, while uncommitted tasks remain in the database for
    another process to take over.
    """

    async def analyze_one(task_id: str, deadline: datetime) -> None:
        """Preserve the deadline fence when an analysis transaction fails.

        Other tasks and run tracking continue, and logs record no model context or database input.
        """
        try:
            await analyze_task(db, settings, task_id, expected_deadline=deadline)
        # A failed analysis must not cancel other independent tasks in this worker group.
        except Exception as error:  # pylint: disable=broad-exception-caught
            _log.warning("Test Agent background analysis failed (%s)", type(error).__name__)

    pending: set[asyncio.Task[None]] = set()
    with use_audit_actor("SYSTEM:AGENT_TASK_WORKER"):
        async with asyncio.TaskGroup() as group:
            while True:
                try:
                    count, claimed = await _take_due(db, _ANALYSIS_SLOTS - len(pending))
                except DatabaseError:
                    _log.warning("Test Agent background task refresh failed")
                    count, claimed = 0, []
                for task_id, deadline in claimed:
                    running = group.create_task(analyze_one(task_id, deadline))
                    pending.add(running)
                    running.add_done_callback(pending.discard)
                if count < 16:
                    await asyncio.sleep(1)

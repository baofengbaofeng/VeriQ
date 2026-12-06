"""Read run reports under the private task owner's current permissions.

Each analysis reserves a single model charge and checks late-response delivery eligibility.
"""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import TYPE_CHECKING

import httpx

from srv.ai.providers import ModelReply, ProviderGateway
from srv.ai.services.ai_endpoints import require_endpoint
from srv.core.problem import Problem
from srv.persistence.django_orm import orm_alias, run_orm_transaction

if TYPE_CHECKING:
    from srv.config.settings import Settings
    from srv.persistence.db import Database


async def analyze_task(
    db: Database,
    settings: Settings,
    task_id: str,
    expected_deadline: datetime | None = None,
) -> None:
    """Complete the currently claimed analysis.

    The read-only report phase, reservation, and settlement each use short transactions, releasing
    all database locks before waiting on the upstream.
    """
    alias = orm_alias(db.settings)
    # The standalone worker initializes Django here before loading physical table mappings, using
    # the same registration order as production ASGI.
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.agent.services import task_analysis_orm as store

    if expected_deadline is None:
        expected_deadline = await run_orm_transaction(alias, lambda: store.deadline(alias, task_id))
        if expected_deadline is None:
            return
    claim = store.Claim(task_id, expected_deadline)
    try:
        prepared = await run_orm_transaction(
            alias, lambda: store.prepare(alias, settings, claim), read_committed=True
        )
    except Problem as problem:
        code = problem.code
        await run_orm_transaction(
            alias,
            lambda: store.reject_claim(alias, claim, code),
            lock_installation=True,
            read_committed=True,
        )
        return
    if prepared is None:
        return
    reserved = await run_orm_transaction(
        alias,
        lambda: store.reserve(alias, settings, claim, prepared),
        lock_installation=True,
        read_committed=True,
    )
    if reserved is None:
        return
    try:
        await run_orm_transaction(
            alias,
            lambda: store.recheck_dispatch(alias, settings, task_id, reserved),
            lock_installation=True,
            read_committed=True,
        )
        require_endpoint(settings, reserved.config.get("baseURL"))
    except Problem as problem:
        reply: ModelReply | None = ModelReply(None, 0, 0, problem.code)
    else:
        # Load provider SDK exceptions only when a model attempt needs them.
        # pylint: disable-next=import-outside-toplevel
        from anthropic import APIError as AnthropicError

        # Load provider SDK exceptions only when a model attempt needs them.
        # pylint: disable-next=import-outside-toplevel
        from openai import APIError as OpenAIError

        try:
            reply = await asyncio.wait_for(
                ProviderGateway(reserved.config, reserved.key).generate(reserved.draft),
                timeout=35,
            )
        except (
            TimeoutError,
            OSError,
            ValueError,
            TypeError,
            AttributeError,
            OpenAIError,
            AnthropicError,
            httpx.HTTPError,
        ):
            reply = None
    await run_orm_transaction(
        alias,
        lambda: store.finish(alias, settings, task_id, reserved, reply),
        lock_installation=True,
        read_committed=True,
    )

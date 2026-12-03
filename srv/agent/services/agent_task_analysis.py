"""按私有任务持有者的当前权限读取运行报告，单笔预留模型费用并核对迟到响应的交付资格。"""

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
    """完成当前领取的分析；报告只读阶段、预留和结算各自使用短事务，上游等待之前释放全部数据库锁。"""
    alias = orm_alias(db.settings)
    # 独立工作器在此初始化 Django 后才加载物理表映射，和生产 ASGI 使用相同的登记顺序。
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
        from anthropic import APIError as AnthropicError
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

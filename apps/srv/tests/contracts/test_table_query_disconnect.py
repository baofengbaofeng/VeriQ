"""断开的临时查询创建必须回滚本次工作副本，不能占用账号容量或取消其他请求。"""

import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import Mock

from veriq_server.handlers import table_query


async def test_disconnected_creation_rolls_back_while_other_request_finishes(monkeypatch):
    """两个请求同时准备私有副本，取消一个连接只回滚其事务，另一个仍返回成功回执。"""
    entered = [asyncio.Event(), asyncio.Event()]
    finish = asyncio.Event()
    outcomes = []
    next_session = 0

    @asynccontextmanager
    async def transaction():
        nonlocal next_session
        index = next_session
        next_session += 1
        try:
            yield index
        except asyncio.CancelledError:
            outcomes.append((index, "rollback"))
            raise
        else:
            outcomes.append((index, "commit"))

    class Service:
        def __init__(self, session, _user, _scope):
            self.index = session

        async def create(self, _kind, _rows):
            entered[self.index].set()
            await finish.wait()
            return {"id": str(self.index), "revision": 1, "expiresAt": ""}

    class Handler(table_query.TableQueryAPI):
        def __init__(self):
            self.db = SimpleNamespace(sessions=SimpleNamespace(begin=transaction))
            self.action = "table-queries"
            self.application = SimpleNamespace(
                settings={"table_query_sweeper": SimpleNamespace(start=Mock())}
            )
            self.respond = Mock()

        def body(self, _schema):
            return {"kind": "DATASET_ROWS", "rows": []}

        async def identity(self, _session):
            return object(), None

    monkeypatch.setattr(table_query, "TableQueryService", Service)
    closed, live = Handler(), Handler()
    tasks = [asyncio.create_task(handler.post("workspace")) for handler in (closed, live)]
    try:
        await asyncio.wait_for(asyncio.gather(*(event.wait() for event in entered)), 1)
        closed.on_connection_close()
        await asyncio.wait_for(asyncio.shield(tasks[0]), 1)
        assert outcomes == [(0, "rollback")]
        assert not tasks[1].done()
        assert not closed.respond.called
        finish.set()
        await tasks[1]
        assert outcomes == [(0, "rollback"), (1, "commit")]
        live.respond.assert_called_once_with({"id": "1", "revision": 1, "expiresAt": ""}, 201)
    finally:
        finish.set()
        await asyncio.gather(*tasks, return_exceptions=True)

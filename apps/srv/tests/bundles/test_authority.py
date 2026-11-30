"""在签发器文件锁尚由后台线程打开时取消等待者，检查迟到的文件描述符得到关闭且排他锁可以再次取得。"""

import asyncio
import fcntl
import os
import threading
from veriq_server.bundles.authority import authority_guard
from veriq_server.bundles.issuer import Issuer
from veriq_server.settings import Settings


async def test_cancelled_guard_open_releases_eventual_descriptor(tmp_path, monkeypatch):
    """后台线程打开锁文件后取消等待任务，再等待相应描述符关闭，最后通过独立描述符尝试非阻塞排他加锁。"""
    import veriq_server.bundles.authority as authority

    path = tmp_path / "guard/keys.json"
    Issuer.initialize(path)
    settings = Settings(
        environment="development",
        database_url="mysql+asyncmy://unused/unused",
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
        """委托系统关闭文件描述符，仅当关闭的是本次锁操作捕获的描述符时通知等待协程继续验证锁状态。"""
        original_close(fd)
        if fd in captured:
            closed.set()

    monkeypatch.setattr(authority.os, "close", observe_close)

    def delayed(lock_path):
        """在线程打开真实锁文件之后阻塞返回，使主协程可以在描述符已分配但尚未移交给等待者时取消获取操作。"""
        fd = original(lock_path)
        captured.append(fd)
        started.set()
        assert finish.wait(5)
        return fd

    monkeypatch.setattr(authority, "open_lock", delayed)

    async def enter():
        """尝试进入签发器的排他临界区，测试安排在获取过程中取消任务，若仍能执行区内代码则立即报错。"""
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

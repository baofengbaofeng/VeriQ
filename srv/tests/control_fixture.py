"""真实控制面测试复用生产 Django ASGI 监听与关闭路径，共同管理套接字及应用拥有的后台任务。"""

import asyncio
from collections.abc import AsyncIterator, Sequence
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from socket import SOMAXCONN, SOL_SOCKET, SO_REUSEADDR, socket
import sys
from threading import Event

from srv.config.asgi import ControlASGI, control_server, make_asgi_app
from srv.persistence.db import Database
from srv.config.settings import Settings
from srv.persistence.django_orm import (
    lock_native_installation,
    orm_alias,
    run_orm_transaction,
)


def bind_loopback_sockets(port: int = 0, address: str = "127.0.0.1") -> list[socket]:
    """预先占用测试服务的回环端口并交给监听器，端口为零时让系统分配，绑定或监听失败时关闭套接字。"""
    listener = socket()
    try:
        if sys.platform != "win32":
            listener.setsockopt(SOL_SOCKET, SO_REUSEADDR, 1)
        listener.bind((address, port))
        listener.listen(SOMAXCONN)
        listener.setblocking(False)
    except OSError:
        listener.close()
        raise
    return [listener]


@asynccontextmanager
async def hold_installation_lock(database: Database) -> AsyncIterator[None]:
    """在独立物理连接持有安装行锁，让调用方观察并发请求在事务提交之前的行为。"""
    alias = orm_alias(database.settings)
    loop = asyncio.get_running_loop()
    acquired = loop.create_future()
    release = Event()

    def hold():
        lock_native_installation(alias)
        loop.call_soon_threadsafe(acquired.set_result, None)
        if not release.wait(10):
            raise TimeoutError("Test did not release the installation lock")

    worker = asyncio.create_task(run_orm_transaction(alias, hold))
    try:
        async with asyncio.timeout(8):
            completed, _ = await asyncio.wait(
                (acquired, worker), return_when=asyncio.FIRST_COMPLETED
            )
            if worker in completed:
                await worker
        yield
    finally:
        release.set()
        await worker


@asynccontextmanager
async def listen_control(
    settings: Settings,
    database: Database,
    sockets: Sequence[socket],
    *,
    tls_files: tuple[Path, Path] | None = None,
) -> AsyncIterator[ControlASGI]:
    """复用测试预绑的回环端口，监听就绪后交出应用，退出时先停止接收 HTTP 请求再回收应用后台任务。"""
    async with AsyncExitStack() as cleanup:
        for bound_socket in sockets:
            cleanup.callback(bound_socket.close)
        application = make_asgi_app(settings, database)
        cleanup.push_async_callback(application.close)
        server = control_server(application, settings.host, settings.port)
        if tls_files is not None:
            server.config.ssl_certfile, server.config.ssl_keyfile = tls_files
        task = asyncio.create_task(server.serve(sockets=list(sockets)))
        try:
            async with asyncio.timeout(10):
                while not server.started:
                    if task.done():
                        await task
                        raise RuntimeError("Test control service did not start")
                    await asyncio.sleep(0.01)
            yield application
        finally:
            server.should_exit = True
            await task

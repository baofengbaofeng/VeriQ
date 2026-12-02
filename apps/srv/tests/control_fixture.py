"""真实控制面测试复用生产 Django ASGI 监听与关闭路径，共同管理套接字及应用拥有的后台任务。"""

import asyncio
from collections.abc import AsyncIterator, Sequence
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from socket import socket

from veriq_server.control_asgi import ControlASGI, control_server, make_asgi_app
from veriq_server.db import Database
from veriq_server.settings import Settings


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

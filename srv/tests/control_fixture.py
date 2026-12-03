"""Reuse the production Django ASGI listen and shutdown path for real control-plane tests.

These tests jointly manage sockets and background tasks owned by the application.
"""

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
    """Pre-bind the loopback port for the test service and hand it to the listener.

    When the port is zero, let the system assign one; close the socket if bind or listen fails.
    """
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
    """Hold the installation row lock on a separate physical connection.

    Callers can then observe how concurrent requests behave before the transaction commits.
    """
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
    """Reuse the loopback port pre-bound by the test and yield the application once listening is ready.

    On exit, stop accepting HTTP requests before reclaiming the application's background tasks.
    """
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

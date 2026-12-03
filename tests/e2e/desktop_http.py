"""Request buffering and listener lifecycle for the shared desktop loopback fixture.

The test process keeps control over online, offline, and exit signals.
"""

import asyncio
import json
from collections.abc import Awaitable, Callable
from contextlib import nullcontext
from dataclasses import dataclass
from socket import create_server
from typing import Any

from uvicorn import Config, Server


@dataclass(frozen=True)
class Request:
    """Pass the loopback client's method, path, query, and full body to the fixture.

    Request headers are looked up per HTTP's case rules.
    """

    method: str
    path: str
    query: bytes
    headers: dict[bytes, bytes]
    body: bytes

    def header(self, name: str) -> str:
        """Headers keep their original bytes and the fixture reads them by case-insensitive name.

        A missing header yields an empty value for identity checks.
        """
        return self.headers.get(name.lower().encode("ascii"), b"").decode("latin-1")


@dataclass(frozen=True)
class Response:
    """The fixture returns JSON from structured data and business pages from text.

    It can also attach an authorization callback address and a specified status code.
    """

    body: dict[str, Any] | str = ""
    status: int = 200
    location: str | None = None


class LoopbackServer(Server):
    """Allocate a local port at creation, then start and confirm listening in a coroutine.

    On exit, reclaim the task and socket owned by this instance.
    """

    def __init__(self, respond: Callable[[Request], Awaitable[Response]], port: int):
        self.listener = create_server(("127.0.0.1", port))
        self.origin = f"http://127.0.0.1:{self.listener.getsockname()[1]}"
        self.task: asyncio.Task[None] | None = None

        async def app(scope: Any, receive: Any, send: Any) -> None:
            body = bytearray()
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                body.extend(message.get("body", b""))
                if not message.get("more_body", False):
                    break
            response = await respond(
                Request(
                    scope["method"],
                    scope["path"],
                    scope["query_string"],
                    dict(scope["headers"]),
                    bytes(body),
                )
            )
            if isinstance(response.body, dict):
                content, content_type = (
                    json.dumps(response.body),
                    b"application/json; charset=UTF-8",
                )
            else:
                content = response.body
                content_type = b"text/html" if content else b"text/html; charset=UTF-8"
            raw = content.encode("utf-8")
            headers = [(b"content-type", content_type), (b"content-length", str(len(raw)).encode())]
            if response.location is not None:
                headers.append((b"location", response.location.encode("ascii")))
            await send(
                {"type": "http.response.start", "status": response.status, "headers": headers}
            )
            await send({"type": "http.response.body", "body": raw})

        super().__init__(
            Config(
                app,
                lifespan="off",
                ws="none",
                access_log=False,
                log_config=None,
                proxy_headers=False,
                timeout_graceful_shutdown=10,
            )
        )

    def capture_signals(self):
        """Preserve the system signal handlers registered by the desktop acceptance process.

        Control-platform switching and whole-fixture exit follow the original entry points.
        """
        return nullcontext()

    async def start(self) -> None:
        """Return control only after listening is ready.

        On startup failure, stop the same listen task and close the already-allocated loopback socket.
        """
        self.task = asyncio.create_task(self.serve(sockets=[self.listener]))
        try:
            async with asyncio.timeout(10):
                while not self.started:
                    if self.task.done():
                        await self.task
                        raise RuntimeError("Desktop fixture did not start")
                    await asyncio.sleep(0.01)
        except BaseException:
            await self.close()
            raise

    async def close(self) -> None:
        """First tell the listen task to stop accepting connections, then wait for request and transport reclamation.

        Even if stopping fails, close the socket allocated by this instance.
        """
        self.should_exit = True
        try:
            if self.task is not None:
                await self.task
        finally:
            self.listener.close()

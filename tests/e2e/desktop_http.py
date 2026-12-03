"""共享桌面回环夹具的请求缓冲及监听生命周期，保留测试进程对在线、离线和退出信号的控制。"""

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
    """将回环客户端提交的方法、路径、查询和完整请求体传给夹具，按 HTTP 的大小写规则查找请求头。"""

    method: str
    path: str
    query: bytes
    headers: dict[bytes, bytes]
    body: bytes

    def header(self, name: str) -> str:
        """请求头保留原始字节，夹具按不区分大小写的名称读取，并在缺失时得到空值供身份判断使用。"""
        return self.headers.get(name.lower().encode("ascii"), b"").decode("latin-1")


@dataclass(frozen=True)
class Response:
    """夹具通过结构化数据返回 JSON，通过文本返回业务页面，并能附带授权回调地址与指定状态码。"""

    body: dict[str, Any] | str = ""
    status: int = 200
    location: str | None = None


class LoopbackServer(Server):
    """在创建时分配本地端口，在协程中启动并确认监听，退出时回收本实例持有的任务与套接字。"""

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
        """保留桌面验收进程注册的系统信号处理器，使控制平台切换及整个夹具退出沿原有入口执行。"""
        return nullcontext()

    async def start(self) -> None:
        """在监听就绪后才交还控制权，启动异常时停止同一监听任务并关闭已经分配的回环套接字。"""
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
        """先通知监听任务停止接收连接，再等待请求和传输回收，即使停止失败也关闭本实例分配的套接字。"""
        self.should_exit = True
        try:
            if self.task is not None:
                await self.task
        finally:
            self.listener.close()

"""为回环上游替身提供真实 HTTP 请求及响应，并复用 Uvicorn 的监听和关闭流程。"""

import asyncio
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager

import httpx
from uvicorn import Config
from uvicorn.protocols.http.h11_impl import H11Protocol

from control_fixture import bind_loopback_sockets
from srv.config.asgi import ControlServer


class _UpstreamProtocol(H11Protocol):
    """模拟响应前断开，测试执行器无法把只有业务写入计数的请求当成已收到响应。"""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        app = self.app

        async def run(scope, receive, send):
            await app({**scope, "close_connection": self.transport.close}, receive, send)

        self.app = run


def json_response(data, status=200):
    """使用标准 JSON 转义保留原始供应商输出，包括供客户端拒绝的独立代理码点。"""
    return httpx.Response(
        status, content=json.dumps(data), headers={"content-type": "application/json"}
    )


@asynccontextmanager
async def listen_upstream(
    handler: Callable[[httpx.Request], Awaitable[httpx.Response | None]], *, port: int = 0
) -> AsyncIterator[str]:
    """等待回环服务就绪后提供其地址，处理器返回空值时在发出响应头之前断开连接。"""

    async def app(scope, receive, send):
        body = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            body.extend(message.get("body", b""))
            if not message.get("more_body"):
                break
        host, port = scope["server"]
        raw_path, query = scope["raw_path"], scope["query_string"]
        url = httpx.URL(
            scheme=scope["scheme"],
            host=host,
            port=port,
            raw_path=raw_path + (b"?" + query if query else b""),
        )
        request = httpx.Request(scope["method"], url, headers=scope["headers"], content=bytes(body))
        response = await handler(request)
        if response is None:
            scope["close_connection"]()
            # 连接关闭会使 Uvicorn 唤醒下一次接收，待服务确认断开后再结束应用调用。
            await receive()
            return
        await send(
            {
                "type": "http.response.start",
                "status": response.status_code,
                "headers": [(name.lower(), value) for name, value in response.headers.raw],
            }
        )
        await send({"type": "http.response.body", "body": response.content})

    sockets = bind_loopback_sockets(port)
    host, bound_port = sockets[0].getsockname()
    server = ControlServer(
        Config(
            app,
            host=host,
            port=bound_port,
            http=_UpstreamProtocol,
            lifespan="off",
            access_log=False,
            log_config=None,
            proxy_headers=False,
            timeout_graceful_shutdown=1,
        )
    )
    task = asyncio.create_task(server.serve(sockets=list(sockets)))
    try:
        async with asyncio.timeout(10):
            while not server.started:
                if task.done():
                    await task
                    raise RuntimeError("Test upstream did not start")
                await asyncio.sleep(0.01)
        yield f"http://{host}:{bound_port}"
    finally:
        server.should_exit = True
        try:
            await task
        finally:
            for bound in sockets:
                bound.close()

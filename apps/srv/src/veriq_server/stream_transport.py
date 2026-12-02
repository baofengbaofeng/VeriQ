"""流写入调用只暴露独立于 HTTP 框架的断开信号。"""

from collections.abc import AsyncGenerator, Awaitable, Callable

from django.http import StreamingHttpResponse


class StreamDisconnected(ConnectionError):
    """传输连接已断开，调用方可以停止写出并正常收尾。"""


class NativeStreamResponse(StreamingHttpResponse):
    """即使在首帧写出前断线，也显式释放订阅并记录终止结果。"""

    def __init__(self, frames: AsyncGenerator[bytes, None], release: Callable[[], None]) -> None:
        super().__init__(
            frames,
            content_type="text/event-stream; charset=UTF-8",
            headers={"X-Accel-Buffering": "no"},
        )
        self.frames = frames
        self.release = release
        self.outcome: int | None = None
        self.audit: Callable[[int], Awaitable[None]] | None = None

    async def finish(self, *, aborted: bool) -> None:
        try:
            await self.frames.aclose()
        finally:
            self.release()
            if self.audit is not None:
                await self.audit(self.outcome or (499 if aborted else self.status_code))


async def flush_stream(flush: Callable[[], Awaitable[None]]) -> None:
    """仅在写入传输边界转换底层 I/O 错误，业务计算与数据库异常继续传播。"""
    try:
        await flush()
    except StreamDisconnected:
        raise
    except OSError as error:
        raise StreamDisconnected("Event stream is disconnected") from error

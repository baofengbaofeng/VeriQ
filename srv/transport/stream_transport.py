"""Stream write calls expose only a disconnect signal independent of the HTTP framework."""

from collections.abc import AsyncGenerator, Awaitable, Callable

from django.http import StreamingHttpResponse


class StreamDisconnected(ConnectionError):
    """The transport connection is disconnected; the caller may stop writing and finish normally."""


class NativeStreamResponse(StreamingHttpResponse):
    """Explicitly release the subscription and record the termination result even when disconnected before the first.

    Frame write.
    """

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
        """Close the frame generator and settle the stream receipt with its final outcome."""
        try:
            await self.frames.aclose()
        finally:
            self.release()
            if self.audit is not None:
                await self.audit(self.outcome or (499 if aborted else self.status_code))


async def flush_stream(flush: Callable[[], Awaitable[None]]) -> None:
    """Convert underlying I/O errors only at the write transport boundary; business computation.

    Database exceptions continue to propagate.
    """
    try:
        await flush()
    except StreamDisconnected:
        raise
    except OSError as error:
        raise StreamDisconnected("Event stream is disconnected") from error

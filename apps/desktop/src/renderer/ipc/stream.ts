import type { DesktopBridge } from "../../shared/bridge";
import type { StreamOperation } from "../../shared/operations.generated";
import { desktopErrorCode } from "../../shared/desktop-errors";

/**
 * Projects the host report handle into a standard response pulled at the consumer's pace. Cancellation closes only the
 * current handle, and the report run itself remains managed by the server.
 */
export async function openDesktopStream(
    bridge: Pick<DesktopBridge, "streamOpen" | "streamClose" | "streamPull">,
    operation: StreamOperation,
    signal: AbortSignal,
): Promise<Response> {
    signal.throwIfAborted();
    const pending = crypto.randomUUID();
    const cancelPending = () => void bridge.streamClose(pending).catch(() => {});
    signal.addEventListener("abort", cancelPending, { once: true });
    let id: string;
    try {
        id = await bridge.streamOpen(operation, pending);
    } catch (error) {
        signal.throwIfAborted();
        if (desktopErrorCode(error) === "STREAM_TRANSPORT_UNAVAILABLE") throw new Error("STREAM_TRANSPORT_UNAVAILABLE");
        throw error;
    } finally {
        signal.removeEventListener("abort", cancelPending);
    }
    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        signal.removeEventListener("abort", close);
        void bridge.streamClose(id).catch(() => {});
    };
    if (signal.aborted) {
        if (id !== pending) close();
        signal.throwIfAborted();
    }
    signal.addEventListener("abort", close, { once: true });
    const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                signal.throwIfAborted();
                const part = await bridge.streamPull(id);
                signal.throwIfAborted();
                if (part.done) {
                    closed = true;
                    signal.removeEventListener("abort", close);
                    controller.close();
                } else if (part.bytes) controller.enqueue(part.bytes);
            } catch (error) {
                close();
                controller.error(
                    desktopErrorCode(error) === "STREAM_TRANSPORT_UNAVAILABLE"
                        ? new Error("STREAM_TRANSPORT_UNAVAILABLE")
                        : error,
                );
            }
        },
        cancel: close,
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

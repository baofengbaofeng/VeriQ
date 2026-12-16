import { on } from "node:events";
import type { MessagePortMain } from "electron";
import { tableCapacityBytes, tableFrameBytes } from "../../shared/table-transfer";

type ReadRows = (length: unknown) => Promise<Uint8Array>;

/**
 * The port is bound to a single authorized request. Staging space is allocated only after the original workspace is
 * authenticated, and capacity is reclaimed when the workspace becomes invalid, the port closes, or the sender stalls.
 */
export class LocalTableUploads {
    private scope = new AbortController();
    private reserved = 0;

    /**
     * Every window or current authorization change revokes the original read permission; even when switching back to
     * the same workspace, a new request holds a different cancellation signal.
     */
    clear(): void {
        this.scope.abort();
        this.scope = new AbortController();
    }

    /**
     * The receiver first identifies the sender and business scope with the IPC event, then reads the payload through
     * the callback. Replies contain only business results or stable error codes.
     */
    async accept(port: MessagePortMain, handle: (read: ReadRows) => Promise<unknown>): Promise<void> {
        const signal = this.scope.signal;
        try {
            const result = await handle((length) => this.read(port, length, signal));
            port.postMessage({ result });
        } catch (error) {
            const code =
                error instanceof Error && /^[A-Z][A-Z0-9_]{2,79}$/.test(error.message)
                    ? error.message
                    : "TABLE_QUERY_WORKER_FAILED";
            port.postMessage({ error: code });
        } finally {
            port.close();
        }
    }

    private async read(port: MessagePortMain, length: unknown, signal: AbortSignal): Promise<Uint8Array> {
        if (signal.aborted) throw new Error("WORKSPACE_SCOPE_MISMATCH");
        if (typeof length !== "number" || !Number.isSafeInteger(length) || length <= tableFrameBytes)
            throw new Error("INVALID_TABLE_ROWS");
        if (length > tableCapacityBytes || this.reserved + length > 2 * tableCapacityBytes)
            throw new Error("TABLE_QUERY_CAPACITY");

        const rows = new Uint8Array(length);
        this.reserved += length;
        const stalled = new AbortController();
        const idle = setTimeout(() => stalled.abort(), 30_000);
        const frames = on(port, "message", { close: ["close"], signal: AbortSignal.any([signal, stalled.signal]) });
        try {
            port.start();
            let offset = 0;
            while (offset < length) {
                port.postMessage("next");
                const frame = await frames.next();
                const data: unknown = frame.value?.[0]?.data;
                if (
                    frame.done ||
                    !(data instanceof Uint8Array) ||
                    data.byteLength !== Math.min(tableFrameBytes, length - offset)
                )
                    throw new Error("INVALID_TABLE_ROWS");
                rows.set(data, offset);
                offset += data.byteLength;
                idle.refresh();
            }
            return rows;
        } catch (error) {
            if (signal.aborted) throw new Error("WORKSPACE_SCOPE_MISMATCH");
            if (stalled.signal.aborted) throw new Error("INVALID_TABLE_ROWS");
            throw error;
        } finally {
            clearTimeout(idle);
            await frames.return?.();
            this.reserved -= length;
        }
    }
}

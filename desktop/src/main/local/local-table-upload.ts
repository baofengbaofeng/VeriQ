import { on } from "node:events";
import type { MessagePortMain } from "electron";
import { tableCapacityBytes, tableFrameBytes } from "../../shared/table-transfer";

type ReadRows = (length: unknown) => Promise<Uint8Array>;

/**
 * 端口与单次授权请求绑定。仅在原工作区鉴权完成后分配暂存区，工作区失效、端口关闭或发送方停滞均收回容量。
 */
export class LocalTableUploads {
    private scope = new AbortController();
    private reserved = 0;

    /**
     * 每次窗口或当前授权发生变化时撤销原有读取许可；即便切回同一空间，新请求也持有不同的取消信号。
     */
    clear(): void {
        this.scope.abort();
        this.scope = new AbortController();
    }

    /**
     * 接收方先用 IPC 事件鉴别发送者和业务范围，再通过回调读取正文。应答只含业务结果或稳定错误码。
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

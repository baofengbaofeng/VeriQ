import { Worker } from "node:worker_threads";

/**
 * The request sequence number is used only to pair worker replies within the same host process, and the holder is
 * constructed by the host from the window and current authorization and passed with the operation.
 */
export type LocalTableRequest = { id: number; owner: string; input: unknown };
/**
 * A reply contains only the current operation's result or a stable error code, and the host verifies the request
 * sequence number and owning thread before publishing, preventing an old result from crossing scopes.
 */
export type LocalTableReply = { id: number; data: unknown } | { id: number; error: string };
type Pending = { resolve(value: unknown): void; reject(error: Error): void };

/**
 * Only the complete buffer exclusively owned by the request is transferred, so the host need not reassemble row objects
 * and a compatible input with an offset does not invalidate other views.
 */
function rowTransfer(input: unknown): ArrayBuffer[] {
    const rows = input && typeof input === "object" && "rows" in input ? input.rows : undefined;
    return rows instanceof Uint8Array &&
        rows.buffer instanceof ArrayBuffer &&
        rows.byteOffset === 0 &&
        rows.byteLength === rows.buffer.byteLength
        ? [rows.buffer]
        : [];
}

/**
 * The main process passes only the verified scope identity, the worker exclusively owns temporary tables and query
 * operations, and unfinished results from an old scope must not return to the window.
 */
export class LocalTableClient {
    private worker: Worker | undefined;
    private stopping?: Promise<number>;
    private scope = 0;
    private sequence = 0;
    private readonly pending = new Map<number, Pending>();

    constructor(private readonly entry: string | URL) {}

    private start() {
        const worker = new Worker(this.entry);
        this.worker = worker;
        worker.on("message", (reply: LocalTableReply) => {
            if (worker !== this.worker) return;
            const request = this.pending.get(reply.id);
            if (!request) return;
            this.pending.delete(reply.id);
            if ("error" in reply) request.reject(new Error(reply.error));
            else request.resolve(reply.data);
        });
        worker.once("error", () => this.stop(worker, "TABLE_QUERY_WORKER_FAILED"));
        worker.once("exit", () => this.retire(worker, "TABLE_QUERY_WORKER_FAILED"));
        return worker;
    }

    /**
     * A new scope starts only after the old worker exits, and requests already queued but not yet sent before the
     * switch likewise lose the right to publish results.
     */
    async dispatch(owner: string, input: unknown): Promise<unknown> {
        const scope = this.scope;
        if (this.stopping) await this.stopping;
        if (scope !== this.scope) throw new Error("WORKSPACE_SCOPE_MISMATCH");
        const worker = this.worker ?? this.start();
        const id = ++this.sequence;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            try {
                worker.postMessage({ id, owner, input } satisfies LocalTableRequest, rowTransfer(input));
            } catch (error) {
                this.pending.delete(id);
                reject(error);
            }
        });
    }

    /**
     * When the workspace, sign-in state, or window becomes invalid, terminate the old table's worker; returning to the
     * original scope must recreate the context and revision number.
     */
    clear(): void {
        this.scope++;
        if (this.worker) this.stop(this.worker, "WORKSPACE_SCOPE_MISMATCH");
    }

    private stop(worker: Worker, error: string): void {
        if (worker !== this.worker) return;
        this.retire(worker, error);
        this.stopping = worker.terminate();
        void this.stopping.catch(() => {});
    }

    private retire(worker: Worker, error: string): void {
        if (worker !== this.worker) return;
        this.worker = undefined;
        for (const request of this.pending.values()) request.reject(new Error(error));
        this.pending.clear();
    }
}

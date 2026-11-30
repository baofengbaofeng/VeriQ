import { Worker } from "node:worker_threads";

/**
 * 请求序号只用于同一宿主进程中配对工作线程回包，持有者由宿主从窗口及当前授权构造并随操作传递。
 */
export type LocalTableRequest = { id: number; owner: string; input: unknown };
/**
 * 回包只包含当前操作的结果或稳定错误码，宿主在发布前核对请求序号与所属线程，避免旧结果跨范围返回。
 */
export type LocalTableReply = { id: number; data: unknown } | { id: number; error: string };
type Pending = { resolve(value: unknown): void; reject(error: Error): void };

/**
 * 仅转移请求独占的完整缓冲区，宿主无需重组行对象，带偏移的兼容输入不会使其它视图失效。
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
 * 主进程只传递已校验的作用域身份，工作线程独占临时表和查询运算，旧作用域的未完成结果不得返回窗口。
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
     * 新作用域等待旧工作线程退出后才启动，切换前已排队但尚未发送的请求同样失去对结果的发布权。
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
     * 工作区、登录状态及窗口失效时终止旧表的工作线程，回到原范围也必须重新创建上下文和修订号。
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

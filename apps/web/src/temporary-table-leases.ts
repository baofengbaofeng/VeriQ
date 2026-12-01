/**
 * 同一窗口最多常驻八个签发上下文，瞬时读取最多并行四次。跨窗口达到账号配额时，只归还当前作用域已有的空闲实体。
 */
import type {
    TemporaryContext,
    DatasetDraftSource,
    TemporaryTableKind,
    TemporaryTableRows,
    TemporaryTableTransport,
} from "./temporary-table";

type LogicalTable = {
    kind: TemporaryTableKind;
    rows: TemporaryTableRows;
    draft?: DatasetDraftSource;
    revision: number;
    epoch: AbortController;
    active: number;
    physical?: string;
    retiring?: Promise<void>;
    scope: object;
    workspaceId?: string;
    host: TemporaryTableTransport;
};
const retained = new Set<LogicalTable>();
let occupied = 0;
let reading = 0;
const waiting = new Set<() => void>();

function acquire(signal: AbortSignal) {
    signal.throwIfAborted();
    if (reading < 4) {
        reading++;
        return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
        const wake = () => {
            waiting.delete(wake);
            signal.removeEventListener("abort", cancel);
            resolve();
        };
        const cancel = () => {
            waiting.delete(wake);
            reject(signal.reason);
        };
        waiting.add(wake);
        signal.addEventListener("abort", cancel, { once: true });
    });
}
function release() {
    const next = waiting.values().next().value;
    if (next) next();
    else reading--;
}
function errorCode(error: unknown) {
    if (error && typeof error === "object" && "code" in error) return error.code;
    return error instanceof Error ? error.message.split(": ").at(-1) : undefined;
}
function retire(table: LogicalTable): Promise<void> {
    if (!table.physical) return Promise.resolve();
    if (!table.retiring) {
        const id = table.physical;
        table.retiring = Promise.resolve()
            .then(() => table.host.close(id))
            .catch((error) => {
                if (!["TABLE_QUERY_NOT_FOUND", "TABLE_QUERY_EXPIRED"].includes(String(errorCode(error)))) throw error;
            })
            .then(() => {
                table.physical = undefined;
                if (retained.delete(table)) occupied--;
            })
            .finally(() => {
                table.retiring = undefined;
            });
    }
    return table.retiring;
}

/**
 * 一个逻辑句柄对应一份可重建的输入快照。只有当前宿主签发的空闲实体可参与降级，样本等外部句柄仍由原宿主关闭。
 */
export function boundedTables(
    host: TemporaryTableTransport,
    scope: object = host,
    workspaceId?: string,
): TemporaryTableTransport {
    const tables = new Map<string, LogicalTable>();
    async function issue(
        kind: TemporaryTableKind,
        rows: TemporaryTableRows,
        signal: AbortSignal,
        draft?: DatasetDraftSource,
    ) {
        // 严格模式会同步撤销首次挂载，尚未发出的创建无需占用服务端容量。
        await Promise.resolve();
        signal.throwIfAborted();
        const create = async () => {
            // 已提交的创建必须读到身份后才能精确归还，不能取消网络读取而遗失成功回执。
            const receipt = await host.create(kind, rows, new AbortController().signal, draft);
            if (signal.aborted) {
                await host.close(receipt.id);
                signal.throwIfAborted();
            }
            return receipt;
        };
        try {
            return await create();
        } catch (error) {
            if (errorCode(error) !== "TABLE_QUERY_LIMIT") throw error;
            signal.throwIfAborted();
            const idle = Array.from(retained).find(
                (table) =>
                    table.scope === scope && table.workspaceId === workspaceId && !table.active && !table.retiring,
            );
            if (!idle) throw error;
            await retire(idle);
            signal.throwIfAborted();
            return create();
        }
    }
    return {
        ...host,
        async create(kind, rows, signal, draft) {
            signal.throwIfAborted();
            const table: LogicalTable = {
                kind,
                rows,
                draft,
                scope,
                workspaceId,
                host,
                revision: 1,
                active: 0,
                epoch: new AbortController(),
            };
            let receipt: TemporaryContext;
            if (occupied < 8) {
                occupied++;
                try {
                    receipt = await issue(kind, rows, signal, draft);
                } catch (error) {
                    occupied--;
                    throw error;
                }
                table.physical = receipt.id;
                table.revision = receipt.revision;
                retained.add(table);
            } else receipt = { id: crypto.randomUUID(), revision: 1, expiresAt: "" };
            tables.set(receipt.id, table);
            return receipt;
        },
        async replace(id, revision, rows, signal) {
            const table = tables.get(id);
            if (!table) return host.replace(id, revision, rows, signal);
            if (table.retiring) await table.retiring;
            signal.throwIfAborted();
            if (tables.get(id) !== table || revision !== table.revision) throw Error("STALE_TABLE_QUERY");
            table.active++;
            try {
                const receipt = table.physical
                    ? await host.replace(table.physical, revision, rows, signal)
                    : { id, revision: revision + 1, expiresAt: "" };
                table.epoch.abort(Error("STALE_TABLE_QUERY"));
                table.epoch = new AbortController();
                table.rows = rows;
                table.draft = undefined;
                table.revision = receipt.revision;
                if (table.physical) table.physical = receipt.id;
                return { ...receipt, id };
            } finally {
                table.active--;
            }
        },
        async query<Row>(...args: Parameters<TemporaryTableTransport["query"]>) {
            const [id, revision, page, size, q, signal, selector] = args;
            const table = tables.get(id);
            if (!table) return host.query<Row>(...args);
            if (table.retiring) await table.retiring;
            if (table.revision !== revision || !tables.has(id)) throw Error("STALE_TABLE_QUERY");
            if (table.physical) {
                table.active++;
                try {
                    return await host.query<Row>(table.physical, revision, page, size, q, signal, selector);
                } finally {
                    table.active--;
                }
            }
            const gate = AbortSignal.any([signal, table.epoch.signal]);
            await acquire(gate);
            try {
                gate.throwIfAborted();
                const lease = await issue(table.kind, table.rows, gate, table.draft);
                try {
                    gate.throwIfAborted();
                    const result = await host.query<Row>(lease.id, lease.revision, page, size, q, signal, selector);
                    return { ...result, revision };
                } finally {
                    await host.close(lease.id);
                }
            } finally {
                release();
            }
        },
        async close(id) {
            const table = tables.get(id);
            if (!table) return host.close(id);
            tables.delete(id);
            table.epoch.abort(Error("TABLE_QUERY_NOT_FOUND"));
            table.rows = [];
            try {
                await retire(table);
            } finally {
                if (retained.delete(table)) occupied--;
            }
        },
    };
}

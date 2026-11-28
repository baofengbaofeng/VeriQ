/**
 * 每个窗口最多常驻八个实际工作副本。超出的表仅在读取一页时租用短期上下文，读取结束后归还。
 * 所有查询仍由指定工作区的服务端或 Electron 主进程执行，页面和搜索条件由每个表独立保留。
 */
import type { TemporaryContext, TemporaryRow, TemporaryTableKind, TemporaryTableTransport } from "./temporary-table";

let resident = 0;
let reading = 0;
const waiting: (() => void)[] = [];

async function readLease<T>(action: () => Promise<T>) {
    if (reading >= 4) await new Promise<void>((resolve) => waiting.push(resolve));
    else reading++;
    try {
        return await action();
    } finally {
        const next = waiting.shift();
        if (next) next();
        else reading--;
    }
}

export function boundedTables(host: TemporaryTableTransport): TemporaryTableTransport {
    type Overflow = { kind: TemporaryTableKind; rows: TemporaryRow<unknown>[]; revision: number };
    const overflow = new Map<string, Overflow>();
    const owned = new Set<string>();
    return {
        ...host,
        async create(kind, rows, signal) {
            signal.throwIfAborted();
            if (resident >= 8) {
                const id = crypto.randomUUID();
                overflow.set(id, { kind, rows, revision: 1 });
                // 逻辑修订标记本窗口保留的输入快照，每次实际读取的过期时间与数据库修订均由宿主另行签发。
                return { id, revision: 1, expiresAt: "" };
            }
            resident++;
            try {
                const result = await host.create(kind, rows, signal);
                owned.add(result.id);
                return result;
            } catch (failure) {
                resident--;
                throw failure;
            }
        },
        async replace(id, revision, rows, signal) {
            const old = overflow.get(id);
            if (!old) return host.replace(id, revision, rows, signal);
            signal.throwIfAborted();
            if (old.revision !== revision) throw Error("STALE_TABLE_QUERY");
            overflow.set(id, { kind: old.kind, rows, revision: revision + 1 });
            return { id, revision: revision + 1, expiresAt: "" };
        },
        async query<Row>(...args: Parameters<TemporaryTableTransport["query"]>) {
            const [id, revision, page, size, q, signal, selector] = args;
            const entry = overflow.get(id);
            if (!entry) return host.query<Row>(...args);
            return readLease(async () => {
                signal.throwIfAborted();
                if (overflow.get(id) !== entry || revision !== entry.revision) throw Error("STALE_TABLE_QUERY");
                const lease: TemporaryContext = await host.create(entry.kind, entry.rows, signal);
                try {
                    signal.throwIfAborted();
                    const data = await host.query<Row>(lease.id, lease.revision, page, size, q, signal, selector);
                    return { ...data, revision };
                } finally {
                    await host.close(lease.id);
                }
            });
        },
        async close(id) {
            if (overflow.delete(id)) return;
            try {
                await host.close(id);
            } finally {
                if (owned.delete(id)) resident--;
            }
        },
    };
}

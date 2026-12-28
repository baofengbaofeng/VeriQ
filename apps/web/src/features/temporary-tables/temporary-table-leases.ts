/**
 * A single window keeps at most eight issued contexts resident, with at most four transient reads in parallel.
 * When the account quota is reached across windows, only already-idle entities in the current scope are returned.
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
// The service admits four writers. Reserve read and write slots separately because a transient
// read itself needs a creation receipt, and all four readers may be waiting for one at once.
function slots() {
    let running = 0;
    const waiting = new Set<() => void>();
    return async function run<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
        signal.throwIfAborted();
        if (running < 4) running++;
        else
            await new Promise<void>((resolve, reject) => {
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
        try {
            signal.throwIfAborted();
            return await task();
        } finally {
            const next = waiting.values().next().value;
            if (next) next();
            else running--;
        }
    };
}
const read = slots();
const write = slots();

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
 * One logical handle corresponds to a rebuildable input snapshot. Only idle entities issued by the current host can
 * participate in degradation; external handles such as samples are still closed by their original host.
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
        // Strict mode synchronously revokes the first mount, so a creation not yet issued need not occupy server
        // capacity.
        await Promise.resolve();
        signal.throwIfAborted();
        const create = async () => {
            // A committed creation must be read to obtain the identity before it can be returned precisely; the
            // network read cannot be cancelled and lose the success receipt.
            const receipt = await write(signal, () => host.create(kind, rows, new AbortController().signal, draft));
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
        preflight: (dataset, columns, signal) => write(signal, () => host.preflight(dataset, columns, signal)),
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
            if (!table) return write(signal, () => host.replace(id, revision, rows, signal));
            if (table.retiring) await table.retiring;
            signal.throwIfAborted();
            if (tables.get(id) !== table || revision !== table.revision) throw Error("STALE_TABLE_QUERY");
            table.active++;
            try {
                const physical = table.physical;
                const receipt = physical
                    ? await write(signal, () => host.replace(physical, revision, rows, signal))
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
            // A host may already have dispatched its reply when the edit or close interrupts the read.
            const gate = AbortSignal.any([signal, table.epoch.signal]);
            const fetchPage = async (physical: string, expected: number) => {
                gate.throwIfAborted();
                const result = await host.query<Row>(physical, expected, page, size, q, gate, selector);
                if (result.revision !== expected) throw Error("STALE_TABLE_QUERY");
                return result;
            };
            if (table.physical) {
                table.active++;
                try {
                    const result = await fetchPage(table.physical, revision);
                    gate.throwIfAborted();
                    return result;
                } finally {
                    table.active--;
                }
            }
            const result = await read(gate, async () => {
                const lease = await issue(table.kind, table.rows, gate, table.draft);
                try {
                    return await fetchPage(lease.id, lease.revision);
                } finally {
                    await host.close(lease.id);
                }
            });
            // The logical revision can change while the transient physical handle is being released.
            gate.throwIfAborted();
            return { ...result, revision };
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

/**
 * Account quotas of independent windows and slow reads within the same window are tested through observable
 * host registrations; four slow reads remain incomplete until all cancellation assertions finish.
 */
import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { boundedTables } from "../../../src/features/temporary-tables/temporary-table-leases";
import type { TemporaryRow, TemporaryTableTransport } from "../../../src/features/temporary-tables/temporary-table";

function physicalHost(wait?: Promise<void>) {
    const tables = new Map<string, TemporaryRow<unknown>[]>();
    const stats = { creates: 0, rejections: 0, reads: 0 };
    const host: TemporaryTableTransport = {
        async preflight() {
            return { issues: [] };
        },
        async create(_kind, rows) {
            if (tables.size >= 32) {
                stats.rejections++;
                throw Error("TABLE_QUERY_LIMIT");
            }
            const id = "physical-" + ++stats.creates;
            tables.set(id, rows);
            return { id, revision: 1, expiresAt: "" };
        },
        async replace(id, revision, rows) {
            assert.ok(tables.has(id));
            tables.set(id, rows);
            return { id, revision: revision + 1, expiresAt: "" };
        },
        async query<Row>(id: string, revision: number, page: number, size: number) {
            assert.ok(tables.has(id));
            stats.reads++;
            await wait;
            const items = requirePresent(tables.get(id)) as TemporaryRow<Row>[];
            return { items, total: items.length, totalPages: items.length ? 1 : 0, page, size, revision };
        },
        async close(id) {
            assert.ok(tables.delete(id));
        },
    };
    return { host, tables, stats };
}

test("an owned idle registration makes room at the shared quota while foreign tables stay live", async () => {
    const { host, tables, stats } = physicalHost();
    const signal = new AbortController().signal;
    const foreign = [];
    for (let i = 0; i < 24; i++) foreign.push(await host.create("FORM_ROWS", [], signal));
    const actor = boundedTables(host, {}, "workspace"),
        resident = [];
    for (let i = 0; i < 8; i++) resident.push(await actor.create("FORM_ROWS", [], signal));
    const first = requirePresent(resident[0]);
    const latest = [{ id: "field", value: "latest" }];
    await actor.replace(first.id, 1, latest, signal);
    const ninth = await actor.create("FORM_ROWS", [], signal);
    assert.equal(tables.size, 32);
    const outsider = boundedTables(host, {}, "different");
    const isolated = await outsider.create("FORM_ROWS", [], signal);
    await assert.rejects(outsider.query(isolated.id, 1, 1, 25, "", signal), /TABLE_QUERY_LIMIT/);
    assert.equal(tables.size, 32);
    for (const context of resident) assert.ok(tables.has(context.id));
    await actor.query(ninth.id, 1, 1, 25, "", signal);
    assert.equal(stats.rejections, 2);
    assert.equal(tables.size, 31);
    assert.equal(tables.has(first.id), false);
    assert.deepEqual((await actor.query(first.id, 2, 1, 25, "", signal)).items, latest);
    for (const context of foreign) assert.ok(tables.has(context.id));
    assert.equal(stats.rejections, 2);
    await outsider.close(isolated.id);
    for (const context of [...resident, ninth]) await actor.close(context.id);
    for (const context of foreign) await host.close(context.id);
    assert.equal(tables.size, 0);
});

test("forty canceled revisions release their waiters before four unrelated slow reads finish", async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
        finish = resolve;
    });
    const { host, stats } = physicalHost(held);
    const signal = new AbortController().signal;
    const actor = boundedTables(host),
        residents = [];
    for (let i = 0; i < 8; i++) residents.push(await actor.create("FORM_ROWS", [], signal));
    const slow = await actor.create("FORM_ROWS", [], signal);
    const running = Array.from({ length: 4 }, () => actor.query(slow.id, 1, 1, 25, "", signal));
    await tick();
    assert.equal(stats.reads, 4);
    let context = await actor.create("FORM_ROWS", [], signal);
    let settled = 0;
    const canceled: Promise<void>[] = [];
    for (let i = 0; i < 40; i++) {
        const caller = new AbortController();
        canceled.push(
            actor.query(context.id, context.revision, 1, 25, "", caller.signal).then(
                () => assert.fail("obsolete queued read started"),
                () => {
                    settled++;
                },
            ),
        );
        if (i % 2 === 0) caller.abort();
        context = await actor.replace(context.id, context.revision, [{ id: "field", value: "revision " + i }], signal);
    }
    const closed = assert.rejects(
        actor.query(context.id, context.revision, 1, 25, "", signal),
        /TABLE_QUERY_NOT_FOUND/,
    );
    await actor.close(context.id);
    await tick();
    try {
        assert.equal(settled, 40);
        assert.equal(stats.creates, 12);
        await closed;
    } finally {
        finish();
    }
    await Promise.all([...running, ...canceled]);
    assert.equal(stats.creates, 12);
    for (const item of [...residents, slow]) await actor.close(item.id);
});

test("an immediately canceled mount never sends a physical creation", async () => {
    const { host, tables, stats } = physicalHost();
    const actor = boundedTables(host);
    const caller = new AbortController();
    const pending = actor.create("FORM_ROWS", [], caller.signal);
    caller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(stats.creates, 0);
    assert.equal(tables.size, 0);
});

test("canceling an in-flight creation still receives and releases its owned receipt", async () => {
    const { host, tables } = physicalHost();
    const registered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const original = host.create;
    host.create = async (kind, rows, signal) => {
        const context = await original(kind, rows, signal);
        registered.resolve();
        await Promise.race([
            finish.promise,
            new Promise<never>((_resolve, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            ),
        ]);
        return context;
    };
    const actor = boundedTables(host);
    const caller = new AbortController();
    const pending = actor.create("FORM_ROWS", [], caller.signal);
    const rejected = assert.rejects(pending, { name: "AbortError" });
    await registered.promise;
    caller.abort();
    finish.resolve();
    await rejected;
    assert.equal(tables.size, 0);
});

test("concurrent editor registrations share the four server writers and drop canceled waiters", async () => {
    const { host, tables } = physicalHost();
    const held = Promise.withResolvers<void>();
    const original = host.create;
    let started = 0;
    host.create = async (...args) => {
        started++;
        await held.promise;
        return original(...args);
    };
    const actor = boundedTables(host);
    const signal = new AbortController().signal;
    const reads = Array.from({ length: 6 }, () => actor.create("FORM_ROWS", [], signal));
    const caller = new AbortController();
    const canceled = assert.rejects(actor.create("FORM_ROWS", [], caller.signal), { name: "AbortError" });
    await tick();
    const beforeRelease = started;
    caller.abort();
    held.resolve();
    const issued = await Promise.all(reads);
    await canceled;
    for (const context of issued) await actor.close(context.id);
    assert.equal(beforeRelease, 4);
    assert.equal(started, 6);
    assert.equal(tables.size, 0);
});

for (const mode of ["resident", "transient"] as const) {
    for (const interrupt of ["replace", "close", "cancel"] as const) {
        test(`${mode} ignores a late host reply after ${interrupt}`, async () => {
            const { host, tables } = physicalHost();
            const entered = Promise.withResolvers<AbortSignal>();
            const held = Promise.withResolvers<void>();
            const query = host.query;
            host.query = async <Row>(...args: Parameters<TemporaryTableTransport["query"]>) => {
                // A reply already dispatched by the host can still arrive after a local cancellation.
                const response = await query<Row>(...args);
                entered.resolve(args[5]);
                await held.promise;
                return response;
            };
            const actor = boundedTables(host);
            const signal = new AbortController().signal;
            const caller = new AbortController();
            const reserved = [];
            if (mode === "transient") {
                for (let i = 0; i < 8; i++) reserved.push(await actor.create("FORM_ROWS", [], signal));
            }
            const table = await actor.create("FORM_ROWS", [{ id: "row", value: "first" }], signal);
            const pending = actor.query(table.id, 1, 1, 10, "", caller.signal);
            const dispatched = await entered.promise;
            const next = [{ id: "row", value: "second" }];
            try {
                if (interrupt === "replace") await actor.replace(table.id, 1, next, signal);
                if (interrupt === "close") await actor.close(table.id);
                if (interrupt === "cancel") caller.abort();
                held.resolve();
                const rejected = interrupt === "replace" ? /STALE_TABLE_QUERY/ : /TABLE_QUERY_NOT_FOUND/;
                await assert.rejects(pending, interrupt === "cancel" ? { name: "AbortError" } : rejected);
                assert.equal(dispatched.aborted, true);
                if (interrupt === "replace") {
                    const current = await actor.query(table.id, 2, 1, 10, "", signal);
                    assert.deepEqual(current.items, next);
                    assert.equal(current.revision, 2);
                }
            } finally {
                held.resolve();
                if (interrupt !== "close") await actor.close(table.id);
                for (const item of reserved) await actor.close(item.id);
            }
            assert.equal(tables.size, 0);
        });
    }
}

test("a transient reply cannot outlive its revision while the physical table closes", async () => {
    const { host, tables } = physicalHost();
    const closing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const close = host.close;
    host.close = async (id) => {
        closing.resolve();
        await finish.promise;
        await close(id);
    };
    const actor = boundedTables(host);
    const signal = new AbortController().signal;
    const issued = [];
    for (let i = 0; i < 9; i++) issued.push(await actor.create("FORM_ROWS", [], signal));
    const id = requirePresent(issued.at(-1)).id;
    const pending = actor.query(id, 1, 1, 10, "", signal);
    await closing.promise;
    await actor.replace(id, 1, [], signal);
    finish.resolve();
    try {
        await assert.rejects(pending, /STALE_TABLE_QUERY/);
    } finally {
        for (const item of issued) await actor.close(item.id);
    }
    assert.equal(tables.size, 0);
});

test("a different physical revision is never relabeled as the requested revision", async () => {
    const { host, tables } = physicalHost();
    const original = host.query;
    host.query = async <Row>(...args: Parameters<TemporaryTableTransport["query"]>) => ({
        ...(await original<Row>(...args)),
        revision: 3,
    });
    const actor = boundedTables(host);
    const signal = new AbortController().signal;
    const issued = [];
    for (let i = 0; i < 9; i++) issued.push(await actor.create("FORM_ROWS", [], signal));
    try {
        for (const item of [requirePresent(issued[0]), requirePresent(issued[8])]) {
            await assert.rejects(actor.query(item.id, 1, 1, 10, "", signal), /STALE_TABLE_QUERY/);
        }
    } finally {
        for (const item of issued) await actor.close(item.id);
    }
    assert.equal(tables.size, 0);
});

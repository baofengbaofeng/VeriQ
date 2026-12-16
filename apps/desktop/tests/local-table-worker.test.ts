import assert from "node:assert/strict";
import test from "node:test";
import { LocalTableClient } from "../src/main/local/local-table-client.ts";

type Context = { id: string; revision: number };
type Page<Row = { name: string }> = { items: { id: string; value: Row }[]; total: number; totalPages: number };

/**
 * Switching the workspace after a query is issued must revoke unpublished results, and returning to the same owner
 * must not read the query context from before the switch.
 */
test("clearing the workspace rejects an in-flight search and prevents reuse of its handle", async (t) => {
    const tables = new LocalTableClient(new URL("../src/main/local/local-table-worker.ts", import.meta.url));
    t.after(() => tables.clear());
    const owner = "window-origin-user-workspace";
    const create = {
        action: "create",
        kind: "V1_UNDECLARED_FIELDS",
        rows: [{ id: "source", value: { declared: [], keys: ["first row", "second row", "other"] } }],
    };
    const original = (await tables.dispatch(owner, create)) as Context;
    const query = {
        action: "query",
        id: original.id,
        revision: original.revision,
        query: { q: "ROW", size: 1, page: 2 },
    };
    await assert.rejects(async () => tables.dispatch("other-user", query), /TABLE_QUERY_NOT_FOUND/);
    const previous = Promise.resolve(tables.dispatch(owner, query));
    tables.clear();
    await assert.rejects(previous, /WORKSPACE_SCOPE_MISMATCH/);
    await assert.rejects(async () => tables.dispatch(owner, query), /TABLE_QUERY_NOT_FOUND/);

    const current = (await tables.dispatch(owner, create)) as Context;
    const result = (await tables.dispatch(owner, { ...query, id: current.id, revision: current.revision })) as Page;
    assert.equal(result.total, 2);
    assert.equal(result.totalPages, 2);
    assert.deepEqual(
        result.items.map(({ value }) => value.name),
        ["second row"],
    );
    const replacement = (await tables.dispatch(owner, {
        action: "replace",
        id: current.id,
        revision: current.revision,
        rows: create.rows,
    })) as Context;
    await assert.rejects(
        async () => tables.dispatch(owner, { ...query, id: current.id, revision: current.revision }),
        /STALE_TABLE_QUERY/,
    );
    const closing = { action: "close", id: replacement.id };
    await tables.dispatch(owner, closing);
    await assert.rejects(
        async () => tables.dispatch(owner, { ...query, id: replacement.id, revision: replacement.revision }),
        /TABLE_QUERY_NOT_FOUND/,
    );
});

/**
 * The host submits a complete working copy as transferable bytes, and after the worker rejects a corrupted
 * replacement it still returns the multilingual input records of the previous revision.
 */
test("transferred row bytes commit once and malformed replacements preserve the previous revision", async (t) => {
    const tables = new LocalTableClient(new URL("../src/main/local/local-table-worker.ts", import.meta.url));
    t.after(() => tables.clear());
    const owner = "window-origin-user-workspace";
    const rows = new TextEncoder().encode('[{"id":"first","value":{"cells":[{"text":"中文"}]}}]');
    const result = (await tables.dispatch(owner, { action: "create", kind: "MESSAGE_TABLE", rows })) as Context;
    assert.equal(rows.byteLength, 0);
    await assert.rejects(
        tables.dispatch(owner, {
            action: "replace",
            id: result.id,
            revision: result.revision,
            rows: new Uint8Array([0x5b, 0xff, 0x5d]),
        }),
        /INVALID_TABLE_ROWS/,
    );
    const page = (await tables.dispatch(owner, {
        action: "query",
        id: result.id,
        revision: result.revision,
        query: { q: "中文" },
    })) as Page<{ cells: { text: string }[] }>;
    assert.equal(page.total, 1);
    assert.deepEqual(page.items, [{ id: "first", value: { cells: [{ text: "中文" }] } }]);
});

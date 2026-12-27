import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
    identityWorkbook,
    type SaveIdentityWorkbook,
} from "../../../src/features/workspaces/identities/identity-workbook";
import { canExportWorkspaceTable, canReadCloudEvidence } from "../../../src/features/workspaces/workspace-access";
import { exportBatches, type TableExportSource } from "../../../src/lib/page-query";

test("effective grants independently authorize workspace exports and cloud originals", () => {
    assert.equal(canReadCloudEvidence(null), false);
    assert.equal(canReadCloudEvidence({ role: "ADMIN" }), true);
    assert.equal(canReadCloudEvidence({ role: "EXECUTOR" }), false);
    for (const permissions of [[], ["manage_environment"], ["download"], ["manage_environment", "download"]]) {
        const scope = { role: "OWNER", permissions };
        assert.equal(canReadCloudEvidence(scope), permissions.length === 2);
        assert.equal(canExportWorkspaceTable(scope), permissions.includes("download"));
    }
});

type Row = { id?: number; name: string };

// Supply independent server responses so the mutation can occur after page one.
function source(mutate: (items: Row[], request: number) => void): TableExportSource<Row> {
    let request = 0;
    return {
        key: "workspace",
        async read(page, size) {
            const items = Array.from({ length: 101 }, (_, id) => ({ id, name: "same" }));
            mutate(items, ++request);
            return { page, size, total: 101, totalPages: 2, items: items.slice((page - 1) * size, page * size) };
        },
    };
}

async function collect(query: TableExportSource<Row>, signal = new AbortController().signal) {
    const result: Row[] = [];
    for await (const batch of exportBatches(query, 101, signal)) result.push(...batch);
    return result;
}

test("a stable export preserves duplicate labels and a repeated record ID stops publication", async () => {
    assert.equal((await collect(source(() => {}))).length, 101);
    const duplicate = source((items) => {
        items[100] = { id: 0, name: "changed" };
    });
    await assert.rejects(collect(duplicate), /Repeated export identity/);
});

test("verification rejects equal-count changes even without a common record ID", async () => {
    const changed = source((items, request) => {
        items[0] = { name: request === 1 ? "old" : "new" };
    });
    await assert.rejects(collect(changed), /Export rows changed/);
});

test("abort and permission failures also stop the verification pass", async () => {
    const owner = new AbortController();
    const cancelled = source((_, request) => {
        if (request === 3) owner.abort();
    });
    await assert.rejects(collect(cancelled, owner.signal), { name: "AbortError" });
    const denied = source((_, request) => {
        if (request === 4) throw new Error("Forbidden");
    });
    await assert.rejects(collect(denied), /Forbidden/);
});

test("export access must still be valid after the last list request", async () => {
    for (const deniedAt of [1, 2]) {
        let checks = 0;
        let reads = 0;
        const query = source(() => {
            reads++;
        });
        query.authorize = async () => ++checks !== deniedAt;
        await assert.rejects(collect(query), /Export permission revoked/);
        assert.equal(reads, deniedAt === 1 ? 0 : 4);
        assert.equal(checks, deniedAt);
    }
});

const selection = { workspaceId: crypto.randomUUID(), table: "credentials", language: "zh" } as const;

test("the host receives only ordered identity digests after the complete export recheck", async () => {
    const calls: (number | string)[] = [];
    const versions = Array.from({ length: 101 }, (_, i) => ({
        versionId: crypto.randomUUID(),
        revoked: i === 100,
        secretRef: "display-only",
    }));
    const source = {
        key: "credentials",
        async authorize() {
            calls.push("grant");
            return true;
        },
        async read(page: number, size: number) {
            calls.push(page);
            const items = versions.slice((page - 1) * size, page * size);
            return { page, size, total: 101, totalPages: 2, items };
        },
    };
    const view = { exportSource: source, filteredCount: 101 };
    const params = { q: "合同", sort: "revoked:desc" };
    const pages = [versions.slice(0, 100), versions.slice(100)].map((batch) => {
        const data = batch.map(({ versionId, revoked }) => [versionId, revoked]);
        return createHash("sha256").update(JSON.stringify(data)).digest("hex");
    });
    const owner = new AbortController();
    assert.equal(identityWorkbook(undefined, owner.signal, selection, { params, view }), undefined);
    const save: SaveIdentityWorkbook = async (request, signal) => {
        calls.push("save");
        assert.deepEqual(request, { ...selection, ...params, pages, total: 101 });
        owner.abort();
        assert.ok(signal.aborted);
    };
    const run = identityWorkbook(save, owner.signal, selection, { params, view });
    assert.ok(run);
    await run(new AbortController().signal);
    assert.deepEqual(calls, ["grant", 1, 2, 2, 1, "grant", "save"]);
});

test("missing authorization, revocation and owner cancellation all stop identity saves before IPC", async () => {
    for (const failure of ["missing", "revoked", "cancelled"]) {
        const owner = new AbortController();
        const save: SaveIdentityWorkbook = async () => assert.fail("must not save");
        let checks = 0;
        const exportSource = {
            key: "credentials",
            authorize: failure === "missing" ? undefined : async () => ++checks === 1,
            async read(page: number, size: number) {
                if (failure === "cancelled") owner.abort();
                const items = [{ versionId: crypto.randomUUID(), revoked: false }];
                return { page, size, total: 1, totalPages: 1, items };
            },
        };
        const run = identityWorkbook(save, owner.signal, selection, {
            params: {},
            view: { exportSource, filteredCount: 1 },
        });
        assert.ok(run);
        const rejected = run(new AbortController().signal);
        if (failure === "cancelled") await assert.rejects(rejected, { name: "AbortError" });
        else await assert.rejects(rejected, failure === "missing" ? /Missing identity/ : /permission revoked/);
    }
});

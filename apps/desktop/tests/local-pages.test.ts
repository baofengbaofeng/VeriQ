import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import { LocalStore } from "../../../runtime/src/offline/store.ts";
import { resolveOperation } from "../src/main/ipc/policy.ts";

const workspace = "11111111-1111-4111-8111-111111111111";
test("host catalog forwards a direct resource option page using the authorized workspace", () => {
    const result = resolveOperation(
        {
            operation: "listResourceVersionOptions",
            params: { workspaceId: workspace },
            query: { page: 17, size: 5, q: "表 &", kind: "DATASET" },
        },
        workspace,
    );
    assert.match(result.path, /resource-version-options\?page=17&size=5/);
});
test("SQLite history counts and selects the requested filtered page beyond the old capped history", async (t) => {
    const root = await realpath(await mkdtemp("/tmp/veriq-local-pages-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = await LocalStore.open(root);
    t.after(() => store.close());
    const db = new DatabaseSync(join(root, "veriq.sqlite"));
    const insert = db.prepare("INSERT INTO veriq_local_runs(run_id,workspace_id,run_created_at,state) VALUES(?,?,?,?)");
    db.exec("BEGIN");
    for (let i = 0; i < 1030; i++) insert.run("record_" + String(i).padStart(4, "0"), workspace, "2026", "FINISHED");
    insert.run("record_foreign", "other", "2026", "FINISHED");
    insert.run("record_retired", workspace, "2026", "RETIRED");
    insert.run("old_run", workspace, "2020", "QUARANTINED");
    db.prepare("UPDATE veriq_local_runs SET result=? WHERE run_id=?").run(
        JSON.stringify({ outcome: "FAILED", startedAt: "2020", manifestSha256: "abc" }),
        "old_run",
    );
    db.prepare("UPDATE veriq_local_runs SET result=? WHERE run_id>=? AND run_id<=?").run(
        JSON.stringify({ outcome: "PASSED", startedAt: "2026", manifestSha256: "def" }),
        "record_0000",
        "record_0029",
    );
    db.exec("COMMIT");
    db.close();
    assert.equal(store.historyPage(workspace, { q: "finished" }, true).total, 31);
    assert.equal(store.historyPage(workspace, { q: "quarantined" }, true).total, 0);
    for (const q of ["离线导入", "Offline import", "已结束"]) {
        const late = store.historyPage(workspace, { q, page: 4, size: 10 }, true);
        assert.equal(late.total, 31);
        assert.equal(late.items[0]?.id, "old_run");
    }
    const failed = store.historyPage(workspace, { q: "失败" }, true);
    assert.equal(failed.total, 1);
    assert.equal(failed.items[0]?.id, "old_run");
    const page = store.historyPage(workspace, { page: 102, size: 10, q: "record_", state: "FINISHED" });
    assert.equal(page.total, 1030);
    assert.equal(page.totalPages, 103);
    assert.equal(page.items[0]?.id, "record_0019");
    assert.deepEqual(store.historyPage(workspace, { page: 104, size: 10, state: "FINISHED" }).items, []);
    assert.equal(store.historyPage(workspace, {}).size, 25);
    for (const input of [{ size: 101 }, { page: 0 }, { page: 1.5 }, { path: "/tmp" }])
        assert.throws(() => store.historyPage(workspace, input), /INVALID/);
});

test("temporary previews authorize the scope, revision and TTL before searching the requested page", async () => {
    const { LocalTables } = await import("../src/main/local/local-tables.ts");
    let time = 0;
    const tables = new LocalTables(() => time);
    const rows = Array.from({ length: 60 }, (_, i) => ({
        id: String(i),
        value: { cells: [{ text: i % 2 ? "match" : "other" }] },
    }));
    const context = tables.create("alice", "MESSAGE_TABLE", rows);
    const query = { page: 3, size: 10, q: "MATCH" };
    assert.equal(tables.query("alice", context.id, 1, query).items[0]?.id, "41");
    assert.throws(() => tables.query("bob", context.id, 1, query), /NOT_FOUND/);
    assert.throws(
        () => tables.replace("alice", context.id, 1, [requirePresent(rows[0]), requirePresent(rows[0])]),
        /INVALID/,
    );
    tables.replace("alice", context.id, 1, rows.slice(0, 1));
    assert.throws(() => tables.query("alice", context.id, 1, query), /STALE/);
    time += 31 * 60 * 1000;
    assert.throws(() => tables.query("alice", context.id, 2, query), /EXPIRED|NOT_FOUND/);
});

test("installed resource queries return current page headers and fetch only the selected content", async () => {
    const { queryResources } = await import("../../../runtime/src/agent/desktop-resource-query.ts");
    const resources = Array.from({ length: 40 }, (_, i) => ({
        workspaceId: workspace,
        id: "22222222-2222-4222-8222-" + String(i).padStart(12, "0"),
        name: "表" + i,
        key: "key" + i,
        status: i % 2 ? "ARCHIVED" : "PUBLISHED",
        kind: "DATASET",
    }));
    const versions = resources.map((r) => ({
        resourceId: r.id,
        workspaceId: workspace,
        id: r.id.replace("22222222", "33333333"),
        versionNo: 1,
        content: { kind: r.kind },
    }));
    const source = { resources, versions } as Parameters<typeof queryResources>[0];
    const page = queryResources(source, {
        collection: "versionOptions",
        query: { page: 2, size: 10, kind: "DATASET", q: "表" },
    }) as { total: number; items: object[] };
    assert.equal(page.total, 40);
    assert.equal(page.items.length, 10);
    assert.equal("content" in requirePresent(page.items[0]), false);
    const filtered = queryResources(source, {
        collection: "versionOptions",
        query: { excludeArchived: true },
    }) as typeof page;
    assert.equal(filtered.total, 20);
    const resourceId = requirePresent(resources[1]).id,
        versionId = requirePresent(versions[1]).id;
    const scoped = queryResources(source, { collection: "versionOptions", query: { resourceId } }) as typeof page;
    assert.equal(scoped.total, 1);
    const referenced = {
        resources: source.resources.map((row, i) => (i < 2 ? row : { ...row, kind: "CASE" as const })),
        versions: source.versions.map((row, i) =>
            i < 2 ? row : { ...row, content: { kind: "CASE", document: { catalogVersionId: versionId, steps: [] } } },
        ),
    } as typeof source;
    const dependents = queryResources(referenced, {
        collection: "dependents",
        resourceId,
        query: { kinds: "FLOW,CASE", status: "ARCHIVED", q: "表", page: 2, size: 1 },
    }) as typeof page;
    assert.equal(dependents.total, 19);
    assert.deepEqual(dependents.items, [referenced.resources[13]]);
    assert.throws(
        () => queryResources(referenced, { collection: "dependents", resourceId, query: { kinds: "CASE,UNKNOWN" } }),
        /INVALID_FILTER/,
    );
    const files = Array.from({ length: 32 }, (_, i) => ({
        path: "cases/" + String(i).padStart(2, "0") + ".test.ts",
        sizeBytes: 3,
        sha256: "a".repeat(64),
    }));
    const installed = { ...source, sourceFiles: { [versionId]: { descriptorSha256: "b".repeat(64), files } } };
    const filePage = queryResources(installed, {
        collection: "sourcePage",
        resourceId,
        versionId,
        query: { page: 3, size: 13, q: "CASES" },
    }) as typeof page;
    assert.deepEqual(filePage.items, files.slice(26));
    const exact = queryResources(installed, {
        collection: "sourcePage",
        resourceId,
        versionId,
        query: { exactPath: requirePresent(files[29]).path },
    }) as typeof page;
    assert.deepEqual(exact.items, [files[29]]);
    assert.throws(
        () =>
            queryResources(installed, {
                collection: "sourcePage",
                resourceId: requirePresent(resources[0]).id,
                versionId,
            }),
        /NOT_FOUND/,
    );
    const selected = queryResources(source, { collection: "versionOption", versionId: requirePresent(versions[1]).id });
    assert.deepEqual((selected as (typeof versions)[number]).content, requirePresent(versions[1]).content);
    assert.throws(
        () =>
            queryResources(source, {
                collection: "version",
                resourceId: requirePresent(resources[0]).id,
                versionId: requirePresent(versions[1]).id,
            }),
        /NOT_FOUND/,
    );
});

test("recording excludes disabled choices before count and validates import structure", async () => {
    const { LocalTables, localPreflight } = await import("../src/main/local/local-tables.ts");
    const tables = new LocalTables();
    const rows = Array.from({ length: 8 }, (_, i) => ({
        id: String(i),
        value: { disabled: i % 2 === 0, cells: [{ text: "row" }] },
    }));
    const context = tables.create("owner", "RECORDING_CHOICES", rows);
    const result = tables.query("owner", context.id, context.revision, { page: 2, size: 2, q: "ROW" });
    assert.equal(result.total, 4);
    assert.deepEqual(
        result.items.map((item) => item.id),
        ["5", "7"],
    );
    assert.equal(localPreflight({ dataset: {}, columns: [] }).issues[0]?.code, "SCHEMA_VIOLATION");
});

test("form row type filters run in the host before count and direct paging", async () => {
    const { LocalTables } = await import("../src/main/local/local-tables.ts");
    const tables = new LocalTables();
    const rows = Array.from({ length: 30 }, (_, index) => ({
        id: String(index),
        value: { index, type: index % 2 ? "xpath" : "css", terms: ["shared", String(index)] },
    }));
    const context = tables.create("owner", "FORM_ROWS", rows);
    const result = tables.query("owner", context.id, context.revision, {
        page: 2,
        size: 5,
        q: "shared",
        rowType: "css",
    });
    assert.equal(result.total, 15);
    assert.deepEqual(
        result.items.map((row) => row.id),
        ["10", "12", "14", "16", "18"],
    );
    assert.equal(tables.query("owner", context.id, context.revision, { rowType: "role" }).total, 0);
    assert.throws(() => tables.query("owner", context.id, context.revision, { rowType: "" }), /INVALID_FILTER/);
    assert.throws(
        () => tables.query("other", context.id, context.revision, { rowType: "css" }),
        /TABLE_QUERY_NOT_FOUND/,
    );
    tables.close("owner", context.id);
});

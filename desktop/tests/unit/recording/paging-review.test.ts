import type { DraftMigrationCommand } from "../../../src/shared/recording-draft";
import { DatabaseSync } from "node:sqlite";
import {
    newRecordingDraft,
    readRecordingDraft,
    migrateRecordingDrafts,
} from "../../../src/renderer/features/recording/draft-model";
import { mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import test from "node:test";
import { resolveOperation } from "../../../src/main/ipc/policy.ts";
import { LocalTables } from "../../../src/main/local/local-tables.ts";

test("host rejects invalid generated CSV filters and preserves valid multi-select roles", () => {
    const route = (role: string) => resolveOperation({ operation: "listWorkspaces", query: { role } }, undefined);
    assert.throws(() => route("INVALID_ROLE"), /IPC_/);
    assert.throws(() => route("OWNER,no"), /IPC_/);
    assert.match(route("OWNER,ADMIN").path, /role=OWNER%2CADMIN/);
});
test("host derives eligible version fields before direct paging and invalidates stale selections", () => {
    const tables = new LocalTables(),
        fields = Object.fromEntries(
            Array.from({ length: 30 }, (_, i) => ["col" + i, { type: "string", nullable: false, required: true }]),
        );
    const values = Object.fromEntries(Object.keys(fields).map((k) => [k, "visible"]));
    const v1 = "11111111-1111-4111-8111-111111111111",
        v2 = "22222222-2222-4222-8222-222222222222";
    const source = {
        type: "columns",
        versionId: v1,
        document: {
            schemaVersion: "2.0",
            shape: "TABLE",
            fields: { ...fields, maybe: { type: "string", nullable: true, required: false } },
            source: {
                kind: "STATIC",
                rows: [
                    { key: "first", values },
                    { key: "second", values: { ...values, col1: null } },
                ],
            },
        },
    };
    const raw = (source: unknown) => [{ id: "source", value: { source } }];
    const ctx = tables.create("a", "RECORDING_SOURCE", raw(source));
    const page = tables.query("a", ctx.id, 1, { page: 3, size: 10, q: "col" });
    assert.equal(page.total, 29);
    assert.equal(page.items[0]?.id, "col21");
    assert.equal(
        tables.dispatch("a", { action: "choice", id: ctx.id, revision: 1, rowId: "col21", versionId: v1 }),
        true,
    );
    assert.throws(() =>
        tables.dispatch("a", { action: "choice", id: ctx.id, revision: 1, rowId: "col1", versionId: v1 }),
    );
    tables.replace("a", ctx.id, 1, raw({ ...source, versionId: v2 }));
    assert.throws(
        () => tables.dispatch("a", { action: "choice", id: ctx.id, revision: 1, rowId: "col21", versionId: v1 }),
        /STALE/,
    );
});
test("recording page choices use prior enabled steps and render one binding or locator page", async () => {
    const { stepChoices } = await import("../../../src/main/recording/recording-choices.ts");
    const steps = [
        { step: { id: "a", observers: [{ kind: "newPage", pageKey: "early" }] } },
        { disabled: true, step: { id: "b", observers: [{ kind: "newPage", pageKey: "disabled" }] } },
        { step: { id: "current", observers: [{ kind: "newPage", pageKey: "own" }, { id: "net" }] } },
        { step: { id: "d", observers: [{ kind: "newPage", pageKey: "late" }] } },
    ];

    assert.deepEqual(
        stepChoices(steps as Parameters<typeof stepChoices>[0], "current", "pages").map((row) => row.id),
        ["early"],
    );
    assert.deepEqual(
        stepChoices(steps as Parameters<typeof stepChoices>[0], "current", "afterPages").map((row) => row.id),
        ["early", "own"],
    );
    assert.deepEqual(
        stepChoices(steps as Parameters<typeof stepChoices>[0], "current", "network").map((row) => row.id),
        ["net"],
    );
    const tables = new LocalTables();
    const vars = Object.fromEntries(Array.from({ length: 35 }, (_, i) => ["var" + i, "string"]));
    const candidates = Array.from({ length: 31 }, (_, i) => ({
        locator: { by: "veriqId", value: "item" + i },
        matches: i % 2,
    }));
    const ctx = tables.dispatch("owner", {
        action: "source",
        source: {
            type: "workspace",
            variables: JSON.stringify(vars),
            candidates,
            phases: { prepare: [], steps, SUCCESS: [], FAILURE: [], CANCELLED: [] },
        },
    }) as { id: string; revision: number };
    const page = (field: string, q: string, number = 1) =>
        tables.dispatch("owner", {
            action: "choices",
            ...{ id: ctx.id, revision: 1 },
            selector: { field, phase: "steps", stepId: "current" },
            query: { page: number, size: 10, q },
        }) as { items: { id: string; disabled?: boolean }[]; total: number };
    assert.equal(page("bindings", "var", 4).items[0]?.id, "{{vars.var30}}");
    assert.equal(page("bindings", "var34").total, 1);
    assert.deepEqual(
        page("locators", "item30").items.map((x) => [x.id, x.disabled]),
        [["30", true]],
    );
    assert.deepEqual(
        page("sources", "net").items.map((row) => row.id),
        ["request:net", "response:net"],
    );
    assert.deepEqual(
        page("responses", "net").items.map((row) => row.id),
        ["response:net"],
    );
});
test("the draft store round-trips every locator and keeps historical roles editable", async (t) => {
    const { RecordingDrafts } = await import("../../../src/main/recording/recording-drafts.ts");
    const db = new RecordingDrafts(":memory:");
    t.after(() => db.close());
    const locators = [
        { by: "veriqId", value: "save" },
        { by: "role", role: "button", name: "Save" },
        { by: "css", value: ".save" },
        { by: "xpath", value: "//button" },
        { by: "text", value: "Save", exact: true },
        { by: "label", value: "Save" },
        { by: "placeholder", value: "Save", exact: false },
        { by: "role", role: "legacy-role" },
    ];
    const draft = {
        ...newRecordingDraft(),
        annotations: [{ id: "targets", candidates: locators.map((locator) => ({ locator, matches: 1 })) }],
        proposals: locators.map((locator, index) => ({ key: "item" + index, locator })),
    };
    db.dispatch("owner", { action: "put", draft });
    assert.deepEqual(db.dispatch("owner", { action: "get", id: draft.id }), draft);
    const malformed = { ...draft, proposals: [{ key: "invalid", locator: { by: "css" } }] };
    assert.throws(() => db.dispatch("owner", { action: "put", draft: malformed }), /INVALID/);
});

test("draft migration retains newer edits and isolates each owner’s pages and exact reads", async () => {
    const { RecordingDrafts } = await import("../../../src/main/recording/recording-drafts.ts");
    const db = new RecordingDrafts(":memory:");
    try {
        const make = (i: number, title: string) => ({
            ...newRecordingDraft(),
            id: "11111111-1111-4111-8111-" + String(i).padStart(12, "0"),
            title,
            steps: [],
            prepare: [],
            SUCCESS: [],
            FAILURE: [],
            CANCELLED: [],
        });
        for (let i = 0; i < 31; i++) db.dispatch("a", { action: "import", draft: make(i, "item" + i) });
        db.dispatch("a", { action: "put", draft: make(7, "updated") });
        db.dispatch("a", { action: "import", draft: make(7, "old") });
        assert.equal((db.dispatch("a", { action: "get", id: make(7, "").id }) as { title: string }).title, "updated");
        assert.throws(() => db.dispatch("b", { action: "get", id: make(7, "").id }), /NOT_FOUND/);
        assert.equal(
            (db.dispatch("a", { action: "page", query: { page: 3, size: 10, q: "item" } }) as { total: number }).total,
            30,
        );
        db.dispatch("a", { action: "complete", version: 1 });
        assert.deepEqual(db.dispatch("a", { action: "migration" }), { version: 1, unreadable: 0 });
        assert.deepEqual(db.dispatch("b", { action: "migration" }), { version: 0, unreadable: 0 });
    } finally {
        db.close();
    }
});

test("delayed creates retain the handle needed to close every cancelled table before exhausting quota", async () => {
    const { submitLocalTable } = await import("../../../src/renderer/ipc/table-request.ts");
    const tables = new LocalTables();
    for (let i = 0; i < 40; i++) {
        const signal = new AbortController();
        let release!: () => void;
        const pending = submitLocalTable<{ id: string }>(
            async (command) => {
                const ctx = tables.dispatch("owner", command);
                await new Promise<void>((resolve) => {
                    release = resolve;
                });
                return ctx;
            },
            { action: "create", workspaceId: "workspace", kind: "MESSAGE_TABLE", rows: [] },
            signal.signal,
        );
        signal.abort();
        release();
        const { id } = await pending;
        tables.close("owner", id);
        assert.throws(() => tables.query("owner", id, 1, {}), /NOT_FOUND/);
    }
});

test("recording catalog persists the verified migration across reopen and rejects linked database files", async (t) => {
    const { RecordingDrafts } = await import("../../../src/main/recording/recording-drafts.ts");
    const directory = mkdtempSync(join(tmpdir(), "veriq-catalog-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "drafts.sqlite");
    const db = new RecordingDrafts(path);
    db.dispatch("owner", { action: "complete", version: 1 });
    db.close();
    const reopened = new RecordingDrafts(path);
    assert.deepEqual(reopened.dispatch("owner", { action: "migration" }), { version: 1, unreadable: 0 });
    reopened.close();
    if (process.platform !== "win32") {
        assert.equal(statSync(path).mode & 0o077, 0);
        symlinkSync(path, join(directory, "foreign"));
        assert.throws(() => new RecordingDrafts(join(directory, "foreign")), /UNSAFE_LOCAL_STORE/);
    }
});

test("recording persistence rejects damaged drafts and keeps valid edits accessible", async (t) => {
    const { RecordingDrafts } = await import("../../../src/main/recording/recording-drafts.ts");
    const dir = mkdtempSync(join(tmpdir(), "veriq-draft-shape-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "catalog"),
        catalog = new RecordingDrafts(path);
    t.after(() => catalog.close());
    const draft = {
        ...newRecordingDraft(),
        title: "Valid unfinished",
        initialVariables: "{",
        fixtureInput: "{",
        steps: [
            { step: { id: "step_pending", action: "fill", target: "" } },
            { step: { id: "draft_flow", action: "callFlow", versionId: "" } },
        ],
    };
    catalog.dispatch("user", { action: "put", draft });
    const { annotations, ...partial } = draft;
    const corrupted = { ...partial, id: crypto.randomUUID() };
    for (const action of ["put", "import"]) {
        for (const invalid of [
            corrupted,
            { ...draft, unknownField: "extra" },
            { ...draft, proposals: [null] },
            { ...draft, dataRowKeys: "x" },
            { ...draft, steps: [{ step: { id: "x", action: "fill", afterAssertions: [{}] } }] },
            { ...draft, plan: { launchKey: "bad-only" } },
            { ...draft, pendingCaseCreate: { name: "x", document: { schemaVersion: "1.0" } } },
        ])
            assert.throws(() => catalog.dispatch("user", { action, draft: invalid }), /INVALID_RECORDING_DRAFT/);
    }
    const store = new DatabaseSync(path);
    const insert = store.prepare("INSERT INTO recording_drafts(owner_key,business_id,title,body) VALUES(?,?,?,?)");
    const brokenJson = crypto.randomUUID(),
        wrongId = crypto.randomUUID();
    insert.run("user", corrupted.id, "old malformed", JSON.stringify(corrupted));
    insert.run("user", brokenJson, "old json", "{");
    insert.run("user", wrongId, "wrong id", JSON.stringify(draft));
    store.close();
    for (const id of [corrupted.id, brokenJson, wrongId])
        assert.throws(() => catalog.dispatch("user", { action: "get", id }), /INVALID_RECORDING_DRAFT/);
    assert.deepEqual(catalog.dispatch("user", { action: "get", id: draft.id }), draft);
    const validPage = catalog.dispatch("user", { action: "page", query: { q: "Valid unfinished" } }) as {
        items: { id: string }[];
    };
    assert.deepEqual(
        validPage.items.map((row) => row.id),
        [draft.id],
    );
    const backup = new Map([
        ["veriq:recording:1:scope:" + corrupted.id, JSON.stringify(corrupted)],
        ["veriq:recording:1:scope:" + draft.id, JSON.stringify(draft)],
    ]);
    let reads = 0,
        enumerations = 0;
    const storage = {
        length: backup.size,
        key: (i: number) => {
            enumerations++;
            return [...backup.keys()][i];
        },
        getItem: (k: string) => {
            reads++;
            return backup.get(k) ?? null;
        },
    } as Storage;
    assert.equal(readRecordingDraft(storage, "scope", corrupted.id), undefined);
    const migrated: string[] = [];
    function openLegacyCatalog(db: InstanceType<typeof RecordingDrafts>) {
        return migrateRecordingDrafts(
            storage,
            "scope",
            async (cmd) => {
                if (cmd.action === "import") migrated.push(cmd.draft.id);
                return db.dispatch("legacy", cmd);
            },
            new AbortController().signal,
        );
    }
    assert.deepEqual(await openLegacyCatalog(catalog), { version: 1, unreadable: 1 });
    const beforeReopen = [reads, enumerations];
    const reopened = new RecordingDrafts(path);
    t.after(() => reopened.close());
    assert.deepEqual(await openLegacyCatalog(reopened), { version: 1, unreadable: 1 });
    assert.deepEqual([reads, enumerations], beforeReopen);
    assert.deepEqual(structuredClone(reopened.dispatch("legacy", { action: "page", query: {} })), {
        page: 1,
        size: 25,
        total: 1,
        totalPages: 1,
        items: [{ id: draft.id, label: draft.title }],
    });
    assert.deepEqual(reopened.dispatch("legacy", { action: "get", id: draft.id }), draft);
    assert.deepEqual(reopened.dispatch("other", { action: "migration" }), { version: 0, unreadable: 0 });
    assert.equal(backup.get("veriq:recording:1:scope:" + corrupted.id), JSON.stringify(corrupted));
    assert.deepEqual(migrated, [draft.id]);
    assert.equal(backup.size, 2);
    assert.deepEqual(catalog.dispatch("legacy", { action: "get", id: draft.id }), draft);
});

test("interrupted legacy migration retries unread items without retransmitting prior bodies", async (t) => {
    const { RecordingDrafts } = await import("../../../src/main/recording/recording-drafts.ts");
    const catalog = new RecordingDrafts(":memory:");
    t.after(() => catalog.close());
    const first = newRecordingDraft(),
        second = newRecordingDraft(),
        title = "veriq:recording:1:owner:";
    const keys = [title + first.id, title + second.id];
    let transient = true;
    const storage = {
        length: keys.length,
        key: (i: number) => keys[i],
        getItem: (key: string) => {
            if (key === keys[1] && transient) throw new Error("STORAGE_UNAVAILABLE");
            return JSON.stringify(key === keys[0] ? first : second);
        },
    } as Storage;
    const imported: string[] = [];
    const send = async (cmd: DraftMigrationCommand) => {
        if (cmd.action === "import") imported.push(cmd.draft.id);
        return catalog.dispatch("owner", cmd);
    };
    const signal = new AbortController().signal;
    await assert.rejects(migrateRecordingDrafts(storage, "owner", send, signal), /STORAGE_UNAVAILABLE/);
    assert.deepEqual(await send({ action: "migration" }), { version: 0, unreadable: 0 });
    transient = false;
    const controller = new AbortController();
    await assert.rejects(
        migrateRecordingDrafts(
            storage,
            "owner",
            async (cmd) => {
                const result = await send(cmd);
                if (cmd.action === "import") controller.abort();
                return result;
            },
            controller.signal,
        ),
        /abort/i,
    );
    assert.deepEqual(await send({ action: "migration" }), { version: 0, unreadable: 0 });
    assert.deepEqual(await migrateRecordingDrafts(storage, "owner", send, signal), { version: 1, unreadable: 0 });
    assert.deepEqual(imported, [first.id, second.id]);
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { before } from "node:test";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { build } from "vite";
import { electronFixture } from "../support/electron-fixture.ts";

let preparedDirectory: string;

/**
 * The fixture compilation uses a file-level budget and cleans up artifacts even if preparation fails. Window tests
 * copy the compiled files into an independent profile, and each case is responsible for cancelling and reclaiming
 * its window.
 */
before(
    async (t) => {
        const fixture = electronFixture(t, "/tmp/vq-tables-build-");
        const output = await fixture.directory;
        for (const [entry, name] of [
            ["src/preload/index.ts", "preload"],
            ["tests/native/local-pages-app.ts", "fixture"],
        ] as const) {
            await fixture.prepare(() =>
                build({
                    configFile: false,
                    logLevel: "silent",
                    build: {
                        target: "node24",
                        outDir: output,
                        emptyOutDir: false,
                        lib: { entry: resolve(entry), formats: ["cjs"], fileName: () => name + ".cjs" },
                        rollupOptions: { external: [/^node:/, "electron"] },
                    },
                }),
            );
        }
        await fixture.prepare(() =>
            build({
                configFile: false,
                logLevel: "silent",
                esbuild: { jsx: "automatic" },
                define: { "process.env.NODE_ENV": JSON.stringify("production") },
                build: {
                    outDir: output,
                    emptyOutDir: false,
                    rollupOptions: { output: { inlineDynamicImports: true } },
                    lib: {
                        entry: resolve("tests/native/choice-expiry.tsx"),
                        formats: ["iife"],
                        name: "choiceExpiry",
                        fileName: () => "expiry.js",
                    },
                },
            }),
        );
        preparedDirectory = output;
    },
    { timeout: 240_000 },
);

/**
 * Real Electron and the production isolated preload transfer only the current page, and cross-space, stale-revision
 * and unauthorized cloud calls are all rejected in the main process.
 */
test("Electron local-table IPC pages a preview without cloud transport", { timeout: 90000 }, async (t) => {
    const fixture = electronFixture(t, "/tmp/vq-tables-");
    const profile = await fixture.directory;
    await fixture.prepare(() => cp(preparedDirectory, profile, { recursive: true }));
    const app = await fixture.launch(() =>
        _electron.launch({
            executablePath: process.env.VERIQ_TEST_ELECTRON ?? String(electronPath),
            args: [join(profile, "fixture.cjs"), profile],
            chromiumSandbox: true,
        }),
    );
    const page = await app.firstWindow();
    const external: string[] = [];
    page.on("request", (request) => {
        if (/^https?:/.test(request.url())) external.push(request.url());
    });
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const editor = await page.evaluate(async (workspaceId) => {
        const payload = {
            fields: {},
            variables: Object.fromEntries(Array.from({ length: 56 }, (_, i) => ["a" + i, "string"])),
            steps: [
                { id: "first", observers: [{ kind: "newPage", pageKey: "receipt" }] },
                { id: "second", observers: [{ id: "save" }] },
            ],
        };
        const context = (await window.veriq.localTable({
            workspaceId,
            action: "create",
            kind: "EDITOR_CHOICES",
            rows: [{ id: "editor", value: payload }],
        })) as { id: string; revision: number };
        const [binding, request, before, after] = await Promise.all(
            [
                { choiceField: "bindings", page: 3 },
                { choiceField: "requests", stepIndex: 1, exactChoice: "request:save" },
                { choiceField: "pages", stepIndex: 0, exactChoice: "receipt" },
                { choiceField: "pages", stepIndex: 1, exactChoice: "receipt" },
            ].map(
                (query) =>
                    window.veriq.localTable({
                        workspaceId,
                        id: context.id,
                        revision: context.revision,
                        action: "query",
                        query: { ...query, size: 25 } as Extract<
                            Parameters<typeof window.veriq.localTable>[0],
                            { action: "query" }
                        >["query"],
                    }) as Promise<{ total: number; items: { value: string }[] }>,
            ),
        );
        const parameters = Object.fromEntries(Array.from({ length: 56 }, (_, i) => ["param" + i, "string"]));
        const declarations = (await window.veriq.localTable({
            workspaceId,
            action: "create",
            kind: "EDITOR_CHOICES",
            rows: [{ id: "editor", value: { parameters } }],
        })) as { id: string; revision: number };
        const selected = (await window.veriq.localTable({
            workspaceId,
            action: "query",
            id: declarations.id,
            revision: declarations.revision,
            query: { choiceField: "parameters", exactChoice: "param55", size: 1 },
        })) as { items: { value: string }[] };
        if (selected.items[0]?.value !== "param55") throw Error("Parameter exact lookup failed");
        await window.veriq.localTable({ workspaceId, action: "close", id: declarations.id });
        let invalid = "";
        try {
            await window.veriq.localTable({
                workspaceId,
                id: context.id,
                revision: context.revision,
                action: "query",
                query: { choiceField: "pages", stepIndex: 2 },
            });
        } catch (error) {
            invalid = String(error);
        }
        if (!invalid.includes("INVALID_FILTER")) throw new Error("Invalid editor step accepted");
        await window.veriq.localTable({ workspaceId, action: "close", id: context.id });
        if (!binding || !request || !before || !after) throw new Error("Missing editor choice page");
        return [binding.total, binding.items[0]?.value, request.items[0]?.value, before.total, after.total];
    }, workspaceId);
    assert.deepEqual(editor, [56, "{{vars.a50}}", "request:save", 0, 1]);
    const fieldPage = await page.evaluate(async (workspaceId) => {
        const declared = Array.from({ length: 31 }, (_, i) => "col_" + i);
        const keys = [...declared, ...Array.from({ length: 32 }, (_, i) => "extra_" + i), "Odd.字段"];
        const source = (await window.veriq.localTable({
            workspaceId,
            action: "create",
            kind: "V1_UNDECLARED_FIELDS",
            rows: [{ id: "source", value: { declared, keys } }],
        })) as { id: string; revision: number };
        const pages = await Promise.all(
            [{ page: 2 }, { q: "odd." }, { q: "col_30" }].map(
                (query) =>
                    window.veriq.localTable({
                        workspaceId,
                        action: "query",
                        id: source.id,
                        revision: source.revision,
                        query,
                    }) as Promise<{ total: number; size: number; items: { id: string; value: { name: string } }[] }>,
            ),
        );
        await window.veriq.localTable({ workspaceId, action: "close", id: source.id });
        const [second, match, known] = pages;
        if (!second || !match || !known) throw new Error("Missing field lookup result");
        return { second, match, known };
    }, workspaceId);
    assert.equal(fieldPage.second.total, 33);
    assert.equal(fieldPage.second.size, 25);
    assert.deepEqual(
        fieldPage.second.items.map((row) => row.value.name),
        [...Array.from({ length: 7 }, (_, i) => "extra_" + (25 + i)), "Odd.字段"],
    );
    assert.deepEqual(fieldPage.match.items, [
        { id: createHash("sha256").update("Odd.字段").digest("hex"), value: { name: "Odd.字段" } },
    ]);
    assert.equal(fieldPage.known.total, 0);
    const meta = (await page.evaluate(
        (workspaceId) =>
            window.veriq.localTable({
                workspaceId,
                action: "create",
                kind: "MESSAGE_TABLE",
                rows: new TextEncoder().encode(
                    JSON.stringify(
                        Array.from({ length: 88 }, (_, i) => ({
                            id: String(i),
                            value: { cells: [{ text: i % 2 ? "匹配&" : "other" }] },
                        })),
                    ),
                ),
            }),
        workspaceId,
    )) as { id: string; revision: number };
    const request = {
        workspaceId,
        id: meta.id,
        revision: meta.revision,
        action: "query" as const,
        query: { q: "匹配&", page: 4, size: 10 },
    };
    const result = (await page.evaluate((cmd) => window.veriq.localTable(cmd), request)) as {
        total: number;
        items: { id: string }[];
    };
    assert.equal(result.total, 44);
    assert.deepEqual(
        result.items.map((row) => row.id),
        Array.from({ length: 10 }, (_, i) => String(61 + i * 2)),
    );
    await assert.rejects(
        page.evaluate((cmd) => window.veriq.localTable({ ...cmd, query: { size: 101 } }), request),
        /INVALID_PAGE/,
    );
    await assert.rejects(
        page.evaluate((cmd) => window.veriq.localTable({ ...cmd, revision: 2 }), request),
        /STALE_TABLE_QUERY/,
    );
    await assert.rejects(
        page.evaluate((cmd) => window.veriq.localTable({ ...cmd, workspaceId: "foreign" }), request),
        /SCOPE_MISMATCH/,
    );
    await page.evaluate(
        ({ workspaceId, id }) => window.veriq.localTable({ workspaceId, id, action: "close" }),
        request,
    );
    await assert.rejects(
        page.evaluate((cmd) => window.veriq.localTable(cmd), request),
        /NOT_FOUND/,
    );
    const largePage = (await page.evaluate(async (workspaceId) => {
        const body = new TextEncoder().encode(
            JSON.stringify([
                { id: "first", value: { cells: [{ text: "多".repeat(750000) }] } },
                { id: "last", value: { cells: [{ text: "target" }] } },
            ]),
        );
        const created = (await window.veriq.localTable({
            workspaceId,
            action: "create",
            kind: "MESSAGE_TABLE",
            rows: body,
        })) as { id: string; revision: number };
        const args = { workspaceId, id: created.id, revision: created.revision };
        const corrupted = body.slice();
        corrupted[corrupted.length - 1] = 0;
        const rejection = await window.veriq.localTable({ ...args, action: "replace", rows: corrupted }).then(
            () => "accepted",
            (error: Error) => error.message,
        );
        const page = await window.veriq.localTable({ ...args, action: "query", query: { page: 2, size: 1 } });
        await window.veriq.localTable({ workspaceId, action: "close", id: created.id });
        return { page, rejection };
    }, workspaceId)) as { page: { total: number; items: { id: string }[] }; rejection: string };
    assert.match(largePage.rejection, /INVALID_TABLE_ROWS/);
    assert.equal(largePage.page.total, 2);
    assert.equal(largePage.page.items[0]?.id, "last");
    const old = await page.evaluate(async (workspaceId) => {
        const ctx = (await window.veriq.localTable({
            workspaceId,
            action: "create",
            kind: "MESSAGE_TABLE",
            rows: [],
        })) as { id: string };
        await window.veriq.local({ operation: "select", workspaceId: "22222222-2222-4222-8222-222222222222" });
        await window.veriq.local({ operation: "select", workspaceId });
        return ctx.id;
    }, workspaceId);
    await assert.rejects(
        page.evaluate((cmd) => window.veriq.localTable(cmd), { ...request, id: old }),
        /NOT_FOUND/,
    );
    const catalog = await page.evaluate(async (workspaceId) => {
        const scope = { workspaceId, owner: "fixture" },
            id = crypto.randomUUID();
        const draft = {
            id,
            title: "旧草稿 Imported",
            steps: [],
            prepare: [],
            SUCCESS: [],
            FAILURE: [],
            CANCELLED: [],
            roleKey: "",
            kind: "READ" as const,
            environmentVersionId: "",
            catalogVersionId: "",
            datasetVersionId: "",
            annotations: [],
            proposals: [],
            datasetBindings: {},
            dataRowKeys: [],
        };
        await window.veriq.recordingDraft({ ...scope, action: "import", draft });
        await window.veriq.recordingDraft({ ...scope, action: "complete", version: 1 });
        const result = await window.veriq.recordingDraft({ ...scope, action: "page", query: { q: "旧草稿" } });
        const exact = (await window.veriq.recordingDraft({ ...scope, action: "get", id })) as { title: string };
        return { result, exact: exact.title };
    }, workspaceId);
    assert.equal((catalog.result as { total: number }).total, 1);
    assert.equal(catalog.exact, "旧草稿 Imported");
    await page.addScriptTag({ path: join(profile, "expiry.js") });
    await page.evaluate((id) => Reflect.get(window, "choiceExpiry").open(id), workspaceId);
    await page.waitForFunction(() => document.querySelector("output")?.textContent === "{{vars.needle00}}", undefined, {
        timeout: 5000,
    });
    // The shared picker requests ten choices per page. Direct IPC without a size still defaults to 25.
    await page.getByRole("button", { name: "Page two" }).click();
    await page.waitForFunction(() => document.querySelector("output")?.textContent === "{{vars.needle10}}", undefined, {
        timeout: 5000,
    });
    const oldReader = await page.locator("output").getAttribute("data-reader");
    assert.ok(oldReader);
    await app.evaluate(() => Reflect.get(globalThis, "expireLocalTables")());
    await page.getByRole("button", { name: "Read again" }).click();
    const retry = page.getByRole("button", { name: "重试 / Retry" });
    await retry.click();
    await page.waitForFunction(
        (old) => {
            const status = document.querySelector("output");
            return (
                status?.dataset.reader !== old &&
                status?.dataset.page === "2" &&
                status?.textContent === "{{vars.needle10}}"
            );
        },
        oldReader,
        { timeout: 5000 },
    );
    await assert.rejects(
        page.evaluate(
            ({ id, workspaceId }) =>
                window.veriq.localTable({
                    workspaceId,
                    id,
                    revision: 1,
                    action: "choices",
                    selector: { field: "bindings" },
                    query: {},
                }),
            {
                id: oldReader,
                workspaceId,
            },
        ),
        /NOT_FOUND/,
    );
    await page.evaluate((id) => Reflect.get(window, "choiceExpiry").openBinding(id), workspaceId);
    const column = page.getByTestId("recording-bind-column");
    await column.selectOption("label", { timeout: 5000 });
    await app.evaluate(() => Reflect.get(globalThis, "expireLocalTables")());
    const apply = page.getByTestId("recording-bind-apply");
    await apply.click();
    await page.getByText(/Column choices reloaded/).waitFor({ timeout: 5000 });
    assert.equal(await column.inputValue(), "label");
    assert.equal(await page.getByTestId("bound-choice").textContent(), "");
    await apply.click();
    await page.getByTestId("bound-choice").getByText("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/label").waitFor();
    const checks = await app.evaluate(() => Reflect.get(globalThis, "bindingChecks"));
    assert.equal(checks.length, 2);
    assert.notEqual(checks[0].id, checks[1].id);
    assert.deepEqual(
        checks.map((entry: { accepted: boolean }) => entry.accepted),
        [false, true],
    );
    await page.evaluate((id) => Reflect.get(window, "choiceExpiry").openCloudReceipt(id), workspaceId);
    const inspectReceipt = () => app.evaluate(() => Reflect.get(globalThis, "cloudReceipt"));
    await expectReceipt("created");
    await page.getByRole("button", { name: "Close cloud table" }).click();
    await app.evaluate(() => Reflect.get(globalThis, "releaseCloudReceipt")());
    await expectReceipt("closed");
    async function expectReceipt(value: string) {
        for (let i = 0; i < 50; i++) {
            if ((await inspectReceipt()).includes(value)) return;
            await new Promise((resolve) => setTimeout(resolve, 60));
        }
        assert.fail("Missing cloud table receipt: " + value);
    }
    assert.deepEqual(external, []);
});

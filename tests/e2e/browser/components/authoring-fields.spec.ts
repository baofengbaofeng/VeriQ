import { inspectSchemas, inspectStep, schemaStates, stepStates } from "../polish/drill-down";
import { inspectFieldFrames, inspectGeometry } from "../polish/geometry";
import { identityFixture } from "../support/control-session";
import { expect, test, type Page, type Locator } from "../../support/interactive-test";
import { resourcePages } from "../../../../apps/web/src/features/resources/resource-routes";
import { serveFormPages } from "../support/form-pages";
import { captureUploads } from "../support/attachment-uploads";

const ws = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";
const version = "00000000-0000-4000-8000-000000000003";
const base = "/api/v1/workspaces/" + ws;
const nested = { records: [{ a: [{ name: "Ada" }] }] };
const steps = [
    { id: "request", action: "apiRequest", method: "POST", path: "/orders", body: nested },
    { id: "open", action: "goto", path: "/" },
];
const documents = {
    SUITE: { cases: [{ versionId: version, browsers: ["chromium"], roleKeys: ["reader"] }] },
    FIXTURE: {
        prepare: { method: "POST", path: "/prepare" },
        query: { method: "GET", path: "/query" },
        cleanup: { method: "POST", path: "/cleanup" },
        ttlSeconds: 3600,
        inputSchema: {
            type: "object",
            properties: { address: { type: "object", properties: { city: { type: "string" } } } },
            required: ["address"],
        },
        outputSchema: { type: "array", items: { type: "array", items: { type: "integer" } } },
    },
    FLOW: { steps },
    CASE: {
        steps,
        caseKey: "demo",
        title: "Order",
        roleKey: "reader",
        kind: "READ",
        catalogVersionId: version,
        fixtureVersionId: id,
        fixtureInput: { payload: nested },
    },
    ASSERTION: {
        assertions: [
            {
                id: "check",
                type: "responseSchema",
                operator: "matchesSchema",
                severity: "BLOCK",
                expectedSource: "contract",
                source: "response:result",
                expected: { type: "object", properties: { name: { type: "string" } } },
            },
        ],
    },
    ENVIRONMENT: {
        baseURL: "https://example.org",
        apiBaseURL: "https://example.org",
        locale: "en",
        timezone: "UTC",
        allowedOrigins: ["https://example.org"],
        roles: [{ roleKey: "reader", authAdapterVersionId: version, secretRef: "reader", secretVersionId: version }],
    },
};
type Kind = keyof typeof documents;
const dataset = {
    schemaVersion: "2.0",
    shape: "TABLE",
    fields: {
        amount: { type: "number", required: true, nullable: false },
        approved: { type: "boolean", required: true, nullable: false },
        note: { type: "string", required: true, nullable: false },
    },
    source: { kind: "STATIC", rows: [{ key: "row_1", values: { amount: 12, approved: true, note: "Example" } }] },
};
async function openEditor(page: Page, kind: Kind | "DATASET", zh = false, archived = false) {
    await page.addInitScript((chinese) => {
        localStorage.setItem("veriq.language", chinese ? "zh" : "en");
        localStorage.setItem("veriq.theme", chinese ? "dark" : "light");
    }, zh);
    const workspace = { id: ws, key: "authoring", name: "Design", role: "OWNER", archived };
    const resource = { id, workspaceId: ws, name: "Order", key: "order", kind, status: "DRAFT", latestVersionId: null };
    const content = {
        kind,
        document: kind === "DATASET" ? dataset : { schemaVersion: "1.0", ...documents[kind] },
    };
    const user = { id: "owner", email: "owner@example.test", displayName: "Owner", systemAdmin: false };
    const writes: unknown[] = [];
    const lookups: URLSearchParams[] = [];
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/api/v1/**", async (route) => {
        const req = route.request(),
            url = new URL(req.url()),
            path = url.pathname;
        const reply = (data: unknown) => route.fulfill({ json: data });
        const list = (items: unknown[]) =>
            reply({ items, page: 1, size: 10, total: items.length, totalPages: items.length ? 1 : 0 });
        if (path.endsWith("/setup")) return reply({ initialized: true });
        if (path.endsWith("/me")) return reply(identityFixture(user));
        if (path.endsWith("/workspaces")) return list([{ ...workspace, workspaceId: workspace.id }]);
        if (path === base) return reply({ ...workspace, workspaceId: workspace.id });
        if (path.endsWith("/notifications")) return reply({ items: [], unreadCount: 0 });
        if (path.endsWith("/resources/" + id)) return reply(resource);
        if (path.endsWith("/draft")) {
            if (req.method() === "PUT") writes.push(req.postDataJSON().content.document);
            return reply({ resourceId: id, revision: 1, documentHash: "a".repeat(64), content });
        }
        if (path.endsWith("/credentials") || path.endsWith("/auth-adapters")) {
            lookups.push(url.searchParams);
            if (path.endsWith("/auth-adapters"))
                return list([{ versionId: version, configuration: { kind: "HTTP_SESSION", identityPath: "/me" } }]);
            if (url.searchParams.has("distinctRef")) return list([{ secretRef: "reader" }, { secretRef: "writer" }]);
            return list([{ secretRef: url.searchParams.get("secretRef"), versionId: version }]);
        }
        if (path.includes("resource-version-options/"))
            return reply(
                path.endsWith(id)
                    ? { id, kind: "FIXTURE", resourceName: "Prepare", versionNo: 1 }
                    : {
                          id: version,
                          kind: kind === "SUITE" ? "CASE" : "ELEMENT_CATALOG",
                          resourceName: kind === "SUITE" ? "Checkout" : "Shop",
                          versionNo: 1,
                      },
            );
        if (path.endsWith("/table-queries"))
            return reply({ id: "editor", revision: 1, expiresAt: "2099-01-01T00:00:00Z" });
        return list([]);
    });
    await serveFormPages(
        page,
        undefined,
        kind === "DATASET" ? { resourceId: id, revision: 1, rows: dataset.source.rows } : undefined,
    );
    await page.goto(resourcePages[kind].path + "/" + id + "?workspaceId=" + ws);
    await expect(page.locator(".vq-scroll-tabs > button")).toHaveCount(kind === "DATASET" ? 5 : 4);
    await expect(page.locator(".vq-editor-fields").first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
    return { writes, lookups, errors };
}

test("long form rows move by keyboard and retain focus across pages", async ({ page }) => {
    // Keep the standalone fixture independent of the authenticated console. A live
    // 401 on an unrelated request would invalidate its pending row projections.
    await page.context().route("**/{api,internal}/**", (route) => route.abort());
    let revision = 0;
    await page.route("**/api/v1/workspaces/bindings/table-queries**", (route) => {
        const request = route.request();
        if (request.method() === "DELETE") return route.fulfill({ status: 204 });
        if (request.method() === "GET") {
            const params = new URL(request.url()).searchParams;
            const page = Number(params.get("page") ?? 1);
            const size = Number(params.get("size") ?? 25);
            return route.fulfill({ json: { items: [], page, size, total: 0, totalPages: 0, revision } });
        }
        return route.fulfill({ json: { id: "choice", revision: ++revision, expiresAt: "2099-01-01T00:00:00Z" } });
    });
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?binding-race&scope&large");
    const steps = page.getByRole("region", { name: "Steps", exact: true });
    const rows = steps.locator(":scope > .vq-item");
    const ids = steps.getByRole("textbox", { name: "Step ID", exact: true });
    const handle = (i: number) => rows.nth(i).getByRole("button", { name: "Drag to reorder" }).first();
    await expect(ids).toHaveCount(10);
    await expect(rows.first().getByRole("button", { name: "Move row 1 up" }).first()).toBeDisabled();
    await rows.last().getByRole("button", { name: "Move row 10 down" }).click();
    await expect(ids.first()).toHaveValue("extra7");
    await expect(handle(0)).toBeFocused();
    await rows.first().getByRole("button", { name: "Move row 11 up" }).click();
    await expect(ids.last()).toHaveValue("extra7");
    await expect(handle(9)).toBeFocused();
    await steps.getByRole("searchbox", { name: "Steps", exact: true }).fill("scoped-");
    await expect(ids).toHaveCount(2);
    for (const key of ["Escape", "Space"]) {
        await handle(0).press("Space");
        await expect(handle(0)).toHaveAttribute("aria-pressed", "true");
        await page.keyboard.press("ArrowDown");
        await expect(rows.nth(1)).toHaveClass(/vq-drop/);
        await page.keyboard.press(key);
        const destination = key === "Escape" ? 0 : 1;
        await expect(ids.nth(destination)).toHaveValue("scoped-previous");
        await expect(handle(destination)).toBeFocused();
        await expect(handle(destination)).toBeInViewport();
    }
    await checkRapidRowKeys(handle(1), rows);
});

test("dataset row controls and the first line of the note share a center", async ({ page }) => {
    const { writes, errors } = await openEditor(page, "DATASET");
    const row = page.locator(".vq-dataset-record-table tbody tr").first();
    await expect(row.getByRole("spinbutton", { name: "amount" })).toHaveValue("12");
    const approved = row.getByRole("combobox", { name: "approved" });
    await expect(approved).toContainText("True");
    const note = row.getByRole("textbox", { name: "note" });
    await expect(note).toHaveValue("Example");
    const centers = await row.locator('input:not([type="hidden"]),textarea,[role="combobox"]').evaluateAll((controls) =>
        controls.map((c) => {
            const b = c.getBoundingClientRect();
            if (c instanceof HTMLTextAreaElement) {
                const style = getComputedStyle(c);
                return (
                    b.y +
                    parseFloat(style.borderTopWidth) +
                    parseFloat(style.paddingTop) +
                    parseFloat(style.lineHeight) / 2
                );
            }
            return b.y + b.height / 2;
        }),
    );
    expect(centers).toHaveLength(4);
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
    expect(writes).toEqual([]);
    await approved.click();
    await page.getByRole("option", { name: "False", exact: true }).click();
    await expect(approved).toContainText("False");
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect.poll(() => writes).toMatchObject([{ source: { rows: [{ values: { approved: false } }] } }]);
    expect(errors).toEqual([]);
});
for (const kind of ["FLOW", "CASE"] as const) {
    test(kind + " step library keeps references and version selection in one picker", async ({ page }) => {
        const zh = kind === "FLOW";
        const { writes, errors } = await openEditor(page, kind, zh);
        const latest = {
            id: crypto.randomUUID(),
            name: "notes.txt",
            source: "LIBRARY",
            type: "text",
            version: 2,
            references: 1,
            sizeBytes: 5,
            uploader: "Owner",
            createdAt: "2026-07-01T10:00:00Z",
        };
        const older = { ...latest, id: crypto.randomUUID(), version: 1, name: "original.txt" };
        const runId = crypto.randomUUID();
        const library = `**${base}/attachment-library`;
        const rows = (items: unknown[]) => ({
            items,
            page: 1,
            size: 10,
            total: items.length,
            totalPages: Math.ceil(items.length / 10),
        });
        const firstPage = Array.from({ length: 10 }, (_, index) => ({
            ...latest,
            id: crypto.randomUUID(),
            name: `notes-${index}.txt`,
        }));
        await page.route(`${library}?*`, (route) => {
            const params = new URL(route.request().url()).searchParams;
            expect(params.get("reusable")).toBe("true");
            if (params.get("q") !== "notes") return route.fulfill({ json: rows([]) });
            const current = Number(params.get("page"));
            expect(params.get("size")).toBe("10");
            return route.fulfill({
                json: { ...rows(current === 1 ? firstPage : [latest]), page: current, total: 11, totalPages: 2 },
            });
        });
        let hasVersions = false;
        await page.route(`${library}/${latest.id}/versions?*`, (route) =>
            route.fulfill({ json: rows(hasVersions ? [older] : []) }),
        );
        await page.route(`${library}/${latest.id}/references?*`, (route) =>
            route.fulfill({
                json: rows([
                    { ...older, kind, targetId: id, name: "Order", revision: 2 },
                    { ...latest, kind: "RUN", targetId: runId, name: runId, revision: 0 },
                ]),
            }),
        );
        await page.route(`**${base}/step-files/${older.id}`, (route) =>
            route.fulfill({ json: { ...older, versionId: older.id } }),
        );
        const edit = page.getByRole("button", { name: zh ? "编辑步骤 open" : "Edit step open" });
        await edit.press("Enter");
        const drawer = page.getByRole("dialog", { name: zh ? "步骤配置" : "Step configuration" });
        await drawer.getByRole("combobox", { name: zh ? "动作" : "Action", exact: true }).click();
        await page.getByRole("option", { name: zh ? "上传文件" : "Upload file", exact: true }).click();
        const label = zh ? "从附件库选择" : "Select from library";
        const open = drawer.getByRole("button", { name: label });
        await open.press("Enter");
        const picker = page.getByRole("dialog", { name: label });
        const search = picker.getByRole("searchbox", { name: zh ? "搜索文件名" : "Search filenames" });
        await search.fill("notes");
        await picker.getByRole("button", { name: "2", exact: true }).press("Enter");
        await expect(picker.getByText(latest.name, { exact: true })).toBeVisible();
        const layers = page.locator('[role="dialog"]');
        await expect(layers).toHaveCount(2);
        const refs = picker.getByRole("button", { name: zh ? "引用关系" : "References" });
        await refs.press("Enter");
        const back = page.getByRole("button", { name: zh ? "返回附件列表" : "Back to attachments" });
        await expect(page.getByRole("link", { name: "Order · v2" })).toHaveAttribute("target", "_blank");
        await expect(layers).toHaveCount(2);
        await expect(back).toBeFocused();
        if (process.env.VERIQ_CAPTURE_VARIANTS)
            await page.screenshot({ path: test.info().outputPath("picker-references.png") });
        const run = page.getByRole("link", { name: runId.slice(-12) });
        await expect(run).toHaveAttribute("href", `/reports?workspaceId=${ws}&runId=${runId}`);
        await expect(run.locator("[tabindex]")).toHaveCount(0);
        await run.focus();
        await expect(page.getByRole("tooltip")).toHaveText(runId);
        await back.press("Enter");
        await expect(refs).toBeFocused();
        await expect(search).toHaveValue("notes");
        await expect(picker.getByText(latest.name, { exact: true })).toBeVisible();
        const history = picker.getByRole("button", { name: zh ? "版本历史" : "Version history" });
        await history.press("Enter");
        const versions = page.getByRole("table", { name: zh ? "版本历史" : "Version history" });
        await expect(versions.getByRole("cell", { name: zh ? "暂无数据" : "No data", exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(history).toBeFocused();
        hasVersions = true;
        await history.press("Enter");
        await expect(layers).toHaveCount(2);
        const row = page.getByRole("row").filter({ hasText: "original.txt" });
        await row.getByRole("button", { name: zh ? "使用此版本" : "Use this version" }).press("Enter");
        await expect(drawer).toContainText("original.txt");
        await expect(open).toBeFocused();
        await expect(layers).toHaveCount(1);
        await page.route(`${library}/${older.id}/content`, (route) =>
            route.fulfill({ contentType: "text/plain", body: "Selected revision one" }),
        );
        const preview = drawer.getByRole("button", { name: zh ? "附件预览" : "Attachment preview" });
        await preview.press("Enter");
        const viewer = page.getByRole("dialog", { name: older.name, exact: true });
        await expect(viewer).toContainText("Selected revision one");
        await viewer.getByRole("button", { name: zh ? "最大化" : "Maximize", exact: true }).click();
        await expect(viewer).toHaveAttribute("data-full", "true");
        await viewer.getByRole("button", { name: zh ? "还原" : "Restore", exact: true }).press("Enter");
        await expect(viewer).toHaveAttribute("data-full", "false");
        await expect(viewer).toContainText("Selected revision one");
        await page.keyboard.press("Escape");
        await expect(viewer).toBeHidden();
        await expect(preview).toBeFocused();
        await expect(drawer).toContainText(older.name);
        await drawer.getByRole("button", { name: zh ? "取消" : "Cancel", exact: true }).press("Enter");
        await expect(edit).toBeFocused();
        await edit.press("Enter");
        await expect(drawer.getByRole("textbox", { name: zh ? "相对路径" : "Origin-relative path" })).toHaveValue("/");
        await expect(drawer).not.toContainText(older.name);
        await expect(preview).toHaveCount(0);
        await page.keyboard.press("Escape");
        await expect(edit).toBeFocused();
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
    });

    test(kind + " step uploads use the shared drawer file list", async ({ page }) => {
        const { writes, errors } = await openEditor(page, kind);
        const uploads = await captureUploads(page, "STEP_FILE", ws);
        await page.route(`**${base}/step-files`, (route) => {
            const file = route.request().postDataJSON();
            expect(file).toMatchObject(uploads[uploads.length - 1]);
            return route.fulfill({ json: { ...file, versionId: file.uploadId, sizeBytes: 5 } });
        });
        await page.getByRole("button", { name: "Edit step open" }).click();
        const drawer = page.getByRole("dialog", { name: "Step configuration" });
        await drawer.getByRole("combobox", { name: "Action", exact: true }).click();
        await page.getByRole("option", { name: "Upload file", exact: true }).click();
        const files = drawer.locator('input[type="file"]');
        const names = ["first.txt", "second.txt"];
        await files.setInputFiles(
            names.map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from("Notes") })),
        );
        const list = drawer.getByRole("list", { name: "Selected files" });
        await expect(list.getByRole("listitem")).toHaveText(names);
        await expect(list).toHaveCSS("list-style-type", "none");
        await expect(list).toHaveCSS("border-width", "1px");
        await expect(list.getByRole("listitem").last()).toHaveCSS("border-top-width", "1px");
        await expect(list.getByRole("button", { name: "Attachment preview" })).toHaveCount(2);
        await list.scrollIntoViewIfNeeded();
        await expect(list).toBeInViewport({ ratio: 1 });
        await list.getByRole("button", { name: "Remove row 1" }).click();
        await expect(list.getByRole("listitem")).toHaveText(["second.txt"]);
        await list.getByRole("button", { name: "Remove row 1" }).click();
        await expect(list).toHaveCount(0);
        expect(uploads).toHaveLength(2);
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
    });

    test(kind + " draft rows and nested step forms align without writing the draft", async ({ page }) => {
        const { writes, errors } = await openEditor(page, kind, kind === "FLOW");
        const visited: string[] = [];
        await page.evaluate(() => document.fonts.ready.then(() => true));
        expect(await page.evaluate(inspectGeometry)).toEqual([]);
        await inspectStep(page, async (state, open) => {
            await open();
            visited.push(state);
            expect.soft(await page.locator("html").evaluate(inspectFieldFrames), state).toEqual([]);
            expect.soft(await page.evaluate(inspectGeometry), state).toEqual([]);
            if (state === "observer") {
                const tables = page.locator(".vq-case-step-item-form .vq-fixture-member-table");
                await expect(tables).toHaveCount(2);
                for (const table of await tables.all()) {
                    const [name, type, value] = await table
                        .locator("tfoot tr")
                        .evaluate((row) => Array.from(row.children, (c) => c.getBoundingClientRect().width));
                    expect(name).toBeGreaterThan(type);
                    expect(value).toBeGreaterThan(name);
                    const entry = table.locator("tfoot .vq-fixture-member-entry");
                    const action = entry.locator(":scope > button");
                    const toggle = entry.locator(".vq-workspace-picker > button");
                    await expect(action).toHaveCSS("width", "32px");
                    const arrowEnd = await toggle.evaluate((el) => el.getBoundingClientRect().right);
                    expect(await action.evaluate((el) => el.getBoundingClientRect().left)).toBeGreaterThanOrEqual(
                        arrowEnd,
                    );
                    await table.locator("tfoot th input").fill("reference");
                    await entry.locator("input").fill("order-1");
                    await entry.locator("input").press("Tab");
                    await action.click();
                    const saved = table.locator("tbody tr").filter({ hasText: "reference" });
                    await expect(saved).toHaveCount(1);
                    expect(await page.evaluate(inspectGeometry)).toEqual([]);
                    await saved.locator(".vq-fixture-member-entry > button").click();
                    await expect(saved).toHaveCount(0);
                }
            }
        });
        expect(visited.sort()).toEqual([...stepStates].sort());
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
    });
    test(kind + " step JSON stays bounded and saves the parsed value", async ({ page }) => {
        const { writes, errors } = await openEditor(page, kind);
        await page.getByRole("button", { name: "Move step request", exact: true }).press("ArrowDown");
        await expect(page.locator(".vq-case-steps .vq-suite-node").last()).toContainText("request");
        await page.getByRole("button", { name: "Edit step request" }).click();
        const editor = page.locator(".vq-case-step-form");
        const group = editor.locator('[data-resource-field="step.body"]');
        const row = group.locator("tbody tr").first();
        await row.getByRole("combobox").click();
        await expect(page.getByRole("option")).toHaveText(["String", "Number", "Boolean", "Null", "JSON"]);
        await page.keyboard.press("Escape");
        const input = row.locator("input[data-resource-inline-json]");
        await input.fill("[");
        await editor.getByRole("button", { name: "Save", exact: true }).click();
        await expect(input).toHaveAttribute("aria-invalid", "true");
        expect(
            await editor.locator(".vq-case-step-content").evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(1);
        await input.fill('[{"new":[1,2]}]');
        await editor.getByRole("button", { name: "Save", exact: true }).click();
        await expect(editor).toBeHidden();
        await page.getByRole("button", { name: "Save draft", exact: true }).click();
        await expect.poll(() => writes.length).toBe(1);
        expect(writes[0]).toMatchObject({
            steps: [{ id: "open" }, { id: "request", body: { records: [{ new: [1, 2] }] } }],
        });
        expect(errors).toEqual([]);
    });
}

test("fixture cleanup aligns with preparation and schemas stack at full width", async ({ page }) => {
    await openEditor(page, "FIXTURE");
    const [prepare, query, cleanup, method, ttl] = await Promise.all(
        ["prepare.path", "query.path", "cleanup.path", "cleanup.method", "ttlSeconds"].map((name) =>
            page
                .locator(`[data-resource-field="content.document.${name}"] .vq-field`)
                .evaluate((node) => node.getBoundingClientRect().toJSON()),
        ),
    );
    expect(cleanup.top).toBeGreaterThan(prepare.top);
    expect(cleanup.left).toBeCloseTo(prepare.left, 0);
    expect(cleanup.width).toBeCloseTo(prepare.width, 0);
    expect(method.left).toBeCloseTo(query.left, 0);
    expect(method.width).toBeCloseTo(ttl.width, 0);
    expect(ttl.right).toBeCloseTo(query.right, 0);
    expect([method.top, ttl.top]).toEqual([cleanup.top, cleanup.top]);
    for (const width of [1280, 1920]) {
        await page.setViewportSize({ width, height: 900 });
        const [endpoints, input, output] = await page
            .locator(".vq-fixture-form > .vq-section")
            .evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().toJSON()));
        expect(input.top).toBeGreaterThan(endpoints.bottom);
        expect(output.top).toBeGreaterThan(input.bottom);
        for (const card of [input, output]) {
            expect(card.left).toBeCloseTo(endpoints.left, 0);
            expect(card.right).toBeCloseTo(endpoints.right, 0);
        }
    }
});

test("fixture schema cards keep equal widths and size their heights independently", async ({ page }) => {
    const { writes } = await openEditor(page, "FIXTURE");
    const bars = page.locator(".vq-schema-tools");
    const selectRoot = async (index: number, name: string) => {
        await bars.nth(index).getByRole("combobox", { name: "Root type" }).click();
        await page.getByRole("option", { name, exact: true }).click();
    };
    const measure = () =>
        bars.evaluateAll((nodes) =>
            nodes.map((bar) => {
                const card = bar.closest("section")?.getBoundingClientRect();
                const root = bar.querySelector('[role="combobox"]')?.getBoundingClientRect();
                if (!card || !root) throw new Error("Missing schema card or root type");
                return {
                    top: card.top,
                    width: card.width,
                    height: card.height,
                    bottomGap: card.bottom - bar.getBoundingClientRect().bottom,
                    rootRight: root.right,
                };
            }),
        );
    await selectRoot(1, "Number");
    const [object, number] = await measure();
    expect(number.top).toBeGreaterThan(object.top + object.height);
    expect(number.width).toBeCloseTo(object.width, 0);
    expect(number.height).toBeLessThan(object.height);
    expect(number.bottomGap).toBeLessThanOrEqual(18);
    const pathRight = await page
        .locator('[data-resource-field="content.document.prepare.path"] input')
        .evaluate((node) => node.getBoundingClientRect().right);
    expect(number.rootRight).toBeCloseTo(pathRight, 0);
    expect(object.rootRight).toBeCloseTo(pathRight, 0);
    await selectRoot(0, "String");
    const [input, output] = await measure();
    expect(input.width).toBeCloseTo(output.width, 0);
    expect(input.height).toBeCloseTo(number.height, 0);
    await selectRoot(1, "Object");
    const [simple, expanded] = await measure();
    expect(simple.width).toBeCloseTo(expanded.width, 0);
    expect(simple.height).toBeLessThan(expanded.height);
    expect(writes).toHaveLength(0);
});

test("renaming a fixture property keeps the first type click and allows reuse of its previous name", async ({
    page,
}) => {
    const { writes, errors } = await openEditor(page, "FIXTURE");
    const table = page.getByRole("table", { name: "Input schema", exact: true });
    const row = table.locator("tbody tr").first();
    await row.getByRole("textbox").first().fill("customerAddress");
    await row.getByRole("combobox").click();
    await page.getByRole("option", { name: "Boolean", exact: true }).click();
    const footer = table.locator("tfoot");
    await footer.getByRole("textbox").fill("address");
    await footer.getByRole("button", { name: /Add schema property/ }).click();
    await expect(table.locator("tbody tr")).toHaveCount(2);
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({
        inputSchema: {
            required: ["customerAddress"],
            properties: { customerAddress: { type: "boolean" }, address: { type: "string" } },
        },
    });
    expect(errors).toEqual([]);
});

test("version search keeps a single retry inside the open picker", async ({ page }) => {
    await openEditor(page, "FIXTURE");
    let failed = false;
    await page.route("**/resource-version-options?*", (route) => {
        const q = new URL(route.request().url()).searchParams.get("q");
        if (q === "v3" && !failed) {
            failed = true;
            return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Versions unavailable" } });
        }
        const items = [{ id: version, resourceId: id, kind: "FIXTURE", resourceName: "Order", versionNo: 3 }];
        return route.fulfill({ json: { items, page: 1, size: 100, total: 1, totalPages: 1 } });
    });
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    const picker = page.getByRole("combobox", { name: "Base version" });
    const query = "𠮷".repeat(253) + "a";
    const requested = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname.endsWith("/resource-version-options") && url.searchParams.has("q");
    });
    await picker.fill(query + "余");
    expect(new URL((await requested).url()).searchParams.getAll("q")).toEqual([query]);
    await expect(picker).toHaveValue(query);
    await picker.fill("v3");
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toHaveCount(1);
    await retry.click();
    await expect(page.getByRole("option", { name: /v3/ })).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(picker).toBeFocused();
});

test("fixture schema exposes only scalar and JSON children for both roots", async ({ page }) => {
    const { writes } = await openEditor(page, "FIXTURE");
    const inputTable = page.getByRole("table", { name: "Input schema", exact: true });
    for (const hint of ["Use a unique name.", "Use JSON for nesting."]) {
        await expect(inputTable.locator("tbody").getByText(hint, { exact: true })).toHaveCount(0);
        await expect(inputTable.locator("tfoot").getByText(hint, { exact: true })).toBeVisible();
    }
    const tools = page.locator(".vq-schema-tools");
    await expect(tools).toHaveCount(2);
    for (const [index, bar] of (await tools.all()).entries()) {
        const heading = page.locator(".vq-fixture-form .vq-resource-list-heading").nth(index);
        const edit = heading.getByRole("button", { name: "Edit schema", exact: true });
        await expect(edit.locator("svg use")).toHaveAttribute("href", /#braces$/);
        const [titleBox, editBox, barBox] = await Promise.all(
            [heading.getByRole("heading"), edit, bar].map((item) => item.boundingBox()),
        );
        if (!titleBox || !editBox || !barBox) throw new Error("Missing schema header");
        expect(editBox.y + editBox.height / 2).toBeCloseTo(titleBox.y + titleBox.height / 2, 0);
        expect(editBox.x + editBox.width).toBeCloseTo(barBox.x + barBox.width, 0);
        const centers = await bar.locator('[role="combobox"], input[type="checkbox"]').evaluateAll((nodes) =>
            nodes.map((node) => {
                const box = node.getBoundingClientRect();
                return box.y + box.height / 2;
            }),
        );
        expect(centers).toHaveLength(2);
        expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(1);
    }
    for (const group of await page.locator(".vq-schema-definition:has(input[data-resource-inline-json])").all()) {
        await group.getByRole("combobox").click();
        const options = await page.getByRole("option").allTextContents();
        expect(options).toEqual(expect.arrayContaining(["String", "Boolean", "Integer", "JSON"]));
        expect(options).not.toContain("Array");
        expect(options).not.toContain("Object");
        await page.keyboard.press("Escape");
    }
    const inputs = page.locator("input[data-resource-inline-json]");
    await expect(inputs).toHaveCount(2);
    await inputs.first().fill("[]");
    const footer = page.locator(".vq-case-declaration-table tfoot");
    await footer.getByRole("textbox").fill("city");
    await footer.getByRole("button", { name: /Add schema property/ }).click();
    await expect(inputs.first()).toHaveValue("[]");
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(inputs.first()).toHaveAttribute("aria-invalid", "true");
    await expect(inputs.first()).toBeFocused();
    expect(writes).toHaveLength(0);
    await inputs.first().fill('{"type":"array","items":{"type":"string"}}');
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({
        inputSchema: {
            properties: { city: { type: "string" }, address: { type: "array", items: { type: "string" } } },
        },
        outputSchema: documents.FIXTURE.outputSchema,
    });
});

test("empty step and assertion IDs focus the identifier without marking other valid fields", async ({ page }) => {
    const { writes } = await openEditor(page, "CASE");
    await page.getByRole("button", { name: "Edit step request", exact: true }).click();
    const step = page.locator(".vq-case-step-form");
    const key = step.getByRole("textbox", { name: "Step ID", exact: true });
    const path = step.getByRole("textbox", { name: "Origin-relative path", exact: true });
    await path.fill("/orders/new");
    await key.clear();
    await step.getByRole("button", { name: "Save", exact: true }).click();
    await expect(key).toBeFocused();
    await expect(key).toHaveAttribute("aria-invalid", "true");
    await expect(path).not.toHaveAttribute("aria-invalid", "true");
    await key.fill("request");
    await step.getByRole("button", { name: "Create", exact: true }).first().click();
    const assertion = page.locator(".vq-case-step-item-form");
    const identifier = assertion.getByRole("textbox", { name: "Assertion ID", exact: true });
    const target = assertion.getByRole("textbox", { name: "Target", exact: true });
    await target.fill("submit");
    await identifier.clear();
    await assertion.getByRole("button", { name: "Save", exact: true }).click();
    await expect(identifier).toBeFocused();
    await expect(identifier).toHaveAttribute("aria-invalid", "true");
    await expect(target).not.toHaveAttribute("aria-invalid", "true");
    await identifier.fill("submit_visible");
    await assertion.getByRole("button", { name: "Save", exact: true }).click();
    await expect(step.getByRole("button", { name: "Edit submit_visible" })).toBeVisible();
    expect(writes).toEqual([]);
});

test("template assertion keeps invalid JSON in the dialog until corrected", async ({ page }) => {
    const { writes } = await openEditor(page, "ASSERTION");
    await page.getByRole("button", { name: "Edit check" }).click();
    const dialog = page.getByRole("dialog");
    const input = dialog.locator("[data-resource-inline-json]");
    await input.fill("{");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(input).toBeFocused();
    await input.fill('{"name":{"type":"array"}}');
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ assertions: [{ expected: { properties: { name: { type: "array" } } } }] });
});

test("environment credential reference changes clear only the dependent version", async ({ page }) => {
    const { lookups, writes } = await openEditor(page, "ENVIRONMENT");
    await page.getByRole("button", { name: "Edit reader" }).click();
    const dialog = page.getByRole("dialog");
    const adapter = dialog.getByRole("combobox", { name: "Auth adapter version" });
    await adapter.click();
    const adapterOption = page.getByRole("option", { name: /HTTP_SESSION/ });
    await expect(adapterOption.locator(":scope > span")).toHaveText(["HTTP_SESSION", version.slice(-12)]);
    await adapterOption.click();
    await dialog.getByRole("combobox", { name: "Secret reference" }).click();
    await page.getByRole("option", { name: "writer" }).click();
    const picker = dialog.getByRole("combobox", { name: "Credential version" });
    await expect(picker).toHaveValue("");
    await picker.click();
    const credential = page.getByRole("option", { name: version.slice(-12), exact: true });
    await expect(credential).toBeVisible();
    await page.mouse.move(0, 0);
    const optionId = await credential.evaluate((element) => element.id);
    expect(optionId).not.toBe("");
    const resting = await credential.evaluate((element) => getComputedStyle(element).backgroundColor);
    await picker.press("ArrowDown");
    await expect(picker).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveText(`writer · ${version}`);
    await expect(credential.locator("[data-vq-identifier]")).toHaveCSS("font-family", /monospace/);
    const highlighted = await credential.evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(highlighted).not.toBe(resting);
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Credential version", exact: true })).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect(credential).toHaveCSS("background-color", resting);
    await page.keyboard.press("Shift+Tab");
    await expect(picker).toBeFocused();
    await expect(picker).toHaveAttribute("aria-activedescendant", optionId);
    await expect(credential).toHaveCSS("background-color", highlighted);
    await expect(page.getByRole("tooltip")).toHaveText(`writer · ${version}`);
    await page.keyboard.press("Enter");
    await expect(picker).toHaveValue(version.slice(-12));
    await expect(picker).toHaveAttribute("aria-expanded", "false");
    await expect(picker).toHaveCSS("font-family", /monospace/);
    await expect(picker).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(picker).toBeFocused();
    await expect(page.getByRole("tooltip")).toContainText(version);
    await picker.press("ArrowDown");
    await expect(picker).toHaveAttribute("aria-expanded", "true");
    await expect(picker).toHaveAccessibleDescription("Choose an active version of this reference.");
    expect(
        await picker.evaluate((input) =>
            (input.getAttribute("aria-describedby") ?? "")
                .split(/\s+/)
                .filter(Boolean)
                .every((id) => document.getElementById(id)),
        ),
    ).toBe(true);
    await picker.press("Escape");
    await expect(picker).toBeFocused();
    await expect(picker).toHaveAttribute("aria-expanded", "false");
    await expect(picker).not.toHaveAttribute("aria-activedescendant", /.+/);
    await expect(credential).toHaveCount(0);
    await expect(dialog).toBeVisible();
    expect(lookups.some((params) => params.get("secretRef") === "writer" && params.get("revoked") === "false")).toBe(
        true,
    );
    await dialog.getByRole("button", { name: "Save" }).click();
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({
        roles: [{ roleKey: "reader", secretRef: "writer", secretVersionId: version, authAdapterVersionId: version }],
    });
});

for (const kind of Object.keys(documents) as Kind[]) {
    test(kind + " creation validates the key and keeps the name", async ({ page }) => {
        await openEditor(page, kind);
        await page.goto(resourcePages[kind].path + "?workspaceId=" + ws);
        await page.locator(".vq-page-heading button[aria-haspopup=dialog]").click();
        const dialog = page.getByRole("dialog");
        const key = dialog.getByRole("textbox", { name: "Key", exact: true });
        const name = dialog.getByRole("textbox", { name: "Name", exact: true });
        await name.fill("Order");
        await key.fill("bad key");
        await dialog.getByRole("button", { name: "Create resource", exact: true }).click();
        await expect(key).toHaveAttribute("aria-invalid", "true");
        await expect(name).toHaveValue("Order");
        await expect(key).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
        await page.keyboard.press("Shift+Tab");
        await expect(key).toBeFocused();
        await expect(key).not.toHaveAttribute("aria-invalid", "true");
        await key.press("Enter");
        await expect(key).toHaveAttribute("aria-invalid", "true");
        await key.fill("valid_key");
        await expect(key).not.toHaveAttribute("aria-invalid", "true");
        await expect(name).toHaveValue("Order");
    });
    test(kind + " Chinese dark mode with archived workspace", async ({ page }) => {
        const { lookups, writes, errors } = await openEditor(page, kind, true, true);
        if (kind === "SUITE") {
            const suite = page.locator(".vq-suite-cases");
            await expect(suite.getByText("reader", { exact: true })).toBeVisible();
            await expect(suite.getByRole("button")).toHaveCount(0);
        } else {
            await expect(page.locator(".vq-editor-fields").first().getByRole("textbox").first()).toBeDisabled();
        }
        await expect(page.getByRole("button", { name: "保存草稿" })).toHaveCount(0);
        if (kind === "CASE" || kind === "FLOW") {
            const details = page.getByRole("button", { name: "详情", exact: true });
            await expect(details).toHaveCount(steps.length);
            const step = page.getByRole("dialog", { name: "步骤详情" });
            const close = step.locator("form").getByRole("button", { name: "关闭", exact: true });
            for (const [index, value] of steps.entries()) {
                const trigger = details.nth(index);
                await trigger.press("Enter");
                const stepId = step.getByRole("textbox", { name: "步骤 ID" });
                const path = step.getByRole("textbox", { name: "相对路径" });
                await expect(stepId).toHaveValue(value.id);
                await expect(stepId).toBeDisabled();
                await expect(path).toHaveValue(value.path);
                await expect(path).toBeDisabled();
                await expect(step.getByRole("button", { name: "保存", exact: true })).toHaveCount(0);
                if (index === 0) await close.click();
                else {
                    await expect(step).toBeFocused();
                    await page.keyboard.press("Tab");
                    await expect(step.getByRole("button", { name: "关闭", exact: true }).first()).toBeFocused();
                    await page.keyboard.press("Escape");
                }
                await expect(step).toHaveCount(0);
                await expect(trigger).toBeFocused();
            }
            expect(writes).toEqual([]);
            expect(errors).toEqual([]);
        }
        expect(lookups).toHaveLength(0);
    });
}

test("array values use a single JSON input for each nested item", async ({ page }) => {
    const { writes } = await openEditor(page, "FLOW");
    await page.getByRole("button", { name: "Edit step request" }).click();
    const editor = page.locator(".vq-case-step-form");
    const group = editor.locator('[data-resource-field="step.body"]');
    await group.getByRole("combobox").first().click();
    await page.getByRole("option", { name: "Array", exact: true }).click();
    const footer = group.locator("tfoot");
    await footer.getByRole("combobox").first().click();
    await expect(page.getByRole("option")).toHaveText(["String", "Number", "Boolean", "Null", "JSON"]);
    await page.getByRole("option", { name: "JSON", exact: true }).click();
    const input = footer.locator("[data-resource-inline-json]");
    await input.fill("{");
    await footer.getByRole("button", { name: "Add value" }).click();
    await expect(input).toBeFocused();
    await input.fill('{"deep":[1,2]}');
    await footer.getByRole("button", { name: "Add value" }).click();
    await expect(group.locator("table")).toHaveCount(1);
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ steps: [{ body: [{ deep: [1, 2] }] }, { id: "open" }] });
});

for (const zh of [false, true]) {
    test("fixture schema types and JSON inputs share one line · " + (zh ? "zh" : "en"), async ({ page }) => {
        const { writes, errors } = await openEditor(page, "FIXTURE", zh);
        const array = page.locator(".vq-schema-tools").last();
        const json = array.locator("input[data-resource-inline-json]");
        const table = page.locator(".vq-fixture-form table");
        await table.locator("tfoot").getByRole("combobox").click();
        await page.getByRole("option", { name: "JSON", exact: true }).click();
        const properties = table.locator(".vq-schema-definition:has(input[data-resource-inline-json])");
        await expect(properties).toHaveCount(2);
        const controls = '[role="combobox"], input[data-resource-inline-json]';
        const boxes = (nodes: Element[]) => nodes.map((node) => node.getBoundingClientRect().toJSON());
        for (const width of [1280, 1920]) {
            await page.setViewportSize({ width, height: 900 });
            const [root, item, value] = await array.locator(controls).evaluateAll(boxes);
            expect(item.top).toBeCloseTo(root.top, 0);
            expect(value.top).toBeCloseTo(root.top, 0);
            expect(item.width).toBeCloseTo(root.width, 0);
            expect(value.width).toBeGreaterThan(item.width * 2);
            const [query] = await page
                .locator('[data-resource-field="content.document.query.path"] input')
                .evaluateAll(boxes);
            expect(value.left).toBeCloseTo(query.left, 0);
            expect(value.right).toBeCloseTo(query.right, 0);
            for (const property of await properties.all()) {
                const [type, input] = await property.locator(controls).evaluateAll(boxes);
                expect(input.top).toBeCloseTo(type.top, 0);
                expect(input.left).toBeGreaterThan(type.right);
                expect(input.width).toBeGreaterThan(type.width);
            }
        }
        await array.getByRole("combobox", { name: zh ? "数组元素类型" : "Array item type" }).click();
        await page.getByRole("option", { name: "String", exact: true }).click();
        await expect(json).toBeHidden();
        const [root, item] = await array.locator(controls).evaluateAll(boxes);
        expect(item.top).toBeCloseTo(root.top, 0);
        expect(item.width).toBeCloseTo(root.width, 0);
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
    });

    test("advanced schema instructions align with the dialog title · " + (zh ? "zh" : "en"), async ({ page }) => {
        const { writes, errors } = await openEditor(page, "FIXTURE", zh);
        const visited: string[] = [];
        await inspectSchemas(page, async (state, open) => {
            await open();
            visited.push(state);
            const dialog = page.getByRole("dialog");
            await expect(dialog.getByRole("button", { name: zh ? "应用到表单" : "Apply to form" })).toBeInViewport({
                ratio: 1,
            });
            await expect(dialog.getByRole("button", { name: zh ? "取消" : "Cancel" })).toBeInViewport({ ratio: 1 });
            expect.soft(await page.evaluate(inspectGeometry), state).toEqual([]);
        });
        expect(visited).toEqual(schemaStates);
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
    });

    test("detail help opens the same guide in the drawer and index · " + (zh ? "zh" : "en"), async ({ page }) => {
        await openEditor(page, "FIXTURE", zh);
        const title = zh ? "夹具详情" : "Fixture details";
        await page.getByRole("button", { name: zh ? "帮助" : "Help", exact: true }).click();
        const drawer = page.getByRole("dialog", { name: title });
        const frame = drawer.frameLocator("iframe");
        await expect(frame.getByRole("heading", { name: title, exact: true })).toBeVisible();
        await expect(frame.locator("html")).toHaveAttribute("data-theme", zh ? "dark" : "light");
        const guide = frame.locator("article:visible");
        // The recovery paragraph can repeat the action. Check the instruction
        // that explains editing the full JSON schema in each language.
        const definition = guide.locator('p:has(code:text-is("JSON"))');
        await expect(definition.getByText(zh ? "编辑 Schema" : "Edit schema", { exact: true })).toBeVisible();
        await expect(guide.locator("strong")).not.toContainText([zh ? "编译校验" : "Compile and validate"]);
        const popup = page.waitForEvent("popup");
        await drawer.getByRole("link", { name: zh ? "查看全部指南" : "View all guides" }).click();
        const index = await popup;
        const article = index.frameLocator("#guide-frame");
        for (const kind of Object.keys(documents) as Kind[]) {
            const slug = kind.toLowerCase() + "-details";
            const link = index.locator('nav a[href*="page=' + slug + '"]');
            await link.click();
            await expect(index.locator("#guide-frame")).toHaveAttribute("src", new RegExp(slug + "\\.html"));
            await expect(article.locator("html")).toHaveAttribute("lang", zh ? "zh-CN" : "en");
            await expect(article.locator("html")).toHaveAttribute("data-theme", zh ? "dark" : "light");
            await expect(article.getByRole("heading", { level: 1 })).toHaveText(
                ((await link.textContent()) ?? "").trim(),
            );
        }
        await index.close();
    });
}

async function inspectVariant(page: Page, scope: Locator, state: string) {
    await expect(scope).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const issues = await scope.evaluate((root) => {
        const failures: string[] = [];
        if (root.scrollWidth > root.clientWidth + 1) failures.push("horizontal overflow");
        for (const field of root.querySelectorAll(".vq-field")) {
            const control = field.querySelector(
                ':scope > :is(input, textarea, [role="combobox"], .vq-workspace-combobox)',
            );
            if (!control || !control.getClientRects().length || field.closest("table")) continue;
            const caption = field.querySelector("label")?.textContent;
            const input = control.querySelector('[role="combobox"]') ?? control;
            const described = input
                .getAttribute("aria-describedby")
                ?.split(/\s+/)
                .some((id) => document.getElementById(id)?.textContent?.trim());
            if (!field.querySelector(".vq-field-hint") && !described) failures.push("missing help " + caption);
        }
        return failures;
    });
    expect.soft(issues, state).toEqual([]);
    expect.soft(await scope.evaluate(inspectFieldFrames), state).toEqual([]);
    expect.soft(await page.evaluate(inspectGeometry), state).toEqual([]);
    if (process.env.VERIQ_CAPTURE_VARIANTS) {
        await scope.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
        await scope.screenshot({ path: test.info().outputPath(state + ".png") });
    }
}

async function selectVariant(page: Page, control: Locator, value: string) {
    await control.click();
    await page.getByRole("option", { name: value, exact: true }).click();
}

for (const kind of ["FLOW", "CASE"] as const) {
    test(kind + " expanded actions and observer variants", async ({ page }) => {
        test.setTimeout(75000);
        const { writes, errors } = await openEditor(page, kind);
        await inspectVariant(page, page.locator(".vq-editor-fields").first(), "details");
        await page.getByRole("button", { name: "Edit step request" }).click();
        const drawer = page.locator(".vq-case-step-form");
        const action = drawer.getByRole("combobox", { name: "Action", exact: true });
        for (const value of [
            "Navigate",
            "Click",
            "Fill",
            "Check",
            "Uncheck",
            "Press key",
            "Select option",
            "Upload file",
            "Reload",
            "Call flow",
            "API request",
        ]) {
            await selectVariant(page, action, value);
            const parameters = drawer.locator(".vq-case-step-fields .vq-section").nth(1);
            await inspectVariant(page, parameters, value);
            if (value === "Select option") {
                await selectVariant(
                    page,
                    parameters.locator(".vq-step-option [role=combobox]").first(),
                    "Multiple options",
                );
                await parameters.locator(".vq-step-value-row button[aria-label^='Add after']").first().click();
                await expect(parameters.locator(".vq-step-value-row")).toHaveCount(2);
                await expect(parameters.getByRole("combobox", { name: "Element value 2" })).toBeFocused();
                await inspectVariant(page, parameters, "multiple options");
                await parameters.locator(".vq-step-value-row button[aria-label^='Remove']").first().click();
                await expect(parameters.locator(".vq-step-value-row")).toHaveCount(1);
                await expect(parameters.getByRole("combobox", { name: "Element value 1" })).toBeFocused();
            }
        }
        const nested = page.locator(".vq-case-step-item-form");
        for (const name of ["Before assertions", "After assertions", "Extractions"]) {
            const section = drawer
                .locator(".vq-case-step-item-flow")
                .filter({ has: page.getByRole("heading", { name, exact: true }) });
            await section.locator(".vq-resource-list-heading button").click();
            await inspectVariant(page, nested, name);
            if (name === "Extractions") {
                const source = nested.getByRole("combobox", { name: "Network source" });
                await source.click();
                await expect(page.getByRole("listbox")).toBeVisible();
                await inspectVariant(page, nested, "extraction choices");
                await page.keyboard.press("Escape");
                await expect(source).toBeFocused();
            }
            await page.keyboard.press("Escape");
            await expect(nested).toBeHidden();
        }
        const group = drawer
            .locator(".vq-case-step-item-flow")
            .filter({ has: page.getByRole("heading", { name: "Observers" }) });
        await group.locator(".vq-resource-list-heading button").click();
        const editor = page.locator(".vq-case-step-item-form");
        const choose = (name: string, option: string) =>
            selectVariant(page, editor.getByRole("combobox", { name, exact: true }), option);
        for (const name of ["Query match", "Body match"]) {
            const matcher = editor.getByRole("table", { name, exact: true });
            await matcher.getByRole("textbox", { name: name + " Field name" }).fill("code");
            await matcher.getByRole("button", { name: "Add property" }).click();
            await expect(matcher.getByRole("textbox", { name: name + " Field name" })).toBeFocused();
            const remove = matcher.getByRole("button", { name: /^Remove .*code/ });
            await expect(remove).toBeVisible();
            await inspectVariant(page, editor, name);
            await remove.click();
            await expect(remove).toHaveCount(0);
            await expect(matcher.getByRole("textbox", { name: name + " Field name" })).toBeFocused();
        }
        for (const mode of ["FIXED", "UNTIL_ACTION_SETTLED"]) {
            await choose("Window", mode);
            await inspectVariant(page, editor, mode);
        }
        await choose("Observer kind", "dialog");
        await choose("Dialog type", "prompt");
        await choose("Handling", "accept");
        await inspectVariant(page, editor, "prompt");
        for (const mode of ["newPage", "download"]) {
            await choose("Observer kind", mode);
            await inspectVariant(page, editor, mode);
        }
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
    });
}

test("removing a new observer restores focus inside the open step", async ({ page }) => {
    const { writes, errors } = await openEditor(page, "CASE");
    const opener = page.getByRole("button", { name: "Edit step request" });
    await opener.press("Enter");
    const step = page.locator(".vq-case-step-form");
    const observers = step
        .locator(".vq-case-step-item-flow")
        .filter({ has: page.getByRole("heading", { name: "Observers" }) });
    const create = observers.getByRole("button", { name: "Create", exact: true });
    await create.press("Enter");
    const item = page.locator(".vq-case-step-item-form");
    await item.getByRole("textbox", { name: "Observer ID" }).fill("status");
    await item.getByRole("button", { name: "Save", exact: true }).press("Enter");
    const remove = observers.getByRole("button", { name: "Remove status" });
    await expect(remove).toBeVisible();
    await remove.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Remove configuration" });
    await dialog.getByRole("button", { name: "Remove", exact: true }).press("Enter");
    await expect(remove).toHaveCount(0);
    await expect(create).toBeFocused();
    await expect(step.locator(".vq-section .vq-case-step-item-flow")).toHaveCount(0);
    await expect(step.locator(".vq-case-step-item-flow")).toHaveCount(4);
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
});

test("ASSERTION expanded type variants", async ({ page }) => {
    test.setTimeout(60000);
    const { writes, errors } = await openEditor(page, "ASSERTION");
    await page.getByRole("button", { name: "Edit check" }).click();
    const dialog = page.getByRole("dialog");
    const type = dialog.getByRole("combobox", { name: "Assertion type", exact: true });
    for (const value of [
        "ui",
        "url",
        "request",
        "httpStatus",
        "requestField",
        "responseField",
        "responseSchema",
        "eventually",
        "duration",
        "requestCount",
        "template",
    ]) {
        await selectVariant(page, type, value);
        await inspectVariant(page, dialog, value);
        if (value === "responseField") {
            const expected = dialog.locator(".vq-typed-field").last();
            for (const scalar of ["Number", "Boolean", "String"]) {
                await selectVariant(page, expected.getByRole("combobox").first(), scalar);
                await inspectVariant(page, expected, scalar);
                const delta = await expected.evaluate((el) => {
                    const [type, control] = el.querySelectorAll(".vq-select-trigger, input:not([type=hidden])");
                    const center = (node: Element) => {
                        const bounds = node.getBoundingClientRect();
                        return bounds.y + bounds.height / 2;
                    };
                    return Math.abs(center(type) - center(control));
                });
                expect.soft(delta, scalar).toBeLessThanOrEqual(1);
            }
        }
        if (value === "url") {
            await selectVariant(
                page,
                dialog.getByRole("combobox", { name: "Expected value mode", exact: true }),
                "Dataset query",
            );
            for (const op of ["field", "contains", "filter", "path", "children"]) {
                await selectVariant(page, dialog.getByRole("combobox", { name: "Query operation", exact: true }), op);
                await inspectVariant(page, dialog, "query-" + op);
            }
        }
    }
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
});
test("ENVIRONMENT expanded identity variants", async ({ page }) => {
    const { writes, errors } = await openEditor(page, "ENVIRONMENT");
    await page.getByRole("button", { name: "Add fixture identity" }).click();
    const panels = page.locator(".vq-environment-fields > .vq-section");
    await inspectVariant(page, panels.first(), "connections");
    await inspectVariant(page, panels.last(), "identity");
    await page.getByRole("button", { name: "Edit reader" }).click();
    const dialog = page.getByRole("dialog");
    await inspectVariant(page, dialog, "edit-role");
    await dialog.locator(".vq-data-table-toolbar button[aria-label^=Add]").click();
    await expect(dialog.locator("tbody input")).toBeVisible();
    await inspectVariant(page, dialog, "add-identity");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.getByRole("button", { name: "Add business role" }).click();
    await inspectVariant(page, dialog, "new-role");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Remove fixture identity" }).click();
    await expect(page.getByRole("button", { name: "Add fixture identity" })).toBeVisible();
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
});
test("SUITE expanded case variants", async ({ page }) => {
    const { writes, errors } = await openEditor(page, "SUITE");
    await inspectVariant(page, page.locator(".vq-suite-cases").first(), "suite");
    for (const name of ["Edit case 1", "Add case"]) {
        await page.getByRole("button", { name, exact: true }).click();
        const dialog = page.getByRole("dialog");
        await inspectVariant(page, dialog, name);
        const fields = dialog.locator(".vq-suite-version-fields > .vq-field");
        await expect(fields).toHaveCount(4);
        if (name === "Edit case 1") {
            await dialog.getByRole("button", { name: "Remove reader" }).click();
            const roles = dialog.getByRole("textbox", { name: "Role keys", exact: true });
            await roles.fill("bad!");
            await roles.press("Enter");
            await expect(roles).toHaveAttribute("aria-invalid", "true");
            await expect(roles).toBeFocused();
            await roles.fill("reader,writer");
            await roles.press("Enter");
            await expect(roles).not.toHaveAttribute("aria-invalid", "true");
            await expect(dialog.locator(".vq-suite-role-tags button")).toHaveCount(2);
            const browsers = dialog.getByRole("combobox", { name: "Browsers", exact: true });
            await browsers.click();
            await expect(page.getByRole("listbox")).toBeVisible();
            await page.keyboard.press("Escape");
            await expect(browsers).toBeFocused();
        }
        for (const field of await fields.all()) {
            expect.soft(await field.evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(180);
        }
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
    }
    const remove = page.getByRole("button", { name: "Remove case 1", exact: true });
    const confirmation = page.getByRole("dialog");
    await remove.click();
    await inspectVariant(page, confirmation, "remove-case");
    await page.keyboard.press("Escape");
    await expect(remove).toBeFocused();
    await remove.press("Enter");
    await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(remove).toBeFocused();
    await remove.press("Enter");
    await confirmation.getByRole("button", { name: "Confirm removal", exact: true }).press("Enter");
    await expect(confirmation).toBeHidden();
    await expect(remove).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Add case", exact: true })).toBeFocused();
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
});

test("FIXTURE expanded validation variants", async ({ page }) => {
    const { writes, errors } = await openEditor(page, "FIXTURE");
    const schema = page.locator(".vq-fixture-form > section").nth(1);
    const add = schema.locator("tfoot");
    const name = add.getByRole("textbox").first();
    await name.fill("address");
    await expect(name).toHaveAccessibleDescription(/already used/);
    await expect(add.getByRole("button").last()).toBeDisabled();
    await inspectVariant(page, schema, "reserved-name");
    await name.fill("zip");
    await expect(add.getByRole("button").last()).toBeEnabled();
    await add.getByRole("button").last().click();
    await expect(schema.locator("tbody tr")).toHaveCount(2);
    await inspectVariant(page, schema, "added-property");
    const edit = schema.getByRole("button", { name: "Edit schema", exact: true });
    const dialog = page.getByRole("dialog", { name: "Input schema" });
    const apply = dialog.getByRole("button", { name: "Apply to form", exact: true });
    await edit.press("Enter");
    const code = dialog.locator(".monaco-editor .view-lines");
    await expect(code).toContainText("zip");
    await code.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText("[]");
    await apply.click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
    await expect(edit).toBeFocused();
    await edit.click();
    await expect(code).toContainText("zip");
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await apply.press("Enter");
    await expect(edit).toBeFocused();
    await expect(schema.locator("tbody tr")).toHaveCount(2);
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
});

for (const kind of ["CASE", "FLOW", "ASSERTION", "SUITE", "FIXTURE", "ENVIRONMENT", "DATASET"] as const) {
    test(kind + " groups align with the editor without extra frames", async ({ page }) => {
        const { writes } = await openEditor(page, kind, kind === "FLOW" || kind === "ENVIRONMENT");
        const editor = page.locator(".vq-editor-fields").first();
        const groups = editor.locator(
            ".vq-case-settings-fields > .vq-section, .vq-case-steps, .vq-template-flow, " +
                ".vq-suite-draft-flow, .vq-dataset-field-grid",
        );
        await expect(groups.first()).toBeVisible();
        if (process.env.VERIQ_CAPTURE_VARIANTS) await editor.screenshot({ path: test.info().outputPath("editor.png") });
        for (const width of [1280, 1440, 1920]) {
            await page.setViewportSize({ width, height: width === 1920 ? 1080 : (width * 5) / 8 });
            const offsets = await groups.evaluateAll((rows) =>
                rows.map((row) => {
                    const style = getComputedStyle(row);
                    const parent = row.closest(".vq-editor-fields")?.getBoundingClientRect();
                    if (!parent) throw new Error("Missing editor");
                    const bounds = row.getBoundingClientRect();
                    return Math.max(
                        Math.abs(bounds.left - parent.left),
                        Math.abs(bounds.right - parent.right),
                        parseFloat(style.paddingInlineStart),
                        parseFloat(style.paddingInlineEnd),
                        parseFloat(style.borderInlineStartWidth),
                        parseFloat(style.borderInlineEndWidth),
                    );
                }),
            );
            expect.soft(Math.max(...offsets), String(width)).toBeLessThanOrEqual(1);
        }
        expect(writes).toEqual([]);
    });
}

for (const kind of ["FLOW", "CASE"] as const) {
    test(kind + " duplicate step returns to the ID for correction", async ({ page }) => {
        const { writes, errors } = await openEditor(page, kind);
        const opener = page.getByRole("button", { name: "Edit step open", exact: true });
        await opener.press("Enter");
        const step = page.locator(".vq-case-step-form");
        const key = step.getByRole("textbox", { name: "Step ID", exact: true });
        await key.fill("request");
        const save = step.getByRole("button", { name: "Save", exact: true });
        await save.click();
        await expect(step.getByRole("alert")).toContainText("already used");
        await expect(key).toBeFocused();
        await expect(key).toHaveAttribute("aria-invalid", "true");
        await key.fill("start");
        await expect(key).not.toHaveAttribute("aria-invalid", "true");
        await expect(step.getByRole("alert")).toHaveCount(0);
        await save.click();
        await expect(step).toBeHidden();
        await expect(page.getByRole("button", { name: "Edit step start", exact: true })).toBeFocused();
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
    });
}

for (const [kind, label] of [
    ["FLOW", "Remove step request"],
    ["CASE", "Remove step request"],
    ["ASSERTION", "Remove check"],
] as const) {
    test(kind + " expanded removal variants", async ({ page }) => {
        const { writes, errors } = await openEditor(page, kind);
        const opener = page.getByRole("button", { name: label, exact: true });
        await opener.press("Enter");
        await inspectVariant(page, page.getByRole("dialog"), kind + "-removal");
        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toBeHidden();
        await expect(opener).toBeFocused();
        await opener.press("Enter");
        await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).press("Enter");
        await expect(opener).toHaveCount(0);
        const add = page.getByRole("button", { name: kind === "ASSERTION" ? "Create" : "Add step", exact: true });
        await expect(add).toBeFocused();
        await add.press("Enter");
        await expect(page.getByRole("dialog")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(add).toBeFocused();
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
    });
}

test("source editor loads with visible feedback and accepts keyboard focus", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const ready = Promise.withResolvers<void>();
    await page.route("**/MonacoSourceEditor.tsx*", async (route) => {
        await ready.promise;
        await route.continue();
    });
    const { writes, errors } = await openEditor(page, "FIXTURE");
    await page.getByRole("tab", { name: "Content (JSON)", exact: true }).click();
    try {
        await expect(
            page.locator(".vq-monaco[aria-busy=true]").getByRole("status", { name: "Loading…" }),
        ).toBeVisible();
    } finally {
        ready.resolve();
    }
    const editor = page.getByRole("textbox", { name: "JSON source", exact: true });
    await expect(editor).toBeVisible({ timeout: 15000 });
    await editor.focus();
    await expect(editor).toBeFocused();
    await expect(page.locator(".vq-monaco[aria-busy=true]")).toHaveCount(0);
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
});

async function checkRapidRowKeys(handle: Locator, rows: Locator) {
    // Deliver the next queued key before the browser runs any zero-delay timers.
    await handle.evaluate(async (button) => {
        for (const [code, key] of [
            ["Space", " "],
            ["ArrowUp", "ArrowUp"],
        ] as const) {
            for (const type of ["keydown", "keyup"]) {
                button.dispatchEvent(new KeyboardEvent(type, { code, key, bubbles: true, cancelable: true }));
                await Promise.resolve();
            }
        }
    });
    await expect(handle).toHaveAttribute("aria-pressed", "true");
    await expect(rows.first()).toHaveClass(/vq-drop/);
    await expect(rows.first().getByRole("button", { name: "Drag to reorder" }).first()).toBeInViewport();
    await handle.page().keyboard.press("Escape");
    await expect(rows.first()).not.toHaveClass(/vq-drop/);
    await expect(handle).not.toHaveAttribute("aria-pressed", "true");
    await expect(handle).toBeFocused();
    await expect(handle).toBeInViewport();
}

for (const kind of ["CASE", "ASSERTION"] as const) {
    test(kind + " invalid inline JSON consumes only the first Escape", async ({ page }) => {
        const { writes, errors } = await openEditor(page, kind);
        const name = kind === "CASE" ? "Edit step request" : "Edit check";
        const opener = page.getByRole("button", { name, exact: true });
        await opener.press("Enter");
        const dialog = page.getByRole("dialog");
        const input = dialog.locator("[data-resource-inline-json]");
        const original = await input.inputValue();
        await input.fill("{");
        await expect(input).toHaveAttribute("aria-invalid", "true");
        await page.keyboard.press("Escape");
        await expect(dialog).toBeVisible();
        await expect(input).toBeFocused();
        await expect(input).toHaveValue(original);
        await expect(input).not.toHaveAttribute("aria-invalid", "true");
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(opener).toBeFocused();
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
    });
}

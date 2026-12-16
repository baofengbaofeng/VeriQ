import { identityFixture } from "../support/control-session";
import { expect, test, type Page } from "@playwright/test";
import { resourcePages } from "../../../../apps/web/src/features/resources/resource-routes";
import { serveFormPages } from "../support/form-pages";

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
async function openEditor(page: Page, kind: Kind, zh = false, archived = false) {
    await page.addInitScript((chinese) => {
        localStorage.setItem("veriq.language", chinese ? "zh" : "en");
        localStorage.setItem("veriq.theme", chinese ? "dark" : "light");
    }, zh);
    const workspace = { id: ws, key: "authoring", name: "Design", role: "OWNER", archived };
    const resource = { id, workspaceId: ws, name: "Order", key: "order", kind, status: "DRAFT", latestVersionId: null };
    const content = { kind, document: { schemaVersion: "1.0", ...documents[kind] } };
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
                    : { id: version, kind: "ELEMENT_CATALOG", resourceName: "Shop", versionNo: 1 },
            );
        if (path.endsWith("/table-queries"))
            return reply({ id: "editor", revision: 1, expiresAt: "2099-01-01T00:00:00Z" });
        return list([]);
    });
    await serveFormPages(page);
    await page.goto(resourcePages[kind].path + "/" + id + "?workspaceId=" + ws);
    await expect(page.locator(".vq-scroll-tabs > button")).toHaveCount(4);
    await expect(page.locator(".vq-editor-fields").first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
    expect(errors).toEqual([]);
    return { writes, lookups, errors };
}

for (const kind of ["FLOW", "CASE"] as const) {
    test(kind + " step JSON stays bounded and saves the parsed value", async ({ page }) => {
        const { writes, errors } = await openEditor(page, kind);
        await page.getByRole("button", { name: "Move step request", exact: true }).press("ArrowDown");
        await expect(page.locator(".vq-case-steps .vq-suite-node").last()).toContainText("request");
        await page.getByRole("button", { name: "Edit step request" }).click();
        const editor = page.locator(".vq-case-step-form");
        const group = editor.locator('[data-resource-field="step.body"]');
        const row = group.locator("tbody tr").first();
        await row.getByRole("combobox").click();
        await expect(page.getByRole("option")).toHaveText(["string", "number", "boolean", "null", "json"]);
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

test("fixture schema exposes only scalar and JSON children for both roots", async ({ page }) => {
    const { writes } = await openEditor(page, "FIXTURE");
    for (const group of await page.locator(".vq-schema-definition:has(input[data-resource-inline-json])").all()) {
        await group.getByRole("combobox").click();
        const options = await page.getByRole("option").allTextContents();
        expect(options).toContain("json");
        expect(options).not.toContain("array");
        expect(options).not.toContain("object");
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
    await dialog.getByRole("combobox", { name: "Secret reference" }).click();
    await page.getByRole("option", { name: "writer" }).click();
    const picker = dialog.getByRole("combobox", { name: "Credential version" });
    await expect(picker).toHaveValue("");
    await picker.click();
    await page.getByRole("option", { name: /000000000003/ }).click();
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
        await key.focus();
        await expect(key).not.toHaveAttribute("aria-invalid", "true");
    });
    test(kind + " Chinese dark mode with archived workspace", async ({ page }) => {
        const { lookups } = await openEditor(page, kind, true, true);
        await expect(page.locator(".vq-editor-fields").first().getByRole("textbox").first()).toBeDisabled();
        await expect(page.getByRole("button", { name: "保存草稿" })).toHaveCount(0);
        expect(lookups).toHaveLength(0);
    });
}

test("array values use a single JSON input for each nested item", async ({ page }) => {
    const { writes } = await openEditor(page, "FLOW");
    await page.getByRole("button", { name: "Edit step request" }).click();
    const editor = page.locator(".vq-case-step-form");
    const group = editor.locator('[data-resource-field="step.body"]');
    await group.getByRole("combobox").first().click();
    await page.getByRole("option", { name: "array", exact: true }).click();
    const footer = group.locator("tfoot");
    await footer.getByRole("combobox").first().click();
    await expect(page.getByRole("option")).toHaveText(["string", "number", "boolean", "null", "json"]);
    await page.getByRole("option", { name: "json", exact: true }).click();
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
    test("detail help opens the same guide in the drawer and index · " + (zh ? "zh" : "en"), async ({ page }) => {
        await openEditor(page, "FIXTURE", zh);
        const title = zh ? "夹具详情" : "Fixture details";
        await page.getByRole("button", { name: zh ? "帮助" : "Help", exact: true }).click();
        const drawer = page.getByRole("dialog", { name: title });
        const frame = drawer.frameLocator("iframe");
        await expect(frame.getByRole("heading", { name: title, exact: true })).toBeVisible();
        await expect(frame.locator("html")).toHaveAttribute("data-theme", zh ? "dark" : "light");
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

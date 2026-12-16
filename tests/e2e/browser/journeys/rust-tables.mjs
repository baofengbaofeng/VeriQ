import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");

export async function checkTables(workspace, id) {
    const baseURL = process.env.VERIQ_A;
    assert.equal(new URL(baseURL).hostname, "127.0.0.1");
    const browser = await chromium.launch({ chromiumSandbox: process.env.VERIQ_TRUSTED_TESTS !== "1" });
    try {
        const context = await browser.newContext({ baseURL, locale: "en-US" });
        context.setDefaultTimeout(20000);
        const page = await context.newPage();
        await page.goto("/login");
        await page.getByRole("textbox", { name: "Email" }).fill("admin@example.test");
        await page.getByLabel("Password").fill(process.env.VERIQ_ADMIN_PASSWORD);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await expect(page.locator(".vq-account-sessions-table .vq-account-session-current")).toBeVisible({
            timeout: 15000,
        });
        const base = "/api/v1/workspaces/" + workspace + "/table-queries";
        const query = (fn) =>
            page.waitForResponse(
                (r) =>
                    r.url().includes(base + "/") && r.request().method() === "GET" && fn(new URL(r.url()).searchParams),
            );
        const first = page.waitForResponse(
            (r) =>
                r.url().endsWith(base) &&
                r.request().method() === "POST" &&
                r.request().postDataJSON().kind === "DATASET_ROWS",
        );
        await page.goto("/resources/datasets/" + id + "?workspaceId=" + workspace);
        const contextReply = await first;
        assert.equal(contextReply.status(), 200);
        assert.deepEqual(contextReply.request().postDataJSON().draft, { resourceId: id, revision: 1 });
        const region = page.locator(".vq-dataset-row-section");
        const keys = region.getByLabel(/^(?:Row key|数据行 Key)$/);
        await expect(keys).toHaveCount(2);
        const search = region.getByLabel(/Search row keys|搜索数据行/).first();
        const filtered = query((q) => q.get("q") === "child");
        await search.fill("child");
        assert.equal((await (await filtered).json()).total, 1);
        await expect(keys).toHaveCount(1);
        await expect(keys).toHaveValue("child");
        const next = query((q) => q.get("revision") === "2");
        await keys.fill("child2");
        await keys.blur();
        const result = await (await next).json();
        assert.equal(result.items[0].value.index, 1);
        assert.equal(result.items[0].value.row.key, "child2");
        await page.reload();
        await expect(keys.nth(1)).toHaveValue("child", { timeout: 15000 });
        console.log(
            "PASS original React dataset draft projection, filtered edit and unsaved row isolation after reload",
        );
    } finally {
        await browser.close();
    }
}

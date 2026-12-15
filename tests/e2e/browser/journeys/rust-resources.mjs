// Built React resource directory with the live Rust API and no intercepted requests.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("web/package.json"))("@playwright/test");
const baseURL = process.env.VERIQ_A;
assert.equal(new URL(baseURL).hostname, "127.0.0.1");
const browser = await chromium.launch({ chromiumSandbox: process.env.VERIQ_TRUSTED_TESTS !== "1" });
try {
    const context = await browser.newContext({ baseURL, locale: "en-US" });
    context.setDefaultTimeout(15000);
    const page = await context.newPage();
    const button = (root, name) => root.getByRole("button", { name, exact: true });
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("admin@example.test");
    await page.getByLabel("Password").fill(process.env.VERIQ_ADMIN_PASSWORD);
    await button(page, "Sign in").click();
    await expect(page.locator(".vq-account-sessions-table .vq-account-session-current")).toBeVisible({
        timeout: 12000,
    });
    const key = "case_" + randomUUID();
    await page.goto("/resources/cases");
    await button(page, /^(?:新建用例|New case)$/).click();
    const submit = button(page, /^(?:创建资源|Create resource)$/);
    const form = page.locator("form").filter({ has: submit });
    await form.getByLabel(/^(?:标识|Key)$/, { exact: true }).fill(key);
    await form.getByLabel(/^(?:名称|Name)$/, { exact: true }).fill(key);
    const created = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/resources"));
    await submit.click();
    const reply = await created;
    assert.equal(reply.status(), 201);
    const resource = await reply.json();
    assert.equal(resource.key, key);
    assert.equal(resource.caseSummary.draftStepCount, 1);
    const draftPath = "/resources/" + resource.id + "/draft";
    const first = page.waitForResponse((r) => r.url().endsWith(draftPath));
    await button(page, /^(?:确定|OK)$/).click();
    const draft = await (await first).json();
    assert.equal(draft.content.document.caseKey, key);
    const heading = page.getByRole("main").getByRole("heading", { name: key, exact: true, level: 1 });
    await expect(heading).toBeVisible({ timeout: 12000 });
    const loaded = page.waitForResponse((r) => r.url().endsWith(draftPath));
    await page.reload();
    assert.deepEqual(await (await loaded).json(), draft);
    await expect(heading).toBeVisible();
    await page.goto("/resources/cases");
    const search = page.getByLabel(/^(?:搜索名称或标识|Search name or key)$/).first();
    for (const [q, count] of [
        ["missing_" + key, 0],
        [key, 1],
    ]) {
        const done = page.waitForResponse(
            (r) => r.url().includes("/resources?") && new URL(r.url()).searchParams.get("q") === q,
        );
        await search.fill(q);
        assert.equal((await (await done).json()).total, count);
        await expect(page.getByRole("row", { name: new RegExp(key) })).toHaveCount(count);
    }
    console.log("PASS real React resource creation, persisted draft detail, reload and directory search");
} finally {
    await browser.close();
}

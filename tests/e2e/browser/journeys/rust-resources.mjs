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
    const catalogKey = "catalog_" + randomUUID();
    await page.goto("/resources/element-catalogs");
    await button(page, /^(?:新建元素目录|New element catalog)$/).click();
    await form.getByLabel(/^(?:标识|Key)$/, { exact: true }).fill(catalogKey);
    await form.getByLabel(/^(?:名称|Name)$/, { exact: true }).fill(catalogKey);
    const catalogCreated = page.waitForResponse(
        (r) => r.url().endsWith("/resources") && r.request().method() === "POST",
    );
    await submit.click();
    const catalog = await (await catalogCreated).json();
    const ok = button(page, /^(?:确定|OK)$/);
    await ok.click();
    await expect(page.getByRole("heading", { name: catalogKey, exact: true, level: 1 })).toBeVisible({
        timeout: 12000,
    });
    const receipt = page.waitForResponse((r) => r.url().endsWith("/validation-receipt"), { timeout: 60000 });
    await button(page, /^(?:编译校验|Compile and validate)$/).click();
    const proof = await (await receipt).json();
    assert.equal(proof.resourceId, catalog.id);
    assert.equal(proof.compilerTrust, "MANAGED");
    await expect(page.getByRole("dialog").filter({ hasText: /编译校验通过|Compilation validated/ })).toBeVisible();
    await ok.click();
    const publication = page.waitForResponse((r) => r.url().endsWith("/publish") && r.request().method() === "POST");
    await button(page, /^(?:发布版本|Publish version)$/).click();
    const published = await publication;
    assert.equal(published.status(), 201);
    assert.equal(published.request().postDataJSON().validationReceiptId, proof.id);
    const version = await published.json();
    assert.equal(version.versionNo, 1);
    await expect(page.getByRole("dialog").filter({ hasText: /发布成功|Version published/ })).toBeVisible();
    await ok.click();
    const reload = page.waitForResponse((r) => r.url().endsWith("/resources/" + catalog.id));
    await page.reload();
    const latest = await (await reload).json();
    assert.equal(latest.latestVersionId, version.id);
    assert.equal(latest.status, "PUBLISHED");
    console.log("PASS original React element catalog validation, managed receipt, publish and reload");
} finally {
    await browser.close();
}

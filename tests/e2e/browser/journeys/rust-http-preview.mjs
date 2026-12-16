import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");

export async function checkHttpPreview(baseURL, workspace, id) {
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
        await page.goto("/resources/datasets/" + id + "?workspaceId=" + workspace);
        const section = page.locator(".vq-http-dataset-preview");
        await section.getByRole("textbox", { name: "q", exact: true }).fill("foo bar");
        const created = page.waitForResponse(
            (r) => r.url().endsWith("/http-preview") && r.request().postDataJSON().samplePage?.id === undefined,
        );
        await section.getByRole("button", { name: /^(?:Preview mapped rows|预览映射结果)$/, exact: true }).click();
        const reply = await created;
        assert.equal(reply.status(), 200);
        const receipt = await reply.json();
        assert.equal(receipt.rowCount, 2);
        const dialog = page.getByRole("dialog", { name: /^(?:Operation succeeded|操作成功)$/ });
        await expect(dialog).toContainText(/(?:Mapped rows|映射行数) · 2/);
        await dialog.getByRole("button", { name: /^(?:OK|确定)$/, exact: true }).click();
        const table = section.getByRole("table", { name: /^(?:Masked preview|脱敏预览)$/ });
        await expect(table.getByRole("row")).toHaveCount(3);
        await expect(table).toContainText("name");
        await expect(table).not.toContainText(/Confidential|private-row-|token/);
        const closed = page.waitForResponse(
            (r) => r.request().method() === "DELETE" && r.url().endsWith("/table-queries/" + receipt.context.id),
        );
        await section.getByRole("button", { name: /^(?:Close preview|关闭预览)$/, exact: true }).click();
        assert.equal((await closed).status(), 204);
        await expect(table).toHaveCount(0);
        console.log("PASS original React HTTP parameters, masked sample rows and context release");
    } finally {
        await browser.close();
    }
}

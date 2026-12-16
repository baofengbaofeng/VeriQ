// Built React page with real session cookies, Monaco, original downloads and Rust API.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");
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
    await page.goto("/resources/requirements");
    const key = "ORDER_" + randomUUID().toUpperCase();
    const title = "Order acceptance";
    await button(page, /^(?:导入需求|Import requirement)$/).click();
    const dialog = page.getByRole("dialog", { name: /^(?:导入需求|Import requirement)$/ });
    await dialog.locator('input[name="key"]').fill(key);
    await dialog.locator('input[name="title"]').fill(title);
    const name = "a".repeat(178) + ".md";
    const content = Buffer.from("# Approval" + "\n".repeat(25000) + "Every order needs approval.");
    await dialog.locator('input[type="file"]').setInputFiles({ name, mimeType: "text/markdown", buffer: content });
    const imported = page.waitForResponse(
        (r) => r.request().method() === "POST" && r.url().endsWith("/requirement-documents"),
    );
    await dialog.locator('button[type="submit"]').click();
    const response = await imported;
    assert.equal(response.status(), 200);
    assert.equal((await response.json()).source.lines[1].line, 25001);
    await button(page, /^(?:OK|确定)$/).click();
    const open = async () => {
        const row = page.getByRole("row").filter({ hasText: key });
        await row.locator("button[aria-label]").last().click();
    };
    await open();
    const detail = page.locator(".vq-requirement-detail");
    await expect(detail).toContainText("Every order needs approval.");
    const downloaded = page.waitForEvent("download");
    await detail.locator("a[download]").click();
    assert.equal((await downloaded).suggestedFilename(), name);
    assert.deepEqual(await readFile(await (await downloaded).path()), content);
    await button(detail, /^(?:查看全文|View full text)$/).click();
    const full = page.locator(".vq-requirement-dialog");
    await button(full, /^(?:Edit|编辑)$/).click();
    const editor = full.locator(".monaco-editor");
    await expect(editor).toBeVisible({ timeout: 20000 });
    await editor.locator(".view-lines").click({ position: { x: 30, y: 10 } });
    await page.keyboard.press("Control+a");
    await page.keyboard.insertText("Reviewed order text");
    const updated = page.waitForResponse(
        (r) => r.request().method() === "PATCH" && r.url().includes("/requirement-documents/"),
    );
    await button(full, /^(?:保存|Save)$/).click();
    assert.equal((await updated).status(), 200);
    await button(page, /^(?:OK|确定)$/).click();
    await page.reload();
    await open();
    await expect(detail).toContainText("Reviewed order text");
    const original = page.waitForEvent("download");
    await detail.locator("a[download]").click();
    assert.deepEqual(await readFile(await (await original).path()), content);
    console.log("PASS React requirement upload, download, Monaco correction and immutable original after reload");
} finally {
    await browser.close();
}

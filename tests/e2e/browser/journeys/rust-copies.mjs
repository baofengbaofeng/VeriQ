import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");

export async function checkCopies(target, sourceName) {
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
        await page.goto("/resources/datasets?workspaceId=" + target);
        const picker = page.locator('input[role="combobox"][data-workspace-id]').first();
        await expect(picker).toBeVisible({ timeout: 15000 });
        if ((await picker.getAttribute("data-workspace-id")) !== target) {
            await picker.fill("Copy destination");
            await page.locator('[role="option"][data-workspace-id="' + target + '"]').click();
        }
        await expect(picker).toHaveAttribute("data-workspace-id", target);
        await page.getByRole("button", { name: /^(?:Copy dataset|复制数据集)$/, exact: true }).click();
        const dialog = page.getByRole("dialog", { name: /^(?:Copy dataset|复制数据集)$/ });
        await dialog.getByRole("combobox", { name: /^(?:Source workspace|源工作区)$/, exact: true }).fill(sourceName);
        await page.getByRole("option", { name: sourceName, exact: true }).click();
        await dialog
            .getByRole("combobox", { name: /^(?:Published version|已发布版本)$/, exact: true })
            .fill("original_data");
        await page.getByRole("option", { name: "Original · original_data · v1", exact: true }).click();
        await dialog.getByLabel(/^(?:Key|标识)$/, { exact: true }).fill("ui_copy");
        await dialog.getByLabel(/^(?:Name|名称)$/, { exact: true }).fill("Copied data");
        const post = page.waitForResponse(
            (r) => r.url().endsWith("/" + target + "/resources/dataset-copies") && r.request().method() === "POST",
        );
        await dialog.getByRole("button", { name: /^(?:Create draft|创建草稿)$/ }).click();
        const reply = await post;
        assert.equal(reply.status(), 201);
        const resource = await reply.json();
        assert.equal(resource.key, "ui_copy");
        await page.getByRole("button", { name: /^(?:OK|确定)$/, exact: true }).click();
        await expect(page.getByRole("heading", { name: "Copied data", level: 1, exact: true })).toBeVisible({
            timeout: 15000,
        });
        console.log("PASS original React copy dialog, source search, published version selection and draft detail");
        return resource.id;
    } finally {
        await browser.close();
    }
}

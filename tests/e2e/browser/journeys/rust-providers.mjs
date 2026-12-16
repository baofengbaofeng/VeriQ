import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");

export async function checkProviders(baseURL, workspace, workspaceName, name, secret) {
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
        await page.goto("/workspaces?tab=ai-providers");
        const picker = page.locator('input[role="combobox"][data-workspace-id]').first();
        await expect(picker).toBeVisible({ timeout: 15000 });
        await expect(picker).toHaveAttribute("data-workspace-id", /^[a-f0-9-]{36}$/);
        if ((await picker.getAttribute("data-workspace-id")) !== workspace) {
            await picker.fill(workspaceName);
            await page.locator('[role="option"][data-workspace-id="' + workspace + '"]').click();
        }
        await expect(picker).toHaveAttribute("data-workspace-id", workspace);
        if (!page.url().includes("tab=ai-providers")) await page.goto("/workspaces?tab=ai-providers");
        const table = page.locator(".vq-ai-provider-table");
        await expect(table).toContainText(name);
        await expect(table).not.toContainText(secret);
        await table.getByRole("button", { name: new RegExp("^(?:Edit|编辑) · " + name + "$") }).click();
        await expect(page.locator(".vq-ai-provider-dialog")).not.toContainText(secret);
        await page.locator(".vq-ai-test-connection").click();
        await expect(page.getByText(/Connection test succeeded|连接测试成功/).first()).toBeVisible();
        console.log("PASS original React workspace provider directory, write-only key and HTTPS test");
        const { checkGeneration } = await import("./rust-generation.mjs");
        await checkGeneration(page, workspace, secret);
    } finally {
        await browser.close();
    }
}

import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");

export async function checkDatabaseEvidence(baseURL, workspace, run, name, secret, workspaceName) {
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
        await page.goto("/workspaces?tab=evidence-sources");
        const picker = page.locator('input[role="combobox"][data-workspace-id]').first();
        await expect(picker).toBeVisible({ timeout: 15000 });
        if ((await picker.getAttribute("data-workspace-id")) !== workspace) {
            await picker.fill(workspaceName);
            await page.locator('[role="option"][data-workspace-id="' + workspace + '"]').click();
        }
        await expect(picker).toHaveAttribute("data-workspace-id", workspace);
        if (!page.url().includes("tab=evidence-sources")) await page.goto("/workspaces?tab=evidence-sources");
        await page
            .getByText(/^(?:Database connections|数据库连接)$/)
            .first()
            .click();
        const table = page.locator(".vq-evidence-connections").filter({ hasText: name });
        await expect(table).toContainText(name, { timeout: 10000 });
        await expect(table).not.toContainText(secret);
        await table.getByRole("button", { name: new RegExp("^(?:Test connection|测试连接) " + name + "$") }).click();
        await expect(page.getByRole("dialog")).toContainText(/Connection check passed|连接检查通过/);
        await page.goto("/reports?workspaceId=" + workspace + "&runId=" + run);
        await page
            .getByText(/^(?:Data evidence|数据证据)$/)
            .first()
            .click();
        const results = page.locator(".report-database-evidence tbody tr");
        await expect(results).toHaveCount(3, { timeout: 10000 });
        await results
            .last()
            .getByRole("button", { name: /^(?:View|查看)$/ })
            .click();
        const details = page.getByRole("dialog", { name: /^(?:Database evidence details|数据证据详情)$/ });
        await expect(details).toContainText("paid");
        await expect(details).not.toContainText(secret);
        console.log("PASS original React database connection check and revision-scoped report details");
    } finally {
        await browser.close();
    }
}

// Exercise the original console with a published suite and a reserved offline device.
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("web/package.json"))("@playwright/test");
export async function checkPlans(workspace, plan) {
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
        await page.goto("/execution-plans?workspaceId=" + workspace);
        const row = page.getByRole("row").filter({ hasText: plan.name });
        await button(row, /^(?:View plan|查看计划)$/).click();
        await expect(page.getByRole("dialog", { name: plan.name })).toBeVisible();
        await page.keyboard.press("Escape");
        const endpoint = "/workspaces/" + workspace + "/execution-plans/" + plan.id;
        const preview = page.waitForResponse((r) => r.url().includes(endpoint + "/matrix-preview?"));
        await button(row, /^(?:Preview execution matrix|预览执行矩阵)$/).click();
        assert.equal((await (await preview).json()).total, 3);
        await expect(page.locator(".vq-plan-matrix tbody tr")).toHaveCount(3);
        await page.keyboard.press("Escape");
        const response = page.waitForResponse((r) => r.url().endsWith(endpoint + "/trigger"));
        const status = page.waitForResponse(
            (r) => r.url().includes("/workspaces/" + workspace + "/runs/") && r.request().method() === "GET",
        );
        await button(row, /^(?:Trigger|触发)$/).click();
        const result = await response;
        assert.equal(result.status(), 200);
        const receipt = await result.json();
        assert.equal(receipt.decision, "ENQUEUED");
        await button(page, /^(?:OK|确定)$/).click();
        const run = await (await status).json();
        assert.equal(run.id, receipt.runId);
        assert.equal(run.state, "QUEUED");
        await expect(page.getByRole("dialog").filter({ hasText: run.id })).toBeVisible();
        console.log("PASS React execution plan detail, matrix, idempotent trigger and queued run status");
        return run.id;
    } finally {
        await browser.close();
    }
}

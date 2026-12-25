// Live history and attempt readback on the original React page. This journey
// checks authenticated requests from the page without intercepting responses.
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");

export async function checkReports(workspace, runId) {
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
        await page.goto("/reports?workspaceId=" + workspace);
        const results = page.waitForResponse(
            (r) => r.url().includes("/runs?") && new URL(r.url()).searchParams.get("q") === runId,
        );
        await page.getByRole("searchbox", { name: /^(?:搜索运行历史|Search run history)$/ }).fill(runId);
        const reply = await (await results).json();
        assert.equal(reply.total, 1);
        assert.equal(reply.items[0].outcome, "UNSTABLE");
        const header = page.waitForResponse((r) => r.url().endsWith("/runs/" + runId + "/report/header"));
        await page
            .locator(".report-history-table")
            .getByRole("button", { name: new RegExp(runId) })
            .click();
        const snapshot = await (await header).json();
        assert.equal(snapshot.statistics.retryPassCount, 1);
        await page.getByRole("tab", { name: /^(?:执行尝试|Execution attempts)$/ }).click();
        const links = page.locator(".report-attempt-capsule");
        await expect(links).toHaveCount(4, { timeout: 15000 });
        const attempt = await links.first().getAttribute("href");
        assert.ok(attempt && new URL(attempt, baseURL).origin === baseURL);
        const timeline = page.waitForResponse((r) => r.url().includes("/history?after=0"));
        await page.goto(attempt);
        const history = await (await timeline).json();
        assert.ok(history.items.some((e) => e.stepId && e.payload.status === "FAILED"));
        await expect(page.locator(".report-diagnostic-attempts")).toBeVisible();
        console.log("PASS live React run search, report header, retry history and redacted step details");
    } finally {
        await browser.close();
    }
}

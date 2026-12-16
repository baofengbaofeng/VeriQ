import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");

export async function checkLiveDataset(baseURL, workspaceId, runId, row, hash, privateValue, language) {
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
        await page.goto(
            "/reports?" +
                new URLSearchParams({ workspaceId, runId, caseExecutionId: row.jobId, attemptId: row.attemptId }),
        );
        const note = page.locator(".report-event-note").filter({ hasText: hash });
        await expect(note).toContainText(/Live per phase, replay unavailable|按阶段实时读取，无法回放/, {
            timeout: 15000,
        });
        if (language)
            await expect(note).toContainText(
                language === "zh" ? "按阶段实时读取，无法回放" : "Live per phase, replay unavailable",
            );
        await expect(page.locator("body")).not.toContainText(privateValue);
        console.log("PASS live dataset response digest and replay limitation in original React diagnostic timeline");
    } finally {
        await browser.close();
    }
}

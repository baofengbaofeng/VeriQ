import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");

export async function checkMcp({ baseURL, language, login, path, name, title, status }) {
    assert.equal(new URL(baseURL).hostname, "127.0.0.1");
    assert.equal(new URL(path, baseURL).origin, baseURL);
    const browser = await chromium.launch({ chromiumSandbox: process.env.VERIQ_TRUSTED_TESTS !== "1" });
    try {
        const context = await browser.newContext({ baseURL, locale: "en-US" });
        context.setDefaultTimeout(15000);
        const page = await context.newPage();
        await page.goto("/login");
        await page.getByRole("textbox", { name: "Email" }).fill(login.email);
        await page.getByLabel("Password").fill(login.password);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await expect(page.locator(".vq-account-sessions-table .vq-account-session-current")).toBeVisible({
            timeout: 15000,
        });
        // A persisted employee preference takes priority over the guest locale.
        assert.ok(["en", "zh"].includes(language));
        const zh = language === "zh";
        await page.goto(path);
        await expect(page.locator("dd").filter({ hasText: name })).toBeVisible();
        await expect(page.getByRole("cell").filter({ hasText: title })).toBeVisible();
        await expect(page.getByText(zh ? "等待审批" : "Awaiting approval", { exact: true })).toBeVisible();
        const confirm = page.getByRole("button", { name: zh ? "批准操作" : "Approve operation", exact: true });
        const decision = page.waitForResponse((r) => r.url().endsWith("/decision") && r.request().method() === "POST");
        await confirm.click();
        const response = await decision;
        assert.equal(response.status(), 200);
        const result = await response.json();
        assert.ok(result.requestId);
        assert.equal(result.data.status, "APPROVED");
        await expect(confirm).toHaveCount(0);
        assert.equal(status(), "APPROVED");
        await page.reload();
        await expect(
            page.getByText(
                zh ? "审批已通过。请返回 AI 对话提交操作。" : "Approved. Return to the AI conversation to submit.",
            ),
        ).toBeVisible();
        await expect(page.getByRole("button", { name: zh ? "拒绝操作" : "Reject operation", exact: true })).toHaveCount(
            0,
        );
    } finally {
        await browser.close();
    }
}

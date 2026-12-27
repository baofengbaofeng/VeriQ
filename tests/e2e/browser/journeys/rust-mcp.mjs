import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");

export async function checkMcp({ baseURL, language, login, proposal, name, title, status, decision }) {
    assert.equal(new URL(baseURL).hostname, "127.0.0.1");
    const path = proposal.reviewPath;
    assert.equal(new URL(path, baseURL).origin, baseURL);
    const approving = decision === "APPROVE";
    assert.ok(approving || decision === "REJECT");
    const expected = approving ? "APPROVED" : "REJECTED";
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
        const approve = page.getByRole("button", { name: zh ? "批准操作" : "Approve operation", exact: true });
        const reject = page.getByRole("button", { name: zh ? "拒绝操作" : "Reject operation", exact: true });
        await expect(approve).toBeEnabled();
        await expect(reject).toBeEnabled();
        const saved = page.waitForResponse(
            (r) => r.url().endsWith("/mcp-operations/" + proposal.id + "/decision") && r.request().method() === "POST",
        );
        if (approving) await approve.click();
        else await reject.press("Enter");
        const response = await saved;
        assert.equal(response.status(), 200);
        assert.deepEqual(response.request().postDataJSON(), { decision, payloadHash: proposal.digest });
        const result = await response.json();
        assert.ok(result.requestId);
        assert.equal(result.data.operationId, proposal.id);
        assert.equal(result.data.status, expected);
        const message = approving
            ? zh
                ? "审批已通过。请返回 AI 对话提交操作。"
                : "Approved. Return to the AI conversation to submit."
            : zh
              ? "操作已拒绝"
              : "Operation rejected";
        async function expectClosed() {
            await expect(page.getByText(message, { exact: true })).toBeVisible();
            await expect(approve).toHaveCount(0);
            await expect(reject).toHaveCount(0);
            assert.equal(status(), expected);
        }
        await expectClosed();
        await page.reload();
        await expect(page.getByRole("cell", { name: title, exact: true })).toBeVisible();
        await expectClosed();
    } finally {
        await browser.close();
    }
}

import { checkDefect } from "./rust-defects.mjs";
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");

export async function checkManual(workspace) {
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
        await page.goto("/quality/manual-tests?workspaceId=" + workspace);
        const button = (name) => page.getByRole("button", { name });
        const assign = /^(?:Assign manual test|分派人工测试)$/;
        await button(assign).click();
        const title = "Manual order " + crypto.randomUUID();
        const form = page.locator("form.vq-manual-form");
        await form.locator('[name="title"]').fill(title);
        await form.locator('[name$="-instruction"]').fill("Submit order");
        await form.locator('[name$="-expected"]').fill("Approval");
        const post = () =>
            page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/manual-tests"));
        const assigned = post();
        await form.getByRole("button", { name: assign }).click();
        const record = await (await assigned).json();
        assert.equal(record.state, "PENDING");
        assert.equal(record.title, title);
        const ok = button(/^(?:确定|OK)$/);
        await ok.click();
        await button(/^(Record result|记录结果)$/).click();
        await form.locator('[id$="-outcome"]').click();
        await page.getByRole("option", { name: /^(Failed|失败)$/ }).click();
        await form.locator('[name="observation"]').fill("Approval was skipped");
        const saved = page.waitForResponse((r) => r.url().endsWith("/manual-tests/" + record.id + "/steps/1"));
        await button(/^(Save result|保存结果)$/).click();
        assert.equal((await (await saved).json()).state, "IN_PROGRESS");
        await ok.click();
        const finish = /^(?:Complete test|完成测试)$/;
        await button(finish).click();
        const complete = page.waitForResponse((r) => r.url().endsWith("/manual-tests/" + record.id + "/complete"));
        await button(finish).last().click();
        const failed = await (await complete).json();
        assert.equal(failed.state, "FAILED");
        await ok.click();
        const retest = /^(?:Assign retest|分派重测)$/;
        await button(retest).click();
        const child = post();
        await form.getByRole("button", { name: retest }).click();
        const retry = await (await child).json();
        assert.equal(retry.retestOfId, record.id);
        assert.deepEqual(retry.steps, record.steps);
        await ok.click();
        await expect(button(/^(Record result|记录结果)$/)).toBeVisible();
        console.log("PASS live React unlinked manual assignment, failed observation, completion and retest");
        await checkDefect(page, workspace, failed);
    } finally {
        await browser.close();
    }
}

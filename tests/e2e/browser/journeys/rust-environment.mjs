// Built React environment settings with the live Rust API and no intercepted requests.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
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
    await page.goto("/workspaces?tab=auth-credentials");
    const endpoint = (suffix) =>
        page.waitForResponse((r) => r.url().endsWith(suffix) && r.request().method() === "POST");
    const ok = button(page, /^(?:确定|OK)$/);
    await page.getByRole("textbox", { name: /^(?:身份路径|Identity path)$/ }).fill("/me");
    await page.getByRole("textbox", { name: /^(?:身份字段路径|Identity field path)$/ }).fill("/id");
    const adapter = endpoint("/auth-adapters");
    await button(page, /^(?:创建适配器版本|Create adapter version)$/).click();
    const result = await adapter;
    assert.equal(result.status(), 201);
    assert.equal((await result.json()).configuration.identityPath, "/me");
    await ok.click();
    const tab = page.getByRole("tab", { name: /^(?:凭证固定版本|Credential versions)$/ });
    await tab.click();
    const key = ("browser_" + randomUUID()).padEnd(160, "z");
    const secret = randomUUID();
    const token = page.getByLabel(/Bearer (?:令牌|token)/);
    await page.getByRole("textbox", { name: /^(?:引用 Key|Secret ref)$/ }).fill(key);
    await page.getByRole("textbox", { name: /^(?:允许身份|Allowed identities)$/ }).fill("employee");
    await token.fill(secret);
    const created = endpoint("/credentials");
    await button(page, /^(?:保存凭证新版本|Save credential version)$/).click();
    const credential = await created;
    assert.equal(credential.status(), 201);
    const body = await credential.json();
    assert.equal(body.secretRef, key);
    assert.ok(!JSON.stringify(body).includes(secret));
    await ok.click();
    await expect(token).toHaveValue("");
    await expect(page.getByRole("cell", { name: key, exact: true })).toBeVisible();
    await page.reload();
    await tab.click();
    await expect(page.getByRole("cell", { name: key, exact: true })).toBeVisible();
    await expect(token).toHaveValue("");
    assert.ok(!(await page.content()).includes(secret));
    console.log(
        "PASS original React authentication adapter creation, 160-character credential reference, clearance and reload",
    );
} finally {
    await browser.close();
}

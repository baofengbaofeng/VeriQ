import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");

export async function checkAssistant(baseURL, workspace, workspaceName) {
    assert.equal(new URL(baseURL).hostname, "127.0.0.1");
    const browser = await chromium.launch({ chromiumSandbox: process.env.VERIQ_TRUSTED_TESTS !== "1" });
    try {
        const context = await browser.newContext({ baseURL, locale: "en-US" });
        context.setDefaultTimeout(25000);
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
        await expect(picker).toHaveAttribute("data-workspace-id", /^[a-f0-9-]{36}$/);
        if ((await picker.getAttribute("data-workspace-id")) !== workspace) {
            await picker.fill(workspaceName);
            await page.locator('[role="option"][data-workspace-id="' + workspace + '"]').click();
        }
        await expect(picker).toHaveAttribute("data-workspace-id", workspace);
        await page.getByRole("button", { name: /^(Open Agent window|打开 Agent 窗口)$/ }).click();
        const [created] = await Promise.all([
            page.waitForResponse(
                (res) =>
                    res.request().method() === "POST" &&
                    new URL(res.url()).pathname === `/api/v1/workspaces/${workspace}/agent/sessions`,
            ),
            page.getByRole("button", { name: /^(New conversation|新建会话)$/ }).click(),
        ]);
        assert.equal(created.status(), 201);
        const session = await created.json();
        await expect(page.locator(".vq-agent-thread-title")).toHaveText(session.title);
        const message = page.getByRole("textbox", { name: /^(Message|消息)$/ });
        await expect(message).toBeEditable();
        await message.fill("Cover an empty cart");
        const original = Buffer.from("A cart may be empty. 购物车可以为空。\n");
        await page.locator('.vq-agent-composer-attachments input[type="file"]').first().setInputFiles({
            name: "cart-conditions.txt",
            mimeType: "text/plain",
            buffer: original,
        });
        await expect(
            page.locator(".vq-agent-attachment-name").filter({ hasText: "cart-conditions.txt" }).first(),
        ).toBeVisible();
        const [response] = await Promise.all([
            page.waitForResponse((res) => res.url().endsWith(`/sessions/${session.id}/turns/stream`)),
            page.getByRole("button", { name: /^(Send|发送)$/ }).click(),
        ]);
        assert.equal(response.status(), 200);
        await expect(page.getByText("Include an empty cart.", { exact: true }).first()).toBeVisible({ timeout: 15000 });
        const attachment = page
            .locator(".vq-agent-attachment")
            .filter({ hasText: "cart-conditions.txt" })
            .locator("a[download]");
        await expect(attachment).toBeVisible();
        const [download] = await Promise.all([page.waitForEvent("download"), attachment.click()]);
        assert.equal(download.suggestedFilename(), "cart-conditions.txt");
        assert.deepEqual(await readFile(await download.path()), original);
        console.log("PASS private React assistant attachment sent with SSE and downloaded byte for byte");
        await page.getByRole("textbox", { name: /^(Message|消息)$/ }).fill("Propose the UI cart");
        await page.getByRole("button", { name: /^(Send|发送)$/ }).click();
        const confirm = page.getByRole("button", { name: /^(Confirm save resource draft|确认保存资源草稿)$/ });
        await expect(confirm).toBeEnabled({ timeout: 15000 });
        await expect(page.getByText(/^(Resource draft saved|资源草稿已保存)$/)).toHaveCount(0);
        const [commit] = await Promise.all([
            page.waitForResponse((res) => res.url().endsWith("/confirm")),
            confirm.click(),
        ]);
        assert.equal(commit.status(), 200);
        await expect(page.getByText(/^(Resource draft saved|资源草稿已保存)$/)).toBeVisible();
        console.log("PASS React assistant private session, streamed reply, explicit draft review and receipt");
    } finally {
        await browser.close();
    }
}

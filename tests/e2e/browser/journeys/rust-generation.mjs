import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");

export async function checkGeneration(page, workspace, secret) {
    const prompt = "Inspect checkout " + randomUUID().slice(0, 8);
    const key = "REVIEWED_" + randomUUID().toUpperCase();
    const selected = "?workspaceId=" + workspace;
    await page.goto("/ai/generation-analysis" + selected);
    await page.locator('.vq-ai-request textarea[id$="-prompt"]').fill(prompt);
    await page.locator('.vq-ai-request button[type="submit"]').click();
    const dialog = page.getByRole("dialog").filter({ hasText: /Context preview is ready|上下文预览已就绪/ });
    await dialog.getByRole("button", { name: /^(OK|确定|好的)$/ }).click();
    await expect(dialog).toBeHidden();
    const preview = page.locator(".vq-ai-context-preview");
    await expect(preview).toBeVisible();
    await expect(preview).not.toContainText(secret);
    const sent = page.waitForResponse(
        (res) => res.url().endsWith("/ai/generations") && res.request().method() === "POST",
    );
    await preview.locator(".vq-ai-generation-actions button").click();
    assert.equal((await sent).status(), 201);
    const review = page.locator(".vq-ai-review");
    await expect(review).toBeVisible();
    await review.locator('input[id$="-key"]').fill(key);
    await review.locator('input[id$="-name"]').fill("Browser review");
    const accepted = page.waitForResponse((res) => res.url().endsWith("/review") && res.request().method() === "POST");
    await review.locator('button[type="submit"]').click();
    const result = await accepted;
    assert.equal(result.status(), 200);
    assert.equal((await result.json()).resourceState, "DRAFT");
    await page.goto("/ai/history" + selected);
    const table = page.locator(".vq-ai-history-table");
    await expect(table).toContainText(prompt);
    await expect(table).not.toContainText(secret);
    console.log("PASS React preview, generation, approved draft creation and workspace history");
}

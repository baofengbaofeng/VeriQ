// Continue the signed-in manual journey using the failed assignment as evidence.
import { strict as assert } from "node:assert";
export async function checkDefect(page, workspace, failed) {
    await page.goto("/quality/manual-tests?workspaceId=" + workspace + "&manualExecutionId=" + failed.id);
    const button = (name) => page.getByRole("button", { name });
    await page.getByRole("link", { name: /^(Report defect|报告缺陷)$/ }).click();
    const form = page.locator("form.vq-form").filter({ has: page.locator('[name="issueKey"]') });
    const title = "Approval " + crypto.randomUUID();
    await form.locator('[name="title"]').fill(title);
    await form.locator('[name="description"]').fill("Confirmed by manual review");
    await form.locator('[name="issueKey"]').fill("UI-47");
    await form
        .locator('input[type="file"]')
        .setInputFiles({ name: "review.txt", mimeType: "text/plain", buffer: Buffer.from("Review") });
    const submitted = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/test-defects"));
    await form.getByRole("button", { name: /^(Create test defect|登记测试缺陷)$/ }).click();
    const created = await (await submitted).json();
    assert.equal(created.manualExecutionId, failed.id);
    assert.equal(created.attachments[0].sizeBytes, 6);
    const ok = button(/^(确定|OK)$/);
    await ok.click();
    const row = page.locator(".vq-test-defect-table tr").filter({ hasText: title });
    await row.getByRole("button", { name: /^(View test defect|查看测试缺陷)$/ }).click();
    const file = page.getByRole("link", { name: "review.txt", exact: true });
    const received = page.waitForEvent("download");
    await file.click();
    const download = await received;
    assert.equal(download.suggestedFilename(), "review.txt");
    assert.equal(await download.failure(), null);
    await button(/^(Edit|编辑)$/).click();
    await form.locator('[id$="-state"]').click();
    await page.getByRole("option", { name: /^(In progress|处理中)$/ }).click();
    const saved = page.waitForResponse(
        (r) => r.request().method() === "PATCH" && r.url().endsWith("/test-defects/" + created.id),
    );
    await form.getByRole("button", { name: /^(Save|保存)$/ }).click();
    assert.equal((await (await saved).json()).state, "IN_PROGRESS");
    await ok.click();
    await page.reload();
    await row.getByText(/^(In progress|处理中)$/).waitFor({ state: "visible" });
    console.log("PASS live React failed task to defect, file upload and download, state edit and reload");
    const period = (key) => page.waitForResponse((r) => r.url().includes("/quality/dashboard?period=" + key));
    const summary = period("30D");
    await page.goto("/quality/dashboard?workspaceId=" + workspace);
    const monthly = await (await summary).json();
    assert.ok(monthly.manual.failed >= 1);
    assert.ok(monthly.defects.inProgress >= 1);
    await page.locator(".vq-quality-dashboard-card").nth(3).waitFor({ state: "visible" });
    const hourly = period("24H");
    await page
        .locator(".vq-analytics-periods")
        .getByRole("button", { name: /^24 (hours|小时)$/ })
        .click();
    const recent = await (await hourly).json();
    assert.equal(recent.periodTrend.length, 24);
    assert.deepEqual(recent.defects, monthly.defects);
    await page
        .locator('.vq-analytics-periods button[aria-pressed="true"]')
        .filter({ hasText: /^24 (hours|小时)$/ })
        .first()
        .waitFor();
    console.log("PASS live React quality dashboard, four summary panels and rolling 24-hour trend");
}

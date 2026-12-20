import { test, expect } from "@playwright/test";
/**
 * Use the actual completion and rejection of controlled IPC to drive the production form and verify the same
 * dialog, a stable background and focus restoration; this check is not claimed as native maintenance acceptance.
 */
declare global {
    interface Window {
        rendererControl: { calls: number; finish(): void; finishDevice(): void; fail(): void; unmount(): void };
    }
}
for (const language of ["en", "zh"]) {
    test(`settings retains input and the same Dialog through failure (${language})`, async ({ page }) => {
        await page.goto(`/tests/renderer-feedback.html?lang=${language}`);
        await page
            .getByRole("button", { name: language === "en" ? "Desktop settings" : "客户端设置", exact: true })
            .click();
        const origin = page.getByRole("textbox", { name: language === "en" ? "Server origin" : "服务端地址" });
        await expect(origin).toBeVisible();
        await expect(page.getByRole("dialog")).toHaveCSS("padding", "24px");
        await expect(page.getByRole("dialog")).toHaveCSS("aspect-ratio", "auto");
        const tabs = await page.locator(".desktop-settings-sections").boundingBox();
        const content = await page.locator(".desktop-settings-content:visible").boundingBox();
        if (!tabs || !content) throw new Error("Missing desktop settings navigation or content");
        expect(content.y - tabs.y - tabs.height).toBeCloseTo(16, 1);
        await origin.fill("https://changed.example");
        const save = page.getByRole("button", { name: language === "en" ? "Save" : "保存", exact: true });
        await save.evaluate((node) => {
            (node as HTMLElement).dataset.fixtureSave = "yes";
        });
        const backgroundSave = page.locator("[data-fixture-save]");
        const box = await backgroundSave.boundingBox();
        await save.click();
        const dialog = page.locator('[role="dialog"][data-result]');
        await expect(dialog).toHaveAttribute("data-result", "pending");
        await expect(dialog).toHaveCSS("padding", "24px");
        const pending = await dialog.boundingBox();
        if (!pending) throw new Error("Missing feedback dialog");
        expect(pending.width).toBeCloseTo((pending.height * 5) / 3, 1);
        await dialog.evaluate((node) => {
            (node as HTMLElement).dataset.sameDialog = "yes";
        });
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveAttribute("data-result", "pending");
        await backgroundSave.evaluate((node) => (node as HTMLButtonElement).click());
        expect(await page.evaluate(() => window.rendererControl.calls)).toBe(1);
        expect(await backgroundSave.boundingBox()).toEqual(box);
        await page.evaluate(() => window.rendererControl.fail());
        await expect(dialog).toHaveAttribute("data-result", "failure");
        expect(await dialog.boundingBox()).toEqual(pending);
        await expect(dialog).toHaveAttribute("data-same-dialog", "yes");
        await page.getByRole("button", { name: language === "en" ? "OK" : "确定", exact: true }).click();
        await expect(origin).toHaveValue("https://changed.example");
        await expect(save).toBeFocused();
    });
}

test("cleanup keeps policy and real counts in one non-dismissible Dialog", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?retention");
    const days = page.getByRole("spinbutton", { name: "成功原始证据天数 / Successful raw evidence days" });
    await days.fill("37");
    const cleanup = page.getByRole("button", { name: "核对并清理一批 / Confirm and clean one batch" });
    await expect(cleanup).toHaveClass(/danger/);
    await cleanup.evaluate((node) => {
        (node as HTMLElement).dataset.fixtureCleanup = "yes";
    });
    await cleanup.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAttribute("data-result", "pending");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveAttribute("data-result", "pending");
    await page.locator("[data-fixture-cleanup]").evaluate((node) => (node as HTMLButtonElement).click());
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(1);
    await dialog.evaluate((node) => {
        (node as HTMLElement).dataset.sameDialog = "yes";
    });
    await page.evaluate(() => window.rendererControl.finish());
    await expect(dialog).toHaveAttribute("data-result", "success");
    await expect(dialog).toHaveAttribute("data-same-dialog", "yes");
    await expect(dialog).toContainText("Runs examined");
    await expect(dialog).toContainText("More candidates");
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(days).toHaveValue("37");
    await expect(cleanup).toBeFocused();
});

test("unmount withdraws pending UI and ignores a late outcome", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?retention");
    await page.getByRole("button", { name: "核对并清理一批 / Confirm and clean one batch" }).click();
    await expect(page.getByRole("dialog")).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.unmount());
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.evaluate(() => window.rendererControl.finish());
    await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("cleanup keyboard failure preserves input and returns focus without replay", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?retention");
    const days = page.getByRole("spinbutton", { name: "成功原始证据天数 / Successful raw evidence days" });
    await days.fill("43");
    await days.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.fail());
    await expect(dialog).toHaveAttribute("data-result", "failure");
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(days).toHaveValue("43");
    await expect(days).toBeFocused();
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(1);
});

test("cleanup refresh failure preserves the completed outcome and warns against replay", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?retention&refresh-failure");
    await page.getByRole("button", { name: "核对并清理一批 / Confirm and clean one batch" }).click();
    await expect(page.getByRole("dialog")).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.finish());
    await expect(page.getByRole("dialog")).toHaveAttribute("data-result", "success");
    await expect(page.getByRole("dialog")).toContainText("refreshing failed");
    await expect(page.getByRole("dialog")).toContainText("Runs examined");
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(1);
});

test("settings unmount cannot publish a late request result", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    await page.getByRole("button", { name: "Desktop settings", exact: true }).click();
    await page.getByRole("textbox", { name: "Server origin" }).fill("https://another.example");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.unmount());
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.evaluate(() => window.rendererControl.finish());
    await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("device enrollment is a short focused form, and failure preserves its name", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    await page.getByRole("button", { name: "Desktop tools" }).click();
    const opener = page.getByRole("button", { name: "绑定设备 / Enroll device", exact: true });
    await opener.click();
    const form = page.getByRole("dialog", { name: "Device enrollment", exact: true });
    const name = form.getByRole("textbox", { name: "设备名称 / Device name", exact: true });
    await expect(form).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(name).toBeFocused();
    await expect(name).toHaveAttribute("required", "");
    await name.fill("My retryable device");
    await form.getByRole("button", { name: "发起绑定 / Enroll", exact: true }).click();
    const progress = page.locator('[role="dialog"][data-result]');
    await expect(progress).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.fail());
    await expect(progress).toHaveAttribute("data-result", "failure");
    await progress.getByRole("button", { name: "OK", exact: true }).click();
    await expect(name).toHaveValue("My retryable device");
    await form.getByRole("button", { name: "Close", exact: true }).click();
    await expect(opener).toBeFocused();
});

test("host headings respect the font limit and connection/trust inputs expose required semantics", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    await page.getByRole("button", { name: "Desktop tools" }).click();
    for (const selector of [".desktop-header h1", ".desktop-brand strong", ".metric"]) {
        const size = await page
            .locator(selector)
            .evaluate((node) => Number.parseFloat(getComputedStyle(node).fontSize));
        expect(size).toBeLessThanOrEqual(16);
    }
    await page.getByRole("button", { name: "Desktop settings", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Server origin" })).toHaveAttribute("required", "");
    await page.getByRole("button", { name: "Issuer trust" }).click();
    for (const label of ["Public issuer JSON", "Verified fingerprint"]) {
        const input = page.getByRole("textbox", { name: label, exact: true });
        await expect(input).toHaveAttribute("required", "");
        await expect(input.locator("..").locator(".field-required")).toHaveAttribute("aria-hidden", "true");
    }
});

for (const language of ["en", "zh"]) {
    test(`device status and trust render in the active language (${language})`, async ({ page }) => {
        await page.goto(`/tests/renderer-feedback.html?lang=${language}`);
        await page.getByRole("button", { name: /本机工具|Desktop tools/ }).click();
        await page.getByRole("button", { name: "检查设备权限 / Inspect device", exact: true }).click();
        await expect(page.getByRole("dialog")).toHaveAttribute("data-result", "pending");
        await page.evaluate(() => window.rendererControl.finishDevice());
        await expect(page.getByRole("dialog")).toHaveAttribute("data-result", "success");
        await page.getByRole("button", { name: language === "en" ? "OK" : "确定", exact: true }).click();
        await expect(
            page.getByText(language === "en" ? "Test device · Online · Managed" : "Test device · 在线 · 受管理", {
                exact: true,
            }),
        ).toBeVisible();
    });
}

test("recording panels start 16px below the design tabs", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?recording");
    const tabs = page.getByRole("navigation", { name: "Design panels" });
    await expect(tabs).toBeVisible();
    for (const tab of await tabs.getByRole("button").all()) {
        await tab.click();
        const content = page.locator(".recording-tool-content:visible > :visible").first();
        await expect(content).toBeVisible();
        const row = await tabs.boundingBox();
        const body = await content.boundingBox();
        if (!row || !body) throw new Error("Missing recording tabs or content");
        expect(body.y - row.y - row.height, await tab.innerText()).toBeCloseTo(16, 1);
    }
});

test("recording exit waits for the latest write and a conflict can be copied after a failed save", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?recording");
    const title = page.getByTestId("recording-title");
    await title.fill("One");
    await title.fill("Two");
    const leave = page.getByRole("button", { name: "Leave", exact: true });
    await leave.click();
    await expect(page.getByTestId("recording-error")).toContainText("DRAFT_CONFLICT");
    const copy = page.getByRole("button", { name: /Copy as new draft/ });
    await copy.click();
    await expect(page.getByTestId("recording-error")).toContainText("DRAFT_SAVE_FAILED");
    await expect(title).toHaveValue("Two");
    await copy.click();
    await expect(page.getByTestId("recording-status")).toContainText("Original draft retained");
    await leave.click();
    await expect(page.getByText("Exited")).toBeVisible();
    const writes = await page.evaluate(
        () => (window as unknown as { recording: { writes: { id: string; title: string }[] } }).recording.writes,
    );
    expect(writes.map((w) => w.title)).toEqual(["One", "Two", "Two", "Two"]);
    expect(writes[0]?.id).toEqual(writes[1]?.id);
    expect(writes[0]?.id).not.toEqual(writes[3]?.id);
});

test("expired recording columns require a new reader and manual confirmation", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?columns");
    const column = page.getByTestId("recording-bind-column");
    await column.selectOption("city");
    const apply = page.getByTestId("recording-bind-apply");
    await apply.click();
    const retry = page.getByRole("button", { name: /Retry columns/ });
    await expect(retry).toBeVisible();
    await expect(apply).toBeDisabled();
    await retry.click();
    await expect(page.getByText(/Column choices reloaded/)).toBeVisible();
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(0);
    await apply.click();
    await expect.poll(() => page.evaluate(() => window.rendererControl.calls)).toBe(1);
});

test("history only shows cancellation for eligible running rows and legacy running rows", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?history");
    await page.getByRole("heading", { name: /Historical runs/ }).waitFor();
    const toolbar = page.locator(".vq-data-table-toolbar");
    for (const control of [toolbar.locator("summary"), toolbar.getByRole("button", { name: "Sort", exact: true })]) {
        await expect(control).toHaveCSS("height", "36px");
        await expect(control).toHaveCSS("padding-left", "12px");
        await expect(control).toHaveCSS("padding-right", "12px");
    }
    await expect(page.getByRole("button", { name: "Cancel run" })).toHaveCount(2);
    for (const i of [0, 1, 2, 3]) {
        const row = page.getByRole("row").filter({ hasText: "run-" + i });
        await expect(row).toBeVisible();
        await expect(row.getByRole("button", { name: "Cancel run" })).toHaveCount(i < 2 ? 1 : 0);
    }
});

test("recording navigation waits until a pending save succeeds", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?recording&delay");
    const title = page.getByTestId("recording-title");
    await title.fill("Pending");
    await page.getByRole("button", { name: "Leave", exact: true }).click();
    await expect(title).toBeDisabled();
    await expect(page.getByText("Exited")).toHaveCount(0);
    await page.evaluate(() => window.rendererControl.finish());
    await expect(page.getByText("Exited")).toBeVisible();
});

test("recording query renewal preserves the requested search and page", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?columns&pages");
    const nav = page.getByRole("navigation", { name: /Option value column/ });
    await page.getByRole("searchbox", { name: /Option value column/ }).fill("city");
    await nav.getByRole("button", { name: "Next" }).click();
    await page.getByRole("button", { name: /重试 \/ Retry$/ }).click();
    await page.getByTestId("recording-bind-column").selectOption("city-2");
    await expect(nav.getByRole("button", { name: "2" })).toHaveAttribute("aria-current", "page");
});

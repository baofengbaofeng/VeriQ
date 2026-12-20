/**
 * Verify the issuance receipt and one-time delivery of short-lived device registration tokens through the
 * real control service and browser; test artifacts disable tracing, video, and screenshots.
 */
import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { randomUUID } from "node:crypto";
import { tableDownload } from "../support/table-download";
import { test } from "../support/editor-fixture";
import { errors, expect } from "@playwright/test";
import { acknowledgeOperation, editorScope } from "../support/editor-fixture";
import { chooseLanguage, chooseWorkspace } from "../support/console-controls";
import { installed } from "../support/install-console";

// Raw credentials are used only in the delivery area, and UI and network tracing are disabled so test
// artifacts do not retain short-lived tokens and their raw responses long-term.
test.use({ screenshot: "off", trace: "off", video: "off" });

/**
 * A registration token that needs no published suite can be verified directly through a real issuance
 * request; before and after receipt confirmation, observe the operation instructions and restricted delivery
 * area separately.
 */
test("acknowledges enrollment token issuance and dismisses its one-time delivery", async ({ page }) => {
    await installed(page);
    const { workspaceId } = await editorScope(page, `plan-token-${randomUUID()}`);
    await page.goto("/execution-plans");
    await chooseWorkspace(page, workspaceId);
    let releaseCreation = () => {};
    const creation = new Promise<void>((resolve) => {
        releaseCreation = resolve;
    });
    await page.route(`**/api/v1/workspaces/${workspaceId}/service-accounts`, async (route) => {
        if (route.request().method() !== "POST") {
            await route.fallback();
            return;
        }
        await creation;
        await route.continue();
    });
    await page.getByRole("tab", { name: "Service accounts", exact: true }).click();
    await page.getByRole("button", { name: "Create account", exact: true }).click();
    const accountDialog = page.getByRole("dialog", { name: "Create account", exact: true });
    await accountDialog.getByRole("textbox", { name: "Service account name", exact: true }).fill("Enrollment test");
    await accountDialog.getByRole("button", { name: "Create account", exact: true }).click();
    try {
        const waiting = page.getByRole("dialog", { name: "Operation feedback", exact: true });
        await expect(waiting).toBeVisible();
        await waiting.evaluate((element) => element.setAttribute("data-test-dialog", "creation"));
    } finally {
        releaseCreation();
    }
    await expect(page.getByRole("dialog", { name: "Operation succeeded", exact: true })).toHaveAttribute(
        "data-test-dialog",
        "creation",
    );
    await acknowledgeOperation(page, "Service account created");
    await expect(accountDialog).toHaveCount(0);
    await page.getByRole("tab", { name: "Service tokens", exact: true }).click();
    await page.getByRole("button", { name: "Issue token", exact: true }).click();
    const tokenDialog = page.getByRole("dialog", { name: "Issue token", exact: true });
    await tokenDialog.getByRole("combobox", { name: "Token purpose", exact: true }).click();
    await page.getByRole("option", { name: "Runtime enrollment", exact: true }).click();
    const issued = page.waitForResponse((response) => {
        return response.request().method() === "POST" && response.url().endsWith("/tokens");
    });
    await tokenDialog.getByRole("button", { name: "Issue token", exact: true }).press("Enter");
    const issueResponse = await issued;
    expect(issueResponse.status()).toBe(201);
    const tokenId: string = (await issueResponse.json()).id;
    const delivery = page.getByRole("region", { name: "One-time token", exact: true });
    const dismiss = delivery.getByRole("button", { name: "Dismiss token", exact: true });
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    let confirmed = true;
    try {
        await result.waitFor({ state: "visible" });
    } catch (error) {
        if (!(error instanceof errors.TimeoutError)) throw error;
        confirmed = false;
        // On regression failure, first remove plaintext left by earlier implementations, then throw the
        // assertion, preventing Playwright diagnostic snapshots from containing one-time tokens.
        if (await dismiss.isVisible()) await dismiss.press("Enter");
    }
    expect(confirmed).toBe(true);
    await expect(page.getByRole("region", { name: "One-time token", exact: true, includeHidden: true })).toHaveCount(0);
    await acknowledgeOperation(page, "Service token issued");
    const secretOutput = delivery.getByRole("textbox", { name: "One-time token", exact: true });
    await expect(secretOutput).toBeVisible();
    const issuedSecret = await secretOutput.inputValue();
    await dismiss.press("Enter");
    await expect(delivery).toHaveCount(0);

    /**
     * The download contains only the metadata the list endpoint permits displaying. Compare boolean results
     * and delete the download immediately, preventing failure diagnostics from carrying test credentials.
     */
    const table = page.getByRole("table", { name: "Service tokens", exact: true });
    const wrapper = page.locator(".vq-data-table").filter({ has: table });
    const reference = table.getByRole("rowheader").filter({ hasText: tokenId.slice(-12) });
    await expect(reference).toBeVisible();
    await reference.locator("[tabindex]").focus();
    await expect(page.getByRole("tooltip")).toContainText(tokenId);
    await page.keyboard.press("Escape");
    await expect(table.getByRole("cell", { name: "Runtime enrollment", exact: true })).toBeVisible();
    await expect(wrapper.getByRole("combobox", { name: "Rows per page", exact: true })).toBeVisible();
    await expect(wrapper.getByRole("searchbox", { name: "Search service tokens", exact: true })).toBeVisible();
    await expect(wrapper.getByText("Showing 1 to 1 of 1 entries", { exact: true })).toBeVisible();
    const pager = wrapper.getByRole("navigation", { name: "Service tokens", exact: true });
    await expect(pager.getByRole("button", { name: "1", exact: true })).toHaveAttribute("aria-current", "page");
    const downloading = page.waitForEvent("download");
    await wrapper.getByRole("button", { name: "Download", exact: true }).click();
    const download = await downloading;
    let exportsMetadata = false;
    let excludesSecret = false;
    try {
        const sheet = await tableDownload(page, download);
        const cells = sheet.flat().join("\n");
        exportsMetadata = cells.includes(tokenId) && cells.includes("Runtime enrollment");
        excludesSecret = issuedSecret.length > 0 && !cells.includes(issuedSecret);
    } finally {
        await download.delete();
    }
    expect(exportsMetadata).toBe(true);
    expect(excludesSecret).toBe(true);
});

/**
 * External scheduling policy and help should follow the current language switch, while the form keeps the
 * protocol value and workspace scope already selected by the operator.
 */
test("localizes plan policy options and preserves the draft choice", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installed(page);
    const { workspaceId } = await editorScope(page, `plan-options-${randomUUID()}`);
    await page.goto("/execution-plans");
    await chooseWorkspace(page, workspaceId);
    await page.getByRole("button", { name: "Create plan", exact: true }).click();
    const overlap = page.getByRole("combobox", { name: "Overlap policy", exact: true });
    await overlap.press("Enter");
    await page.getByRole("option", { name: "Skip", exact: true }).click();
    await expect(overlap).toContainText("Skip");
    await expect(overlap).toHaveAccessibleDescription("Choose what happens when a prior run is still active.");
    const suite = page.getByRole("combobox", { name: "Suite version", exact: true });
    const suiteResource = page.getByRole("combobox", { name: "Suite", exact: true });
    await expect(suite).toBeDisabled();
    await expect(suiteResource).toBeVisible();
    expect(requirePresent(await suiteResource.boundingBox()).width).toBeGreaterThan(
        requirePresent(await suite.boundingBox()).width,
    );
    await expect.poll(async () => (await suite.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(56);
    await expect(page.getByText("Suite version", { exact: true })).toHaveCSS("white-space", "nowrap");
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: testInfo.outputPath("plan-en.png") });
    // Switch the global language in another tab of the same browser context, verifying that the still-open
    // create dialog translates options and keeps the unsubmitted policy.
    const preferences = await page.context().newPage();
    try {
        await preferences.goto("/account");
        await chooseLanguage(preferences, "zh");
    } finally {
        await preferences.close();
    }
    const localized = page.getByRole("combobox", { name: "重叠策略", exact: true });
    await expect(localized).toContainText("跳过");
    await localized.press("Enter");
    await expect(page.getByRole("option", { name: "跳过", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(localized).toBeFocused();
    await expect(localized).toHaveAccessibleDescription("选择上一次运行仍在进行时如何处理。");
    const localizedSuite = page.getByRole("combobox", { name: "套件版本", exact: true });
    const localizedSuiteResource = page.getByRole("combobox", { name: "套件", exact: true });
    await expect(localizedSuite).toBeDisabled();
    await expect(localizedSuiteResource).toBeVisible();
    expect(requirePresent(await localizedSuiteResource.boundingBox()).width).toBeGreaterThan(
        requirePresent(await localizedSuite.boundingBox()).width,
    );
    await expect.poll(async () => (await localizedSuite.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(56);
    await expect(page.getByText("套件版本", { exact: true })).toHaveCSS("white-space", "nowrap");
    await page.screenshot({ path: testInfo.outputPath("plan-zh.png") });
});

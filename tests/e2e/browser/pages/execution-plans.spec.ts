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

test("service metadata exports require download permission across plans and deployment", async ({ page }) => {
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, "service-export-" + randomUUID());
    const base = "/api/v1/workspaces/" + workspaceId;
    const accounts = base + "/service-accounts";
    const created = await page.request.post(accounts, { headers, data: { name: "Metadata fixture" } });
    expect(created.status()).toBe(201);
    const tokens = accounts + "/" + (await created.json()).id + "/tokens";
    const issued = await page.request.post(tokens, { headers, data: { purpose: "RUNTIME_ENROLLMENT" } });
    expect(issued.status()).toBe(201);
    const policy = base + "/role-policy";
    const initial = await (await page.request.get(policy)).json();
    const save = async (permissions: string[]) => {
        const { version } = await (await page.request.get(policy)).json();
        const updated = await page.request.put(policy, {
            headers,
            data: { version, roles: { ...initial.roles, OWNER: permissions } },
        });
        expect(updated.status()).toBe(200);
    };
    const original: string[] = initial.roles.OWNER;
    const restricted = original.filter((right) => right !== "download");
    const panel = async (url: string, name: string) => {
        await page.goto(url + "?workspaceId=" + workspaceId);
        await page.getByRole("tab", { name, exact: true }).click();
        const view = page.getByRole("tabpanel", { name, exact: true });
        await expect(view.locator("tbody tr")).toHaveCount(1);
        await expect(view.locator("tbody")).toContainText(/Metadata fixture|Runtime enrollment/);
        return view.getByRole("button", { name: "Download", exact: true });
    };
    const downloads: string[] = [];
    page.on("download", (file) => downloads.push(file.suggestedFilename()));
    try {
        await save(restricted);
        await expect(await panel("/execution-plans", "Service accounts")).toBeDisabled();
        await expect(await panel("/execution-plans", "Service tokens")).toBeDisabled();
        await expect(await panel("/runtimes", "Deployment service accounts")).toBeDisabled();
        await save(original);
        const button = await panel("/execution-plans", "Service accounts");
        await expect(button).toBeEnabled();
        // An operation in another session can withdraw download while this tab still shows metadata.
        await save(restricted);
        await button.click();
        await expect(page.getByText("Could not export all rows. Refresh the table and try again")).toBeVisible();
        expect(downloads).toHaveLength(0);
        await save(original);
        const pending = page.waitForEvent("download");
        await button.click();
        const file = await pending;
        try {
            const sheet = await tableDownload(page, file);
            expect(sheet).toHaveLength(2);
            expect(sheet[1]).toContain("Metadata fixture");
        } finally {
            await file.delete();
        }
    } finally {
        await save(original);
    }
});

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

test("execution input files recover previews and discard local and library replacements on cancel", async ({
    page,
}) => {
    const { consoleFixture, pageData, workspace } = await import("../support/mock-console");
    await consoleFixture(page);
    const root = `/api/v1/workspaces/${workspace.id}`;
    const plan = { id: randomUUID(), name: "File review", revision: 3, overlapPolicy: "QUEUE", archived: false };
    const original = { versionId: randomUUID(), name: "original.txt" };
    const replacement = {
        id: randomUUID(),
        name: "library.txt",
        source: "LIBRARY",
        type: "text",
        version: 2,
        references: 0,
        sizeBytes: 14,
        uploader: "Owner",
        createdAt: workspace.createdAt,
    };
    const local = { name: "local.txt", mimeType: "text/plain", buffer: Buffer.from("Unsaved local content") };
    const plans = root + "/execution-plans";
    const library = root + "/attachment-library";
    const writes: string[] = [];
    const reads: string[] = [];
    let manifests = 0;
    await page.route("**/api/v1/**", (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET" && path.startsWith("/api/v1/workspaces/")) {
            writes.push(request.method() + " " + path);
            return route.abort();
        }
        if (path === plans) return route.fulfill({ json: pageData([plan]) });
        if (path === plans + "/" + plan.id + "/step-files") {
            manifests++;
            return route.fulfill({
                json: {
                    revision: manifests === 1 ? plan.revision + 1 : plan.revision,
                    files: { ["step-files/" + original.versionId]: original },
                },
            });
        }
        if (path === library) return route.fulfill({ json: pageData([replacement]) });
        if (path === library + "/" + original.versionId + "/content") {
            reads.push(original.versionId);
            if (reads.length === 1) return route.fulfill({ status: 503 });
            return route.fulfill({ contentType: "text/plain", body: "Original content" });
        }
        if (path === library + "/" + replacement.id + "/content") {
            reads.push(replacement.id);
            return route.fulfill({ contentType: "text/plain", body: "Library update" });
        }
        return route.fallback();
    });

    await page.goto("/execution-plans");
    const trigger = page
        .getByRole("row")
        .filter({ hasText: plan.name })
        .getByRole("button", { name: "Trigger", exact: true });
    const files = page.getByRole("dialog", { name: "Execution input files", exact: true });
    await trigger.press("Enter");
    const failure = page.getByRole("dialog", { name: "Operation failed" });
    await expect(failure).toContainText("Refresh the plan and try again");
    await expect(files).toHaveCount(0);
    await failure.getByRole("button", { name: "OK" }).press("Enter");
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(files).toContainText(original.name);
    const previews = files.getByRole("button", { name: "Attachment preview", exact: true });
    const file = files.locator('input[type="file"]');
    const restore = files.getByRole("button", { name: "Restore default file" });
    const preview = async (index: number, name: string, content: string, retry = false) => {
        const opener = previews.nth(index);
        await opener.press("Enter");
        const viewer = page.getByRole("dialog", { name, exact: true });
        if (retry) {
            await expect(viewer).toContainText("Cannot read attachment. Check access or retry.");
            await viewer.getByRole("button", { name: "Retry" }).press("Enter");
        }
        await expect(viewer).toContainText(content);
        await expect(viewer.getByRole("button", { name: "Retry" })).toHaveCount(0);
        await viewer.getByRole("button", { name: "Maximize", exact: true }).click();
        await expect(viewer).toHaveAttribute("data-full", "true");
        await viewer.getByRole("button", { name: "Restore", exact: true }).press("Enter");
        await expect(viewer).toHaveAttribute("data-full", "false");
        await expect(viewer).toContainText(content);
        await page.keyboard.press("Escape");
        await expect(viewer).toBeHidden();
        await expect(opener).toBeFocused();
    };
    await preview(0, original.name, "Original content", true);
    await file.setInputFiles(local);
    await expect(previews).toHaveCount(2);
    await preview(1, local.name, "Unsaved local content");
    expect(reads).toEqual([original.versionId, original.versionId]);
    await restore.press("Enter");
    await expect(file).toHaveValue("");
    await expect(previews).toHaveCount(1);
    await expect(restore).toHaveCount(0);

    await file.setInputFiles(local);
    const select = files.getByRole("button", { name: "Select from library" });
    await select.press("Enter");
    const picker = page.getByRole("dialog", { name: "Select from library" });
    await picker
        .getByRole("row")
        .filter({ hasText: replacement.name })
        .getByRole("button", { name: "Use this version" })
        .press("Enter");
    await expect(select).toBeFocused();
    await expect(file).toHaveValue("");
    await expect(files).toContainText(replacement.name + " · v2");
    await expect(previews).toHaveCount(2);
    await preview(1, replacement.name, "Library update");
    await preview(0, original.name, "Original content");
    expect(reads).toEqual([original.versionId, original.versionId, replacement.id, original.versionId]);
    await files.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
    await expect(files).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(files).toContainText(original.name);
    await expect(files).not.toContainText(replacement.name);
    await expect(previews).toHaveCount(1);
    await expect(restore).toHaveCount(0);
    await expect(file).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(files).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(manifests).toBe(3);
    expect(writes).toEqual([]);
});

test("an archived plan stays confirmed when page two fails and retry only rereads the list", async ({ page }) => {
    const { consoleFixture, workspace } = await import("../support/mock-console");
    await consoleFixture(page);
    const plans = `/api/v1/workspaces/${workspace.id}/execution-plans`;
    const plan = { id: randomUUID(), name: "Archive target", revision: 1, overlapPolicy: "QUEUE", archived: false };
    const first = Array.from({ length: 10 }, (_, i) => ({ ...plan, id: randomUUID(), name: `Earlier ${i}` }));
    const writes: unknown[] = [];
    const reads: string[] = [];
    let failRead = true;
    await page.route(`**${plans}**`, (route) => {
        const request = route.request();
        const { pathname, search, searchParams } = new URL(request.url());
        if (request.method() !== "GET") {
            writes.push([request.method(), pathname, request.postDataJSON()]);
            plan.archived = true;
            plan.revision++;
            return route.fulfill({ json: plan });
        }
        const current = Number(searchParams.get("page"));
        if (current === 2) reads.push(search);
        if (plan.archived && failRead)
            return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Plan read unavailable" } });
        return route.fulfill({
            json: { items: current === 2 ? [plan] : first, page: current, size: 10, total: 11, totalPages: 2 },
        });
    });
    await page.goto("/execution-plans");
    const section = page.locator('.vq-plan-section[aria-label="Plan list"]');
    const search = section.getByRole("searchbox");
    const current = section.locator('.vq-page[aria-current="page"]');
    await section.locator(".vq-page").filter({ hasText: "2" }).press("Enter");
    const archive = section.getByRole("button", { name: "Archive", exact: true });
    await archive.press("Enter");
    const confirm = page.getByRole("dialog", { name: "Archive execution plan?" });
    await confirm.getByRole("button", { name: "Confirm", exact: true }).press("Enter");
    const result = page.getByRole("dialog", { name: "Operation succeeded" });
    await expect(result).toContainText("Execution plan archived");
    await expect(section.locator('tbody [role="alert"]')).toContainText("Plan read unavailable");
    await result.getByRole("button", { name: "OK" }).press("Enter");
    await expect(search).toBeFocused();
    await expect(archive).toHaveCount(0);
    await expect(section.locator("tbody td")).toHaveCSS("height", "48px");
    await expect(current).toHaveText("1");
    failRead = false;
    await section.getByRole("button", { name: "Retry" }).press("Enter");
    await expect(search).toBeFocused();
    await expect(current).toHaveText("2");
    await expect(section.getByRole("cell", { name: "Archived", exact: true })).toBeVisible();
    await expect(archive).toHaveCount(0);
    expect(reads).toHaveLength(3);
    expect(new Set(reads).size).toBe(1);
    expect(writes).toEqual([["DELETE", `${plans}/${plan.id}`, { revision: 1 }]]);
});

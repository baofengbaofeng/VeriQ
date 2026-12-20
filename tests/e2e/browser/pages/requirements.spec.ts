import { tableDownload } from "../support/table-download";
import { createHash } from "node:crypto";
import { captureUploads } from "../support/attachment-uploads";
import { expect, test } from "@playwright/test";
import type { PlatformComponents } from "@veriq/contracts";
import { consoleFixture, pageData, workspace } from "../support/mock-console";

test("read-only requirement lists keep table download disabled", async ({ page }) => {
    await consoleFixture(page, "en", "VIEWER");
    const row = {
        documentId: crypto.randomUUID(),
        title: "Refund policy",
        key: "refund",
        revision: 1,
        sourceFormat: "MARKDOWN",
        createdAt: workspace.createdAt,
    };
    const detail = `**/requirement-documents/${row.documentId}`;
    await page.route("**/requirement-documents?*", (route) => route.fulfill({ json: pageData([row]) }));
    await page.route(detail, (route) => route.fulfill({ json: { ...row, markdown: "Seven days." } }));
    await page.route(`${detail}/case-links?*`, (route) =>
        route.fulfill({
            json: pageData([
                {
                    id: crypto.randomUUID(),
                    documentId: row.documentId,
                    caseName: "Refund boundary",
                    version: 1,
                    caseVersionId: crypto.randomUUID(),
                    location: { line: 2 },
                    status: "RETEST",
                },
            ]),
        }),
    );
    await page.goto("/resources/requirements");
    await expect(page.getByRole("cell", { name: row.title })).toBeVisible();
    await expect(page.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "View", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: row.title, exact: true });
    await expect(drawer.getByRole("table", { name: "Linked test cases" })).toContainText("Refund boundary");
    const links = drawer.locator(".vq-requirement-links");
    await expect(links.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
});

test("imports a requirement revision and opens its source in Agent", async ({ page }) => {
    await consoleFixture(page);
    const uploads = await captureUploads(page, "REQUIREMENT");
    const id = "11111111-2222-4333-8444-555555555555";
    const root = `/api/v1/workspaces/${workspace.id}/requirement-documents`;
    const longName = "r".repeat(178) + ".md";
    const data = {
        documentId: id,
        key: "REFUND",
        title: "Refund eligibility",
        revision: 1,
        attachmentCount: 1,
        parseStatus: "PARSED",
        sourceName: longName,
        sourceFormat: "MARKDOWN",
        sha256: "0".repeat(64),
        createdAt: "2026-12-04T10:00:00Z",
    };
    let imported = false;
    const session = {
        id: "11111111-2222-4333-8444-555555555557",
        workspaceId: workspace.id,
        archived: false,
        title: data.title,
        createdAt: data.createdAt,
    };
    await page.route("**/agent/sessions", (route) =>
        route.fulfill({ json: route.request().method() === "POST" ? session : pageData() }),
    );
    await page.route("**/agent/sessions/" + session.id, (route) => route.fulfill({ json: session }));
    let agentTurns = 0;
    const providerId = "11111111-2222-4333-8444-555555555560";
    const settings: PlatformComponents["schemas"]["AgentSettingsDTO"] = {
        defaultProviderId: providerId,
        agentProviderId: null,
        resolvedProviderId: providerId,
        providerStatus: "READY",
    };
    await page.route(`**/api/v1/workspaces/${workspace.id}/agent/settings`, (route) =>
        route.fulfill({ json: settings }),
    );
    await page.route(`**${root}**`, async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === "POST") {
            const upload = req.postDataJSON();
            expect(upload.key).toBe("REFUND");
            expect(upload.title).toBe(data.title);
            expect(uploads).toHaveLength(1);
            expect(uploads[0]?.sha256).toBe(createHash("sha256").update("# Refund policy\n\nSeven days").digest("hex"));
            expect(upload.file).toEqual({ ...uploads[0], name: longName, mediaType: "text/markdown" });
            expect(upload.requestId).toMatch(/^[a-f0-9-]{36}$/);
            imported = true;
            return route.fulfill({ json: data });
        }
        if (url.pathname === `${root}/${id}/case-links`)
            return route.fulfill({
                json: pageData([
                    {
                        id: "11111111-2222-4333-8444-555555555556",
                        caseName: "Refund boundary",
                        version: 1,
                        documentId: id,
                        caseVersionId: "11111111-2222-4333-8444-555555555557",
                        location: { line: 3 },
                        status: "RETEST",
                        manualEvidence: { id: "11111111-2222-4333-8444-555555555558", outcome: "PASSED" },
                        automatedEvidence: { id: "11111111-2222-4333-8444-555555555559", outcome: "FAILED" },
                    },
                ]),
            });
        if (url.pathname === `${root}/${id}`)
            return route.fulfill({
                json: {
                    ...data,
                    markdown: "# Refund policy\n\nSeven days",
                    automaticMarkdown: "# Refund policy\n\nSeven days",
                    editRevision: 0,
                    originalAvailable: true,
                    originals: [{ attachmentId: id, name: data.sourceName }],
                    source: {
                        lines: [
                            { line: 1, text: "# Refund policy" },
                            { line: 3, text: "Seven days" },
                        ],
                    },
                },
            });
        expect(url.searchParams.get("page")).toBe("1");
        expect(url.searchParams.get("size")).toBe("10");
        return route.fulfill({ json: pageData(imported ? [data] : []) });
    });
    await page.route(/\/agent\/sessions\/[^/]+\/turns(?:\/stream)?(?:\?|$)/, async (route) => {
        if (route.request().method() === "POST") agentTurns += 1;
        await route.fallback();
    });
    await page.goto("/resources/requirements");
    const table = page.getByRole("table", { name: "Requirement documents" });
    await expect(table).toContainText("No data");
    await page.getByRole("button", { name: "Import requirement", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Import requirement" });
    await dialog.getByLabel("Requirement Key").fill("refund");
    await expect(dialog.getByLabel("Requirement Key")).toHaveValue("REFUND");
    await dialog.getByLabel("Requirement title").fill(data.title);
    await dialog.getByLabel("File").setInputFiles({
        name: "oversize.md",
        mimeType: "text/markdown",
        buffer: Buffer.alloc(10 * 1024 * 1024 + 1, "x"),
    });
    await dialog.getByRole("button", { name: "Import", exact: true }).click();
    await expect(dialog.getByLabel("File")).toHaveAttribute("aria-invalid", "true");
    expect(imported).toBe(false);
    expect(uploads).toHaveLength(0);
    const file = dialog.locator('input[type="file"]');
    await file.setInputFiles([
        { name: longName, mimeType: "text/markdown", buffer: Buffer.from("# Refund policy\n\nSeven days") },
        { name: "unused.md", mimeType: "text/markdown", buffer: Buffer.from("Excluded") },
    ]);
    await dialog.getByRole("button", { name: "Remove unused.md" }).click();
    expect(await file.evaluate((el: HTMLInputElement) => Array.from(el.files ?? [], (f) => f.name))).toEqual([
        longName,
    ]);
    await dialog.getByRole("button", { name: "Import", exact: true }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(table.getByRole("columnheader", { name: "File", exact: true })).toHaveCount(0);
    await table.getByRole("button", { name: "1", exact: true }).hover();
    await expect(page.getByRole("tooltip")).toContainText(data.sourceName);
    await table.getByRole("button", { name: "View", exact: true }).click();
    const detail = page.getByRole("dialog", { name: data.title });
    await expect(detail).toContainText("Seven days");
    await expect(detail.getByRole("table", { name: "Linked test cases" })).toContainText("Needs retest");
    await expect(detail.getByRole("link", { name: "PASSED", exact: true })).toHaveAttribute(
        "href",
        /\/quality\/manual-tests/,
    );
    await expect(detail.getByRole("link", { name: "FAILED", exact: true })).toHaveAttribute("href", /\/reports\?/);
    await detail.getByRole("button", { name: "Design tests with Agent", exact: true }).click();
    await expect(page).toHaveURL(/\/resources\/requirements$/);
    await expect(detail).toBeHidden();
    const agent = page.getByRole("dialog", { name: "Agent", exact: true });
    await expect(agent).not.toContainText("Model ready");
    await expect(agent.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();
    expect(agentTurns).toBe(0);
});

test("shows a plain excerpt, unlinks the original case relation and stages requirement files for Agent", async ({
    page,
}) => {
    await consoleFixture(page);
    const documentId = "11111111-2222-4333-8444-555555555551";
    const inheritedDocumentId = "11111111-2222-4333-8444-555555555552";
    const caseLinkId = "11111111-2222-4333-8444-555555555553";
    const root = `/api/v1/workspaces/${workspace.id}/requirement-documents`;
    const detailPath = `${root}/${documentId}`;
    const title = "Refund policy";
    const originals = [
        { attachmentId: "11111111-2222-4333-8444-555555555554", name: "rules.md" },
        { attachmentId: "11111111-2222-4333-8444-555555555555", name: "cases.xlsx" },
    ];
    const automatic = [
        "# Refund policy",
        "## 需求来源",
        "1. rules.md\n2. cases.xlsx",
        "## 业务规则",
        "**文件 1　rules.md**",
        "**L2**\n> Seven days.",
    ].join("\n\n");
    const markdown = automatic.replace("Seven days.", "Fourteen days.");
    const row = {
        documentId,
        title,
        key: "REFUND",
        revision: 2,
        parseStatus: "PARSED",
        attachmentCount: originals.length,
        sourceName: "rules.md",
        sourceFormat: "MARKDOWN",
        sha256: "0".repeat(64),
        createdAt: "2026-12-04T10:00:00Z",
    };
    const link = {
        id: caseLinkId,
        documentId: inheritedDocumentId,
        caseName: "Refund boundary",
        version: 1,
        caseVersionId: "11111111-2222-4333-8444-555555555556",
        location: { line: 2 },
        status: "RETEST",
    };
    let deletes = 0;
    let listReads = 0;
    const submitted: PlatformComponents["schemas"]["AgentTurnSubmit"][] = [];
    let originalReads = 0;
    await page.route(`**${root}**`, (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        if (req.method() === "DELETE") {
            expect(path).toBe(`${root}/${inheritedDocumentId}/case-links/${caseLinkId}`);
            expect(req.postData()).toBeNull();
            deletes += 1;
            return route.fulfill({ json: {} });
        }
        if (path === detailPath)
            return route.fulfill({
                json: {
                    ...row,
                    originals,
                    originalAvailable: true,
                    markdown,
                    automaticMarkdown: automatic,
                    editedMarkdown: markdown,
                    editRevision: 1,
                },
            });
        if (path === `${detailPath}/case-links`)
            return route.fulfill({
                json: { ...pageData(deletes ? [] : [link]), size: Number(new URL(req.url()).searchParams.get("size")) },
            });
        if (path === `${detailPath}/original`) originalReads += 1;
        expect(path).toBe(root);
        listReads += 1;
        return route.fulfill({ json: pageData([{ ...row, linkedCaseCount: deletes ? 0 : 1 }]) });
    });
    const sessionId = "11111111-2222-4333-8444-555555555557";
    const session = { id: sessionId, workspaceId: workspace.id, archived: false, title, createdAt: row.createdAt };
    await page.route("**/agent/settings", (route) =>
        route.fulfill({
            json: {
                defaultProviderId: sessionId,
                agentProviderId: null,
                resolvedProviderId: sessionId,
                providerStatus: "READY",
            },
        }),
    );
    await page.route("**/agent/sessions", (route) =>
        route.fulfill({ json: route.request().method() === "POST" ? session : pageData() }),
    );
    await page.route(`**/agent/sessions/${sessionId}`, (route) => route.fulfill({ json: session }));
    await page.route(/\/agent\/sessions\/[^/]+\/turns(?:\/stream)?(?:\?|$)/, async (route) => {
        if (route.request().method() === "POST") {
            submitted.push(route.request().postDataJSON());
            return route.fulfill({ status: 409, json: { code: "STALE_REVISION", message: "The revision changed." } });
        }
        await route.fallback();
    });
    await page.goto("/resources/requirements");
    const listing = page.getByRole("table", { name: "Requirement documents" });
    await listing.getByRole("button", { name: "View", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: title, exact: true });
    await expect(drawer).toHaveCSS("width", "375px");
    const excerpt = drawer.locator(".vq-requirement-excerpt");
    await expect(excerpt).toHaveText("Fourteen days.");
    const viewFullText = excerpt.getByRole("button", { name: "View full text" });
    await expect(viewFullText).toHaveText("");
    await expect(viewFullText.locator("svg")).toBeVisible();
    const lastLine = await excerpt
        .locator("span")
        .first()
        .evaluate((text) => {
            const rects = text.getClientRects();
            return rects[rects.length - 1].toJSON();
        });
    const icon = await viewFullText.evaluate((button) => button.getBoundingClientRect().toJSON());
    expect(icon.x - lastLine.right).toBeGreaterThanOrEqual(0);
    expect(icon.x - lastLine.right).toBeLessThan(8);
    expect(icon.y + icon.height / 2).toBeGreaterThan(lastLine.top);
    expect(icon.y + icon.height / 2).toBeLessThan(lastLine.bottom);
    await viewFullText.click();
    const full = page.locator(".vq-requirement-dialog");
    await expect(full).toHaveAccessibleName(title);
    await expect(full.locator(".vq-dialog-intro")).toBeHidden();
    await expect(full.locator(".vq-requirement-markdown h1")).toHaveCount(0);
    await expect(full.locator(".vq-requirement-markdown")).toHaveCount(1);
    await expect(full.getByRole("heading", { name: "需求来源" })).toBeVisible();
    await expect(full.locator("ol").first()).toHaveText(/rules\.md[\s\S]*cases\.xlsx/);
    await expect(full).toHaveCSS("padding", "24px");
    const { width, height: viewHeight } = await full.evaluate((dialog) => dialog.getBoundingClientRect().toJSON());
    expect(width).toBeCloseTo((viewHeight * 5) / 3, 1);
    await full.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(full.locator(".monaco-editor")).toBeVisible({ timeout: 15000 });
    await expect(full).toHaveAccessibleName(title);
    expect(await full.evaluate((dialog) => dialog.getBoundingClientRect().height)).toBe(viewHeight);
    await full.getByRole("button", { name: "Cancel" }).click();
    await expect(full.locator("blockquote")).toHaveText("Fourteen days.");
    await full.press("Escape");
    await expect(viewFullText).toBeFocused();
    const files = drawer.getByRole("link", { name: /^Download / });
    await expect(files).toHaveCount(2);
    await expect(files.nth(1)).toHaveAttribute(
        "href",
        `${detailPath}/original?attachmentId=${originals[1].attachmentId}`,
    );
    await expect(drawer.locator(".vq-requirement-downloads")).toHaveCSS("border-top-width", "1px");
    await expect(drawer.getByRole("button", { name: "Assign manual test" })).toHaveCSS(
        "background-color",
        "rgba(0, 0, 0, 0)",
    );
    const cases = drawer.getByRole("table", { name: "Linked test cases" });
    const toolbar = drawer.locator(".vq-requirement-links .vq-data-table-toolbar");
    const download = toolbar.getByRole("button", { name: "Download", exact: true });
    const [file] = await Promise.all([page.waitForEvent("download"), download.click()]);
    const sheet = await tableDownload(page, file);
    const cells = sheet.flat().join("\n");
    expect(sheet[1].slice(0, 3)).toEqual(["Refund boundary · v1", "L2", "Needs retest"]);
    expect(cells).not.toContain(caseLinkId);
    expect(cells).not.toContain(link.caseVersionId);
    const search = toolbar.getByRole("searchbox");
    await search.fill("Refund");
    await toolbar.getByRole("button", { name: "All", exact: true }).click();
    await expect(search).toHaveValue("");
    for (const row of [
        ".vq-data-table-size, .vq-user-search",
        "button.vq-table-filter-button, .vq-data-table-download, .vq-icon-button",
    ]) {
        const centers = await toolbar.locator(row).evaluateAll((items) =>
            items.map((item) => {
                const rect = item.getBoundingClientRect();
                return rect.top + rect.height / 2;
            }),
        );
        expect(centers.length).toBeGreaterThanOrEqual(2);
        expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(1);
    }
    const viewport = drawer.locator(".vq-requirement-links .table-scroll");
    await expect.poll(() => viewport.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    const unlink = cases.locator("tbody tr td:last-child").getByRole("button", { name: "Unlink case version" });
    await expect(unlink).toBeVisible();
    const rightGap = async () =>
        (await viewport.evaluate((element) => element.getBoundingClientRect().right)) -
        (await unlink.evaluate((element) => element.getBoundingClientRect().right));
    const gap = await rightGap();
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(24);
    await viewport.evaluate((element) => {
        element.scrollLeft = element.scrollWidth;
    });
    expect(await viewport.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    expect(
        await drawer.locator(".vq-sheet-body").evaluate((element) => element.scrollWidth - element.clientWidth),
    ).toBe(0);
    expect(await rightGap()).toBeCloseTo(gap, 0);
    const confirm = page.getByRole("dialog", { name: "Unlink case version" });
    await unlink.click();
    await expect(confirm).toContainText("an earlier revision");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(unlink).toBeVisible();
    expect(deletes).toBe(0);
    const readsBeforeUnlink = listReads;
    await unlink.click();
    await confirm.getByRole("button", { name: "Unlink", exact: true }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(cases).toContainText("No data");
    await expect(download).toBeDisabled();
    expect(deletes).toBe(1);
    await expect.poll(() => listReads).toBeGreaterThan(readsBeforeUnlink);
    await drawer.getByRole("button", { name: "Design tests with Agent" }).click();
    const agent = page.getByRole("dialog", { name: "Agent", exact: true });
    await agent.getByRole("button", { name: "View context" }).click();
    await expect(agent.locator("dl dd").first()).toHaveText(markdown);
    for (const { name } of originals) {
        const remove = agent.getByRole("button", { name: `Remove ${name}`, exact: true });
        await remove.click();
        await expect(remove).toHaveCount(0);
    }
    await expect(page).toHaveURL(/\/resources\/requirements$/);
    expect(submitted).toHaveLength(0);
    expect(originalReads).toBe(0);
    await agent.locator("textarea").fill("Design tests from the edited requirement.");
    await agent.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => submitted.length).toBe(1);
    expect(submitted[0]).toMatchObject({ requirementDocumentId: documentId, requirementAttachmentIds: [] });
    expect(originalReads).toBe(0);
});

for (const format of ["Markdown", "Excel", "multiple files"]) {
    const excel = format === "Excel";
    const multiple = format === "multiple files";
    const firstLine = multiple ? 2 : 25001;
    test(`links a published case in a dialog and refreshes the open drawer (${format})`, async ({ page }) => {
        await consoleFixture(page, excel ? "zh" : "en");
        const root = `/api/v1/workspaces/${workspace.id}`;
        const documentId = "11111111-2222-4333-8444-555555555561";
        const detail = `${root}/requirement-documents/${documentId}`;
        const row = {
            documentId,
            title: "Refund policy",
            key: "REFUND",
            revision: 1,
            parseStatus: "PARSED",
            sourceName: excel ? "refund.xlsx" : multiple ? "a.md" : "refund.md",
            sourceFormat: excel ? "XLSX" : "MARKDOWN",
            attachmentCount: multiple ? 2 : 1,
            sha256: "0".repeat(64),
            createdAt: "2026-12-04T10:00:00Z",
        };
        const longText = `Seven days ${"Refund policy ".repeat(20)}end`;
        const lines = multiple
            ? [
                  { line: 2, text: `a.md line:1  ${longText}` },
                  { line: 3, text: "a.md#b.md line:1  Seven days" },
              ]
            : Array.from({ length: 40 }, (_, i) => ({ line: firstLine + i, text: longText }));
        const source = excel ? { worksheets: [{ sheet: "Rules", rows: [{ B2: longText }] }] } : { lines };
        const location = excel ? { sheet: "Rules", cell: "B2" } : { line: firstLine };
        const version = {
            id: "11111111-2222-4333-8444-555555555562",
            kind: "CASE",
            resourceName: "Refund boundary",
            versionNo: 3,
        };
        const link = {
            id: "11111111-2222-4333-8444-555555555563",
            documentId,
            caseVersionId: version.id,
            caseName: version.resourceName,
            version: 3,
            location,
            status: "LINKED",
        };
        let writes = 0;
        await page.route(`**${root}/resource-version-options?*`, (route) => {
            expect(new URL(route.request().url()).searchParams.get("kind")).toBe("CASE");
            return route.fulfill({ json: pageData([version]) });
        });
        await page.route(`**${root}/requirement-documents**`, (route) => {
            const req = route.request();
            const url = new URL(req.url());
            if (url.pathname === detail) return route.fulfill({ json: { ...row, source, markdown: "Seven days" } });
            if (url.pathname === `${detail}/case-links`) {
                if (req.method() === "POST") {
                    expect(req.postDataJSON()).toEqual({ caseVersionId: version.id, location });
                    writes++;
                    if (writes === 1)
                        return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Please retry." } });
                    return route.fulfill({ json: link });
                }
                const visible = writes === 2 && !url.searchParams.get("q") && url.searchParams.get("page") === "1";
                return route.fulfill({ json: pageData(visible ? [link] : []) });
            }
            return route.fulfill({ json: pageData([{ ...row, linkedCaseCount: writes === 2 ? 1 : 0 }]) });
        });
        await page.goto("/resources/requirements");
        const listing = page.getByRole("table", { name: excel ? "需求文档" : "Requirement documents" });
        await listing.getByRole("button", { name: excel ? "查看" : "View", exact: true }).click();
        const drawer = page.getByRole("dialog", { name: row.title });
        const search = drawer.getByRole("searchbox");
        await search.fill("unmatched");
        const name = excel ? "关联用例版本" : "Link case version";
        const trigger = drawer.getByRole("button", { name });
        const dialog = page.getByRole("dialog", { name, exact: true });
        const picker = dialog.getByRole("combobox");
        await trigger.click();
        await picker.click();
        await dialog.getByRole("option", { name: /Refund boundary/ }).click();
        await dialog.getByRole("button", { name: excel ? "取消" : "Cancel" }).click();
        await expect(search).toHaveValue("unmatched");
        expect(writes).toBe(0);
        if (excel) await search.clear();
        await trigger.click();
        await expect(picker).toHaveValue("");
        const summary = dialog.locator(".vq-requirement-source summary");
        const hint = dialog.locator(".vq-requirement-source .vq-field-hint");
        await expect(summary).toHaveCSS("font-weight", "600");
        await expect(hint).toBeVisible();
        await expect(hint).toContainText(excel ? "工作表名称和单元格地址" : "line number in the original");
        await summary.click();
        const preview = dialog.locator(".vq-requirement-source .monaco-editor");
        const line = preview.locator(".view-line").nth(excel ? 1 : 0);
        await expect(line).toHaveText(excel ? `B2  ${longText}` : `${firstLine}  ${lines[0].text}`, { timeout: 15000 });
        if (multiple) await expect(preview.locator(".view-line").nth(1)).toHaveText("3  a.md#b.md line:1  Seven days");
        await expect(hint).toBeVisible();
        expect(
            await hint.evaluate((element) => {
                const range = document.createRange();
                range.selectNodeContents(element);
                return range.getClientRects().length;
            }),
        ).toBe(1);
        const bounds = await preview.evaluate((element) => ({
            height: element.clientHeight,
            limit: Math.min(innerHeight / 4, 16 * parseFloat(getComputedStyle(document.documentElement).fontSize)),
        }));
        expect(bounds.height).toBeLessThanOrEqual(bounds.limit);
        if (excel || multiple) expect(bounds.height).toBeLessThan(100);
        else expect(bounds.height).toBeGreaterThanOrEqual(bounds.limit - 3);
        const lineLeft = () => line.evaluate((element) => element.getBoundingClientRect().left);
        const before = await lineLeft();
        await preview.hover();
        await page.mouse.wheel(300, 0);
        await expect.poll(lineLeft).toBeLessThan(before);
        await line.click({ position: { x: 150, y: 6 } });
        await page.keyboard.press("End");
        await expect.poll(lineLeft).toBeLessThan(before - 1000);
        expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        if (excel) {
            await dialog.getByRole("textbox", { name: "工作表" }).fill("Rules");
            await dialog.getByRole("textbox", { name: "单元格" }).fill("b2");
        } else {
            await dialog.getByRole("spinbutton", { name: "Line number" }).fill(String(firstLine));
        }
        await picker.click();
        await dialog.getByRole("option", { name: /Refund boundary/ }).click();
        const save = dialog.getByRole("button", { name: excel ? "保存" : "Save", exact: true });
        const ok = page.getByRole("button", { name: excel ? "确定" : "OK", exact: true });
        await save.click();
        await ok.click();
        await expect(picker).toHaveValue(/Refund boundary/);
        await save.click();
        await ok.click();
        await expect(dialog).toBeHidden();
        await expect(search).toHaveValue("");
        await expect(drawer.getByRole("table")).toContainText("Refund boundary · v3");
        await expect(drawer.getByRole("table")).toContainText(excel ? "Rules!B2" : `L${firstLine}`);
        await drawer.getByRole("button", { name: excel ? "关闭" : "Close", exact: true }).click();
        await expect(listing.locator("tbody .vq-requirement-count").last()).toHaveText("1");
        expect(writes).toBe(2);
    });
}

for (const zh of [false, true]) {
    test(`filters requirements from the standard menu and identifies submitters by UUID (${zh ? "zh" : "en"})`, async ({
        page,
    }) => {
        await consoleFixture(page, zh ? "zh" : "en");
        const root = `/api/v1/workspaces/${workspace.id}`;
        const name = zh ? "李明" : "Morgan";
        const members = [0, 1].map((index) => ({
            userId: `11111111-2222-4333-8444-55555555555${index}`,
            displayName: name,
            email: `member${index}@example.test`,
        }));
        let term: string | null = null;
        await page.route(`**${root}/members**`, (route) => {
            const params = new URL(route.request().url()).searchParams;
            term = params.get("q");
            const number = Number(params.get("page") || "1");
            return route.fulfill({
                json: { ...pageData([members[number - 1]]), page: number, total: 2, totalPages: 2 },
            });
        });
        let query = new URLSearchParams();
        await page.route(`**${root}/requirement-documents**`, (route) => {
            query = new URL(route.request().url()).searchParams;
            return route.fulfill({ json: pageData([]) });
        });
        await page.goto("/resources/requirements");
        const download = page.getByRole("button", { name: zh ? "下载" : "Download", exact: true });
        await expect(download).toBeDisabled();
        await page.getByRole("button", { name: zh ? "导入需求" : "Import requirement", exact: true }).click();
        await expect(page.getByRole("dialog").locator('input[type="file"]')).toHaveAccessibleName(zh ? "文件" : "File");
        await page.keyboard.press("Escape");
        const search = page.getByRole("searchbox", { name: zh ? "搜索需求文档" : "Search requirement documents" });
        await search.fill("refund");
        await expect.poll(() => query.get("q")).toBe("refund");
        const open = page.getByRole("button", { name: zh ? "筛选" : "Filter", exact: true });
        await open.click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        const status = page.getByRole("menuitem", { name: zh ? "解析状态" : "Parsing status", exact: true });
        await status.hover();
        for (const label of zh ? ["待解析", "解析失败"] : ["Pending parsing", "Parsing failed"]) {
            await page.getByRole("menuitemcheckbox", { name: label, exact: true }).click();
        }
        await expect.poll(() => query.get("parseStatuses")?.split(",").sort()).toEqual(["FAILED", "PENDING"]);
        await expect(status.locator(".vq-table-filter-count")).toHaveText("2");
        await page.keyboard.press("Escape");
        const submitters = page.getByRole("menuitem", {
            name: zh ? "需求提报人" : "Requirement submitter",
            exact: true,
        });
        await submitters.hover();
        const memberSearch = page.getByRole("searchbox", { name: zh ? "搜索工作区成员" : "Search workspace members" });
        await memberSearch.fill(name);
        await expect.poll(() => term).toBe(name);
        await page.getByRole("menuitem", { name: zh ? "加载更多" : "Load more", exact: true }).click();
        const options = page.getByRole("menuitemcheckbox", { name, exact: true });
        await expect(options).toHaveText([name, name]);
        await options.nth(1).hover();
        await expect(page.getByRole("tooltip")).toHaveText(members[1].userId);
        await options.nth(1).click();
        await expect.poll(() => query.get("submitterIds")).toBe(members[1].userId);
        await page.keyboard.press("ArrowUp");
        await expect(options.first()).toBeFocused();
        await expect(page.getByRole("tooltip")).toHaveText(members[0].userId);
        await page.keyboard.press("Space");
        await expect
            .poll(() => query.get("submitterIds")?.split(",").sort())
            .toEqual(members.map(({ userId }) => userId));
        expect(query.get("q")).toBe("refund");
        expect(query.get("page")).toBe("1");
        await expect(submitters.locator(".vq-table-filter-count")).toHaveText("2");
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await expect(open).toBeFocused();
        await page.getByRole("button", { name: zh ? "查看全部" : "All", exact: true }).click();
        await expect(search).toHaveValue("");
        await expect.poll(() => ["parseStatuses", "submitterIds", "q"].filter((key) => query.has(key))).toEqual([]);
    });
}

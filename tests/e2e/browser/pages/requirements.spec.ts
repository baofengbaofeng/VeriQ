import { createHash } from "node:crypto";
import { captureUploads } from "../support/attachment-uploads";
import { expect, test } from "../../support/interactive-test";
import type { PlatformComponents } from "@veriq/contracts";
import { consoleFixture, pageData, workspace } from "../support/mock-console";

test("retries the current requirement list, drawer and linked cases independently", async ({ page }) => {
    await consoleFixture(page);
    const row = {
        documentId: crypto.randomUUID(),
        title: "Refund rules",
        key: "refund",
        revision: 1,
        sourceFormat: "MARKDOWN",
        createdAt: workspace.createdAt,
    };
    const root = `/api/v1/workspaces/${workspace.id}/requirement-documents`;
    const detail = root + "/" + row.documentId;
    const reads = new Map<string, number>();
    await page.route(`**${root}**`, (route) => {
        const request = route.request();
        expect(request.method()).toBe("GET");
        const path = new URL(request.url()).pathname;
        const attempt = (reads.get(path) ?? 0) + 1;
        reads.set(path, attempt);
        if (attempt === 1) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Unavailable" } });
        if (path === root) return route.fulfill({ json: pageData([row]) });
        if (path === detail) return route.fulfill({ json: { ...row, markdown: "Seven days." } });
        return route.fulfill({ json: pageData([]) });
    });
    await page.goto("/resources/requirements");
    const retry = page.getByRole("alert").getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();
    await retry.press("Enter");
    const view = page.getByRole("button", { name: "View", exact: true });
    await view.press("Enter");
    const drawer = page.getByRole("dialog", { name: row.title, exact: true });
    await drawer.getByRole("button", { name: "Retry" }).click();
    await expect(drawer).toContainText("Seven days.");
    const links = drawer.locator(".vq-requirement-links");
    await expect(links.getByRole("table").getByRole("alert")).toContainText("Unavailable");
    await links.getByRole("button", { name: "Retry" }).press("Enter");
    await expect(links.getByRole("table")).toContainText("No data");
    await expect(links.getByRole("searchbox")).toBeFocused();
    await expect(drawer.getByRole("alert")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(view).toBeFocused();
    expect(Object.fromEntries(reads)).toEqual({ [root]: 2, [detail]: 2, [detail + "/case-links"]: 2 });
});

test("denied requirement details drop the selected title until the read succeeds", async ({ page }) => {
    await consoleFixture(page);
    const row = { documentId: crypto.randomUUID(), title: "Restricted revision", key: "restricted", revision: 1 };
    await page.route("**/requirement-documents?*", (route) => route.fulfill({ json: pageData([row]) }));
    let denied = true;
    await page.route(`**/requirement-documents/${row.documentId}`, (route) =>
        denied
            ? route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Forbidden" } })
            : route.fulfill({ json: { ...row, markdown: "Now available." } }),
    );
    await page.goto("/resources/requirements");
    await page.getByRole("button", { name: "View", exact: true }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByRole("alert")).toBeVisible();
    await expect(drawer).toHaveAccessibleName("Requirement documents");
    await expect(drawer).not.toContainText(row.title);
    await expect(drawer.locator(".vq-requirement-detail")).toHaveCount(0);
    denied = false;
    await drawer.getByRole("button", { name: "Retry" }).click();
    await expect(drawer).toHaveAccessibleName(row.title);
    await expect(drawer).toContainText("Now available.");
});

test("read-only requirements disable list download and omit linked case actions", async ({ page }) => {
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
    await expect(links.getByRole("button", { name: /^(Download|Link case version)$/ })).toHaveCount(0);
});

test("linked cases keep search and pagination on single lines and clear back to the first page", async ({ page }) => {
    await consoleFixture(page, "zh");
    const row = {
        documentId: crypto.randomUUID(),
        title: "退款申请",
        key: "REFUND",
        revision: 1,
        sourceFormat: "MARKDOWN",
        createdAt: workspace.createdAt,
    };
    const detail = `**/requirement-documents/${row.documentId}`;
    await page.route("**/requirement-documents?*", (route) => route.fulfill({ json: pageData([row]) }));
    await page.route(detail, (route) => route.fulfill({ json: { ...row, markdown: "退款规则" } }));
    await page.route(`${detail}/case-links?*`, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const current = Number(params.get("page"));
        const query = params.get("q");
        expect(params.has("sort")).toBe(false);
        const link = {
            id: crypto.randomUUID(),
            documentId: row.documentId,
            caseName: `${query ?? "全部"}用例 ${current}`,
            version: 1,
            caseVersionId: crypto.randomUUID(),
            location: { line: 2 },
            status: "RETEST",
        };
        return route.fulfill({
            json: { ...pageData([link]), page: current, size: 10, total: 123451, totalPages: 12346 },
        });
    });
    await page.goto("/resources/requirements");
    await page.getByRole("button", { name: "查看", exact: true }).click();
    const links = page.locator(".vq-requirement-links");
    const toolbar = links.locator(".vq-data-table-toolbar");
    const search = toolbar.getByRole("searchbox");
    const clear = toolbar.getByRole("button", { name: "清除搜索" });
    const pager = links.getByRole("navigation");
    await expect(links.getByRole("table")).toContainText("全部用例 1");
    await expect(toolbar.getByRole("button", { name: /^(排序|下载|查看全部)$/ })).toHaveCount(0);
    await expect(clear).toHaveCount(0);
    await search.fill("退款");
    await expect(links.getByRole("table")).toContainText("退款用例 1");
    await pager.getByRole("button", { name: "尾页" }).click();
    await expect(links.getByRole("table")).toContainText("退款用例 12346");
    await expect(pager.getByRole("button", { name: "下一页" })).toBeDisabled();
    const footer = links.locator(".vq-data-table-footer");
    expect(await footer.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    for (const selector of [
        ".vq-data-table-size, .vq-user-search, .vq-data-table-controls > .vq-icon-button",
        ".vq-data-table-count, .vq-pagination button",
    ]) {
        const centers = await links.locator(selector).evaluateAll((items) =>
            items.map((item) => {
                const rect = item.getBoundingClientRect();
                return rect.top + rect.height / 2;
            }),
        );
        expect(centers.length).toBeGreaterThanOrEqual(3);
        expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(1);
    }
    await pager.getByRole("button", { name: "12345", exact: true }).click();
    await expect(links.getByRole("table")).toContainText("退款用例 12345");
    await clear.click();
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();
    await expect(clear).toHaveCount(0);
    await expect(links.getByRole("table")).toContainText("全部用例 1");
    await expect(pager.getByRole("button", { name: "首页" })).toBeDisabled();
});

test("requirement rows show parsing badges and plain attachment counts", async ({ page }) => {
    await consoleFixture(page, "zh");
    const rows = ["PENDING", "PARSED", "FAILED"].map((parseStatus, index) => ({
        documentId: crypto.randomUUID(),
        key: `DOC-${index}`,
        title: `需求 ${index}`,
        revision: 1,
        sourceFormat: "MARKDOWN",
        createdAt: workspace.createdAt,
        parseStatus,
        attachmentCount: [0, 4, 2][index],
        linkedCaseCount: [undefined, 0, 2][index],
    }));
    await page.route("**/requirement-documents?*", (route) => route.fulfill({ json: pageData(rows) }));
    await page.goto("/resources/requirements");
    const table = page.getByRole("table", { name: "需求文档" });
    const badges = table.locator("tbody .vq-state");
    await expect(badges).toHaveText(["待解析", "已解析", "解析失败"]);
    expect(await badges.evaluateAll((tags) => tags.map((tag) => tag.getAttribute("data-tone")))).toEqual([
        "warning",
        "success",
        "danger",
    ]);
    const counts = table.locator("tbody tr td:nth-child(6)");
    await expect(counts).toHaveText(["0", "4", "2"]);
    await expect(counts.locator("*")).toHaveCount(0);
    await expect(table.locator("tbody tr td:nth-child(2) code")).toHaveText(["DOC-0", "DOC-1", "DOC-2"]);
    await expect(table.locator("tbody tr td:nth-child(7)")).toHaveText(["", "0", "2"]);
    await expect(table.locator("tbody tr td:nth-child(8)")).toHaveText(["", "", ""]);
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
    await dialog.getByRole("button", { name: "Attachment preview" }).last().click();
    await expect(page.getByRole("dialog").last().frameLocator("iframe").locator("body")).toContainText("Excluded");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Remove unused.md" }).click();
    expect(await file.evaluate((el: HTMLInputElement) => Array.from(el.files ?? [], (f) => f.name))).toEqual([
        longName,
    ]);
    await dialog.getByRole("button", { name: "Import", exact: true }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(table.getByRole("columnheader", { name: "File", exact: true })).toHaveCount(0);
    await expect(table.getByRole("button", { name: "1", exact: true })).toHaveCount(0);
    await table.getByRole("button", { name: "View", exact: true }).click();
    const detail = page.getByRole("dialog", { name: data.title });
    await expect(detail.getByText(data.sourceName, { exact: true })).toBeVisible();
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

test("limits the excerpt to 15 rendered lines and keeps the complete requirement available", async ({ page }) => {
    await consoleFixture(page, "zh");
    const row = {
        documentId: crypto.randomUUID(),
        title: "退款申请",
        key: "REFUND",
        revision: 1,
        sourceFormat: "MARKDOWN",
        parseStatus: "PARSED",
        createdAt: workspace.createdAt,
    };
    const detail = `**/requirement-documents/${row.documentId}`;
    const markdown = [
        "申请金额不得超过剩余可退金额。".repeat(12),
        ...Array.from({ length: 20 }, (_, i) => `记录 ${i + 1}`),
    ].join("\n");
    await page.route("**/requirement-documents?*", (route) => route.fulfill({ json: pageData([row]) }));
    await page.route(detail, (route) => route.fulfill({ json: { ...row, markdown } }));
    await page.route(`${detail}/case-links?*`, (route) => route.fulfill({ json: pageData([]) }));
    await page.goto("/resources/requirements");
    await page.getByRole("button", { name: "查看", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: row.title, exact: true });
    const excerpt = drawer.locator(".vq-requirement-excerpt");
    await expect(excerpt).toBeVisible();
    const text = await excerpt.locator(".vq-requirement-excerpt-text").evaluate((element) => ({
        ...element.getBoundingClientRect().toJSON(),
        lineHeight: parseFloat(getComputedStyle(element).lineHeight),
    }));
    expect(text.height / text.lineHeight).toBeCloseTo(15, 1);
    const view = excerpt.getByRole("button", { name: "查看全文" });
    const bounds = await excerpt.evaluate((element) => element.getBoundingClientRect().toJSON());
    const button = await view.evaluate((element) => element.getBoundingClientRect().toJSON());
    expect(button.right).toBeCloseTo(bounds.right, 0);
    expect(button.top).toBeGreaterThanOrEqual(text.bottom);
    expect(text.width).toBeCloseTo(bounds.width, 0);
    await expect(drawer.locator(".vq-data-table-download")).toHaveCount(0);
    await view.click();
    await expect(page.locator(".vq-requirement-markdown")).toContainText("记录 20");
    await page.keyboard.press("Escape");
    await expect(view).toBeFocused();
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
        caseName: "Refund boundary " + "W".repeat(140),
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
    await expect(drawer).toHaveCSS("width", "425px");
    const excerpt = drawer.locator(".vq-requirement-excerpt");
    await expect(excerpt).toHaveText("Fourteen days.");
    const viewFullText = excerpt.getByRole("button", { name: "View full text" });
    await expect(viewFullText).toHaveText("");
    await expect(viewFullText.locator("svg")).toBeVisible();
    const text = excerpt.locator(".vq-requirement-excerpt-text");
    const icon = await viewFullText.evaluate((button) => button.getBoundingClientRect().toJSON());
    expect(icon.right).toBeCloseTo(await excerpt.evaluate((element) => element.getBoundingClientRect().right), 0);
    expect(icon.top).toBeGreaterThanOrEqual(await text.evaluate((element) => element.getBoundingClientRect().bottom));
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
    await page.route("**/original?attachmentId=*", (route) =>
        route.fulfill({ contentType: "text/plain", body: "Preview content" }),
    );
    const viewOriginal = drawer.getByRole("button", { name: "Attachment preview" }).first();
    await viewOriginal.click();
    await expect(page.getByRole("dialog").last().frameLocator("iframe").locator("body")).toContainText(
        "Preview content",
    );
    await page.keyboard.press("Escape");
    await expect(viewOriginal).toBeFocused();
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
    const version = link.caseName + " · v1";
    await expect(cases.locator("tbody tr").first()).toContainText(version);
    await expect(cases.locator(".vq-state")).toHaveText("Needs retest");
    await expect(toolbar.getByRole("button", { name: /^(Download|Sort|All)$/ })).toHaveCount(0);
    const search = toolbar.getByRole("searchbox");
    await search.fill("Refund");
    await toolbar.getByRole("button", { name: "Clear search" }).press("Enter");
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();
    const viewport = drawer.locator(".vq-requirement-links .table-scroll");
    await expect.poll(() => viewport.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    const unlink = cases.locator("tbody tr td:last-child").getByRole("button", { name: "Unlink case version" });
    await expect(unlink).toBeVisible();
    const first = cases.locator("tbody tr td").nth(1);
    const caseName = first.getByRole("button");
    await caseName.focus();
    await expect(page.getByRole("tooltip")).toHaveText(version);
    await caseName.press("Enter");
    const fullVersion = page.getByRole("dialog", { name: "Case version", exact: true });
    await expect(fullVersion).toContainText(version);
    await page.keyboard.press("Escape");
    await expect(caseName).toBeFocused();
    const left = await first.evaluate((el) => el.getBoundingClientRect().left);
    const source = cases.locator("tbody tr td").nth(2);
    const beforeScroll = await source.evaluate((el) => el.getBoundingClientRect().left);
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
    expect(await first.evaluate((el) => el.getBoundingClientRect().left)).toBeCloseTo(left, 0);
    expect(await source.evaluate((el) => el.getBoundingClientRect().left)).toBeLessThan(beforeScroll);
    const room = await cases.locator("tbody tr").evaluate((tr) => {
        const name = tr.querySelector("td:nth-child(2)");
        if (!tr.lastElementChild || !name) throw new Error("Expected case version and unlink action");
        return tr.lastElementChild.getBoundingClientRect().left - name.getBoundingClientRect().right;
    });
    expect(room).toBeGreaterThanOrEqual(96);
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
    await expect(toolbar.locator(".vq-data-table-download")).toHaveCount(0);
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
        if (multiple) await page.addInitScript(() => localStorage.setItem("veriq.theme", "dark"));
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
                  { line: 103, text: "a.md#b.md line:1  Seven days" },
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
        await expect(summary.locator("..")).toHaveAttribute("open", "");
        const preview = dialog.locator(".vq-requirement-source .monaco-editor");
        const line = preview.locator(".view-line").nth(excel ? 1 : 0);
        const content = excel ? `B2  ${longText}` : lines[0].text;
        await expect(line).toHaveText(content, { timeout: 15000 });

        if (!excel) await expect(preview.locator(".line-numbers").first()).toHaveText(String(firstLine));
        if (multiple) {
            const second = preview.locator(".view-line").nth(1);
            await expect(second).toHaveText(lines[1].text);
            await expect(preview.locator(".line-numbers").nth(1)).toHaveText("103");
            expect((await second.boundingBox())?.x).toBe((await line.boundingBox())?.x);
            await second.dblclick({ position: { x: 60, y: 8 } });
            const copied = await preview.evaluate(() => {
                const clipboardData = new DataTransfer();
                document.activeElement?.dispatchEvent(
                    new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }),
                );
                return clipboardData.getData("text/plain");
            });
            expect(copied).toBe(lines[1].text);
        }
        await expect(hint).toBeVisible();
        expect(
            await hint.evaluate((element) => {
                const range = document.createRange();
                range.selectNodeContents(element);
                return range.getClientRects().length;
            }),
        ).toBe(1);
        const bounds = await dialog.evaluate((element) => element.getBoundingClientRect().toJSON());
        expect(bounds.width).toBe(800);
        expect(bounds.height).toBe(480);
        expect(await preview.evaluate((element) => element.clientHeight)).toBeGreaterThan(150);
        const locationInput = excel ? dialog.getByRole("textbox", { name: "工作表" }) : dialog.getByRole("spinbutton");
        const versionBox = picker.locator("..");
        expect((await locationInput.boundingBox())?.y).toBeCloseTo((await versionBox.boundingBox())?.y ?? 0, 0);
        expect(await dialog.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
        await summary.press("Space");
        await expect(preview).toBeHidden();
        await summary.click();
        await expect(line).toHaveText(content);
        const lineLeft = () => line.evaluate((element) => element.getBoundingClientRect().left);
        const before = await lineLeft();
        await line.hover({ position: { x: 150, y: 6 } });
        await expect(
            preview.locator(".monaco-scrollable-element:has(> .lines-content) > .scrollbar.horizontal .slider"),
        ).toBeVisible();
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
    test(`filters requirements from the standard menu by parsing status only (${zh ? "zh" : "en"})`, async ({
        page,
    }) => {
        await consoleFixture(page, zh ? "zh" : "en");
        const root = `/api/v1/workspaces/${workspace.id}`;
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
        const submitter = zh ? "需求提报人" : "Requirement submitter";
        await expect(page.getByRole("menuitem", { name: submitter, exact: true })).toHaveCount(0);
        expect(query.has("submitterIds")).toBe(false);
        expect(query.get("q")).toBe("refund");
        expect(query.get("page")).toBe("1");
        await page.keyboard.press("Escape");
        await expect(page.getByRole("columnheader", { name: submitter, exact: true })).toBeVisible();
        await expect(open).toBeFocused();
        await page.getByRole("button", { name: zh ? "查看全部" : "All", exact: true }).click();
        await expect(search).toHaveValue("");
        await expect.poll(() => ["parseStatuses", "submitterIds", "q"].filter((key) => query.has(key))).toEqual([]);
    });
}

async function resizeRequirementPreview(viewer: import("../../support/interactive-test").Locator, heading: string) {
    const text = viewer.frameLocator("iframe").getByRole("heading", { name: heading, exact: true });
    await expect(text).toBeVisible();
    await expect(viewer).toHaveCSS("width", "800px");
    await viewer.getByRole("button", { name: "Maximize", exact: true }).click();
    await expect(viewer).toHaveAttribute("data-full", "true");
    await expect(viewer).toHaveCSS("width", "1280px");
    await expect(viewer).toHaveCSS("height", "800px");
    await expect(text).toBeVisible();
    await viewer.getByRole("button", { name: "Restore", exact: true }).press("Enter");
    await expect(viewer).toHaveCSS("width", "800px");
    await expect(text).toBeVisible();
}

test("requirement import attachment preview round trip preserves edits and returns to the selected draft file", async ({
    page,
}) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await consoleFixture(page);
    const uploads = await captureUploads(page, "REQUIREMENT");
    const path = `/api/v1/workspaces/${workspace.id}/requirement-documents`;
    await page.route(`**${path}**`, (route) => {
        expect(route.request().method()).toBe("GET");
        expect(new URL(route.request().url()).pathname).toBe(path);
        return route.fulfill({ json: pageData([]) });
    });
    await page.goto("/resources/requirements");
    const open = page.getByRole("button", { name: "Import requirement", exact: true });
    await open.click();
    const dialog = page.getByRole("dialog", { name: "Import requirement", exact: true });
    const key = dialog.getByLabel("Requirement Key");
    const title = dialog.getByLabel("Requirement title");
    await key.fill("REFUND");
    await title.fill("Draft refund rules");
    const file = dialog.locator('input[type="file"]');
    const selected = {
        name: "rules #2.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# Refund extension\r\n\r\n十四天\r\n"),
    };
    await file.setInputFiles([{ ...selected, name: "rules.md", buffer: Buffer.from("# Basic refund") }, selected]);
    const files = dialog.getByRole("list", { name: "Selected files", exact: true });
    const row = files.getByRole("listitem").filter({ hasText: selected.name });
    const opener = row.getByRole("button", { name: "Attachment preview", exact: true });
    await opener.press("Enter");
    const viewer = page.getByRole("dialog", { name: selected.name, exact: true });
    await resizeRequirementPreview(viewer, "Refund extension");
    await expect(viewer.frameLocator("iframe").locator("body")).toContainText("十四天");
    const [download] = await Promise.all([
        page.waitForEvent("download"),
        viewer.getByRole("button", { name: "Download", exact: true }).press("Enter"),
    ]);
    expect(download.suggestedFilename()).toBe(selected.name);
    const { buffer } = await import("node:stream/consumers");
    expect(await buffer(await download.createReadStream())).toEqual(selected.buffer);
    await viewer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(viewer).toBeHidden();
    await expect(opener).toBeFocused();
    await expect(key).toHaveValue("REFUND");
    await expect(title).toHaveValue("Draft refund rules");
    await files.getByRole("button", { name: "Remove rules.md", exact: true }).click();
    await expect(files.getByRole("listitem")).toHaveCount(1);
    expect(await file.evaluate((input: HTMLInputElement) => Array.from(input.files ?? [], (f) => f.name))).toEqual([
        selected.name,
    ]);
    await opener.click();
    await expect(viewer.frameLocator("iframe").getByRole("heading", { name: "Refund extension" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
    await expect(dialog).toBeHidden();
    await expect(open).toBeFocused();
    expect(uploads).toHaveLength(0);
});

const revisionRetryTitle =
    "requirement original attachment preview round trip retries the selected revision and restores drawer focus";
test(revisionRetryTitle, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await consoleFixture(page);
    const root = `/api/v1/workspaces/${workspace.id}/requirement-documents`;
    const first = { attachmentId: crypto.randomUUID(), name: "rules.md" };
    const selected = { attachmentId: crypto.randomUUID(), name: "rules #2.md" };
    const row = {
        documentId: crypto.randomUUID(),
        title: "Refund requirements",
        key: "REFUND",
        revision: 2,
        sourceFormat: "MARKDOWN",
        sourceName: first.name,
        parseStatus: "PARSED",
        attachmentCount: 2,
        createdAt: workspace.createdAt,
    };
    const detail = root + "/" + row.documentId;
    const reads: string[] = [];
    await page.route(`**${root}**`, (route) => {
        const url = new URL(route.request().url());
        expect(route.request().method()).toBe("GET");
        if (url.pathname === root) return route.fulfill({ json: pageData([row]) });
        if (url.pathname === detail)
            return route.fulfill({
                json: { ...row, markdown: "Current excerpt", originalAvailable: true, originals: [first, selected] },
            });
        if (url.pathname === detail + "/case-links") return route.fulfill({ json: pageData([]) });
        expect(url.pathname).toBe(detail + "/original");
        reads.push(url.pathname + url.search);
        if (reads.length === 1) return route.fulfill({ status: 503, json: { code: "BUSY", message: "Try again" } });
        const heading =
            url.searchParams.get("attachmentId") === selected.attachmentId ? "Recorded extension" : "Recorded rules";
        return route.fulfill({ contentType: "text/markdown", body: "# " + heading });
    });
    await page.goto("/resources/requirements");
    const view = page.getByRole("button", { name: "View", exact: true });
    await view.press("Enter");
    const drawer = page.getByRole("dialog", { name: row.title, exact: true });
    for (const file of [selected, first]) {
        const link = page.getByRole("link", { name: "Download " + file.name, exact: true });
        const item = drawer.getByRole("listitem").filter({ has: link });
        await expect(item.getByRole("link")).toHaveAttribute(
            "href",
            detail + "/original?attachmentId=" + file.attachmentId,
        );
        const opener = item.getByRole("button", { name: "Attachment preview", exact: true });
        await opener.press("Enter");
        const viewer = page.getByRole("dialog", { name: file.name, exact: true });
        if (file === selected) {
            await expect(viewer.getByRole("alert")).toContainText("Cannot read attachment");
            await viewer.getByRole("button", { name: "Retry", exact: true }).press("Enter");
        }
        await resizeRequirementPreview(viewer, file === selected ? "Recorded extension" : "Recorded rules");
        await viewer.getByRole("button", { name: "Close", exact: true }).press("Enter");
        await expect(viewer).toBeHidden();
        await expect(opener).toBeFocused();
        await expect(drawer).toContainText("Current excerpt");
    }
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect(view).toBeFocused();
    expect(reads).toEqual(
        [selected, selected, first].map((file) => detail + "/original?attachmentId=" + file.attachmentId),
    );
});

import "./attachment-preview";
import { identityFixture } from "../support/control-session";
import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { inspectFieldFrames } from "../polish/geometry";
import { resizeDrawer } from "../support/resize-drawer";
import { serveFormPages } from "../support/form-pages";
import { chooseLanguage, chooseWorkspace, expectTabContentGap, signOut } from "../support/console-controls";
import { consoleFixture, membership, pageData, workspace } from "../support/mock-console";
/**
 * The drawer regression is split by pointer level, nested keyboard dismissal, original focus, and long hints,
 * ensuring one defect does not mask diagnostic results for other independent behaviors.
 * Cases compose actual components through the test entry, asserting real browser interaction without checking
 * source or style strings.
 * All selectors use roles, accessible names, or public field labels, and mouse actions do not skip hit testing.
 */
import { createHash, randomUUID } from "node:crypto";
import { tableDownload } from "../support/table-download";
import { expect, test, type Locator, type Page } from "../../support/interactive-test";

test.describe("browser language without a saved preference", () => {
    test.use({ locale: "zh-CN" });

    test("the title omits an unavailable workspace and uses the Chinese tagline", async ({ page }) => {
        await consoleFixture(page, "");
        await page.route("**/api/v1/workspaces?*", (route) => route.fulfill({ json: pageData() }));
        await page.goto("/account");
        await expect(page.locator(".vq-user-trigger")).toBeVisible();
        await expect(page).toHaveTitle("VeriQ · 用可复现的验证，支撑软件质量。");
        await page.goto("/component-preview");
        await expect(page).toHaveTitle("VeriQ · 用可复现的验证，支撑软件质量。");
    });
});

test("workspace paging and retry return the keyboard to the search field", async ({ page }) => {
    await consoleFixture(page);
    const second = { ...workspace, id: randomUUID(), name: "Another workspace" };
    let fail = true;
    await page.route("**/api/v1/workspaces?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        const number = Number(params.get("page"));
        if (number === 2 && fail) {
            fail = false;
            return route.fulfill({ status: 503 });
        }
        return route.fulfill({
            json: {
                ...pageData([membership(number === 2 ? second : workspace)]),
                size: 100,
                page: number,
                total: 101,
                totalPages: 2,
            },
        });
    });
    await page.goto("/account");
    const header = page.getByRole("banner");
    const picker = header.getByRole("combobox");
    await picker.press("ArrowDown");
    const more = header.getByRole("button", { name: "Load more" });
    const less = header.getByRole("button", { name: "Load less" });
    await more.press("Enter");
    const retry = header.getByRole("button", { name: "Retry Workspaces" });
    await expect(retry).toBeVisible();
    await expect(picker).toBeFocused();
    await retry.press("Enter");
    await expect(header.getByRole("option", { name: second.name })).toBeVisible();
    await expect(picker).toBeFocused();
    await less.press("Space");
    await expect(less).toBeHidden();
    await expect(picker).toBeFocused();
    await more.press("Enter");
    await expect(more).toBeHidden();
    await expect(picker).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(picker).toHaveAttribute("aria-expanded", "false");
    await expect(picker).toHaveValue(workspace.name);
});

test("tab titles follow each authorized workspace and the shared sign-in language", async ({ context, page }) => {
    const en = "Reproducible verification, reliable software quality.";
    const zh = "用可复现的验证，支撑软件质量。";
    const second = { ...workspace, id: randomUUID(), key: "second", name: "研发 & QA <2>" };
    await consoleFixture(context);
    await context.route("**/api/v1/workspaces?*", (route) =>
        route.fulfill({ json: pageData([workspace, second].map(membership)) }),
    );
    await page.goto("/account");
    await expect(page).toHaveTitle(`VeriQ · ${workspace.name} · ${en}`);
    const other = await context.newPage();
    await other.goto("/account");
    await chooseWorkspace(other, second.id);
    await other.reload();
    await expect(other).toHaveTitle(`VeriQ · ${second.name} · ${en}`);
    await chooseLanguage(page, "zh");
    await expect(page).toHaveTitle(`VeriQ · ${workspace.name} · ${zh}`);
    await expect(other).toHaveTitle(`VeriQ · ${second.name} · ${zh}`);
    await chooseLanguage(page, "en");
    await page.route("**/api/v1/me", (route) =>
        route.fulfill({ status: 401, json: { code: "AUTHENTICATION_REQUIRED" } }),
    );
    await signOut(page);
    await expect(page.locator(".vq-auth-tagline")).toHaveText(en);
    await expect(page).toHaveTitle(`VeriQ · ${en}`);
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "中文" }).click();
    await expect(page.locator(".vq-auth-tagline")).toHaveText(zh);
    await expect(page).toHaveTitle(`VeriQ · ${zh}`);
});

/**
 * * Revisions and queries sent by real forms are answered by the independent HTTP fixture, while other types
 * * continue to use each case's own transport boundary.
 */
/**
 * * Check the visible row range through real dropdowns, paging, search, and file download, ensuring special
 * * cells written to XLSX remain ordinary data and preserve quotes and newlines.
 */
test("data table shows the current range and downloads all matching rows across pages", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const initialPage = Promise.withResolvers<void>();
    const exportPage = Promise.withResolvers<void>();
    await page.route("**/fixture/data-table?*", async (route) => {
        await initialPage.promise;
        const params = new URL(route.request().url()).searchParams;
        const page = Number(params.get("page")),
            size = Number(params.get("size"));
        if (size === 100) await exportPage.promise;
        const rows = Array.from({ length: 12 }, (_, index) => ({
            name: "Record " + String(index + 1).padStart(2, "0"),
            note: index === 5 ? "=1+2" : index === 6 ? 'Value, "quoted"\nnew line' : "",
        })).filter((row) => row.name.includes(params.get("q") ?? ""));
        await route.fulfill({
            json: {
                items: rows.slice((page - 1) * size, page * size),
                total: rows.length,
                page,
                size,
                totalPages: Math.ceil(rows.length / size),
            },
        });
    });
    await page.goto("/tests/interaction-fixture.html?data-table");
    const table = page.getByRole("table", { name: "Example records" });
    await expect(table).toHaveAttribute("data-vq-table", "");
    const pager = page.getByRole("navigation", { name: "Example record pages" });
    await expect(table.getByRole("columnheader", { name: "Name" })).toBeVisible();
    await expect(table.getByRole("status")).toHaveAccessibleName(/Loading/);
    const tbody = table.locator("tbody");
    await expect(tbody.getByRole("row")).toHaveCount(1);
    const loadingHeight = await tbody.evaluate((body) => body.getBoundingClientRect().height);
    initialPage.resolve();
    await expect(table.getByRole("row")).toHaveCount(11);
    const size = page.getByRole("combobox", { name: "Rows per page" });
    const search = page.getByRole("searchbox", { name: "Search records" });
    const download = page.getByRole("button", { name: "Download", exact: true });
    await expect(size).toHaveCSS("border-width", "0px");
    const restingBackground = "rgba(0, 0, 0, 0)";
    await size.hover();
    await expect(size).toHaveCSS("background-color", restingBackground);
    await expect(size).toHaveCSS("filter", "none");
    await search.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(size).toBeFocused();
    await expect(size).toHaveCSS("background-color", restingBackground);
    const sizeMenu = page.getByRole("listbox");
    for (const theme of ["dark", "light"]) {
        await page.locator("html").evaluate((root, value) => (root.dataset.theme = value), theme);
        const tableBackground = await table
            .locator("xpath=ancestor::*[contains(@class, 'vq-data-table')][1]")
            .evaluate((container) => getComputedStyle(container).backgroundColor);
        await expect(size).toHaveCSS("background-color", restingBackground);
        await size.click();
        await expect(sizeMenu).toBeVisible();
        await expect(sizeMenu).toHaveCSS("background-color", tableBackground);
        await expect(page.locator('.vq-data-table-size > [data-state="open"]')).toHaveCSS(
            "background-color",
            restingBackground,
        );
        if (theme === "dark") await page.keyboard.press("Escape");
    }
    await expect(sizeMenu).toHaveCSS("border-radius", "6px");
    await expect(sizeMenu).toHaveCSS("padding-block-start", "4px");
    const secondSize = sizeMenu.getByRole("option").nth(1);
    await expect(secondSize).toHaveCSS("height", "36px");
    await expect(secondSize).toHaveCSS("margin-block-start", "0px");
    await sizeMenu.getByRole("option", { name: "5", exact: true }).click();
    const range = page.getByText("Showing 1 to 5 of 12 entries", { exact: true });
    await expect(range).toBeVisible();
    /**
     * * The left and right layout of the toolbar and footer is verified by coordinates, with the font size read
     * * from the same cell as the old table, avoiding rebuilding breakpoint styles in the test.
     */
    const [capacityBox, searchBox, downloadBox, rangeBox, pagerBox, tableBox] = await Promise.all(
        [size, search, download, range, pager, table].map((element) => element.boundingBox()),
    );
    if (!capacityBox || !searchBox || !downloadBox || !rangeBox || !pagerBox || !tableBox) {
        throw new Error("The table controls are missing from the rendered layout");
    }
    expect(capacityBox.x + capacityBox.width).toBeLessThan(searchBox.x);
    expect(searchBox.x + searchBox.width).toBeLessThan(downloadBox.x);
    expect(capacityBox.y + capacityBox.height).toBeLessThan(tableBox.y);
    expect(rangeBox.y).toBeGreaterThan(tableBox.y + tableBox.height);
    expect(rangeBox.x + rangeBox.width).toBeLessThan(pagerBox.x);
    const fontSize = await table.getByRole("cell", { name: "Record 01" }).evaluate((cell) => {
        return getComputedStyle(cell).fontSize;
    });
    for (const control of [size, search, download, range, pager.getByRole("button", { name: "Next" })]) {
        await expect(control).toHaveCSS("font-size", fontSize);
    }
    await expect(table.getByRole("row")).toHaveCount(6);
    await pager.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText("Showing 6 to 10 of 12 entries", { exact: true })).toBeVisible();
    await expect(pager.locator("[aria-current=page]")).toHaveText("2");
    await page.clock.setFixedTime(await page.evaluate(() => new Date(2026, 0, 2, 3, 4, 5).getTime()));
    const layout = () =>
        Promise.all([download, download.locator("svg"), search, table, pager].map((el) => el.boundingBox()));
    const icon = download.locator("svg path");
    const arrow = await icon.getAttribute("d");
    const beforeDownload = await layout();
    const completed = page.waitForEvent("download");
    await download.click();
    try {
        await expect(download).toBeDisabled();
        expect(await layout()).toEqual(beforeDownload);
        await expect(download).toHaveAttribute("aria-busy", "true");
        await expect(icon).toHaveCount(1);
        expect(await icon.getAttribute("d")).not.toBe(arrow);
        await expect(icon).toHaveCSS("animation-name", "vq-spin");
    } finally {
        exportPage.resolve();
    }
    const file = await completed;
    await expect(download).toBeEnabled();
    expect(await icon.getAttribute("d")).toBe(arrow);
    await expect(icon).toHaveCSS("animation-name", "none");
    expect(await layout()).toEqual(beforeDownload);
    expect(file.suggestedFilename()).toBe("Example-records-20260102-030405.xlsx");
    const sheet = await tableDownload(page, file);
    expect(sheet).toHaveLength(13);
    expect(sheet[0]).toEqual(["Name", "Note"]);
    expect(sheet[1]).toEqual(["Record 01", ""]);
    expect(sheet[6]).toEqual(["Record 06", "=1+2"]);
    expect(sheet[7]).toEqual(["Record 07", 'Value, "quoted"\nnew line']);
    expect(sheet[12]).toEqual(["Record 12", ""]);
    await expect(pager.locator("[aria-current=page]")).toHaveText("2");
    await search.fill("Record 12");
    await expect(pager.locator("[aria-current=page]")).toHaveText("1");
    await expect(page.getByText("Showing 1 to 1 of 1 entries", { exact: true })).toBeVisible();
    await expect(table.getByRole("cell", { name: "Record 12" })).toBeVisible();
    const [filtered] = await Promise.all([page.waitForEvent("download"), download.click()]);
    expect(await tableDownload(page, filtered)).toEqual([
        ["Name", "Note"],
        ["Record 12", ""],
    ]);
    const singleRowHeight = await tbody.evaluate((body) => body.getBoundingClientRect().height);
    expect(loadingHeight).toBeCloseTo(singleRowHeight);
    await search.fill("unmatched");
    await expect(page.getByText("Showing 0 to 0 of 0 entries", { exact: true })).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Name" })).toBeVisible();
    await expect(table.getByRole("cell", { name: "No data" })).toBeVisible();
    expect(await tbody.evaluate((body) => body.getBoundingClientRect().height)).toBeCloseTo(singleRowHeight);
    await expect(download).toBeDisabled();
    await expect(pager.getByRole("button", { name: "Next" })).toBeDisabled();
    await page.goto("/tests/interaction-fixture.html?data-table&viewer");
    await expect(table.getByRole("cell", { name: "Record 01" })).toBeVisible();
    await expect(download).toBeDisabled();
    await search.fill("Record 12");
    await expect(table.getByRole("cell", { name: "Record 12" })).toBeVisible();
});

test("workbook reuses the filter for every batch and discards incomplete downloads", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const batches: number[] = [];
    let fail = true;
    const downloads: string[] = [];
    page.on("download", (file) => downloads.push(file.suggestedFilename()));
    await page.route("**/fixture/data-table?*", async (route) => {
        const params = new URL(route.request().url()).searchParams;
        const number = Number(params.get("page"));
        const size = Number(params.get("size"));
        const q = params.get("q");
        if (size === 100) {
            expect(q).toBe("match");
            batches.push(number);
        }
        const total = q === "match" ? 205 : 206;
        const offset = (number - 1) * size;
        const items = Array.from({ length: Math.min(size, total - offset) }, (_, i) => ({
            name: "match " + (offset + i + 1),
            note: "001 <A> & +测试",
        }));
        if (fail && size === 100 && number === 2) items.pop();
        await route.fulfill({ json: { page: number, size, items, total, totalPages: Math.ceil(total / size) } });
    });
    await page.goto("/tests/interaction-fixture.html?data-table");
    await page.getByRole("searchbox").fill("match");
    await expect(page.getByText("Showing 1 to 10 of 205 entries")).toBeVisible();
    const download = page.getByRole("button", { name: "Download", exact: true });
    const arrow = await download.locator("svg path").getAttribute("d");
    await download.click();
    await expect(page.getByRole("alert")).toContainText("Could not export all rows");
    expect(await download.locator("svg path").getAttribute("d")).toBe(arrow);
    await expect(download).toBeEnabled();
    expect(downloads).toHaveLength(0);
    expect(batches).toEqual([1, 2]);
    fail = false;
    const [file] = await Promise.all([page.waitForEvent("download"), download.press("Enter")]);
    expect(batches).toEqual([1, 2, 1, 2, 3, 3, 2, 1]);
    const sheet = await tableDownload(page, file);
    expect(sheet.slice(1)).toEqual(Array.from({ length: 205 }, (_, i) => ["match " + (i + 1), "001 <A> & +测试"]));
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByText("Showing 1 to 10 of 205 entries")).toBeVisible();
});

for (const change of ["reorder", "replace", "revoke", "cancel"] as const) {
    test(`workbook rejects equal-count changes or loss of scope · ${change}`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        const original = Array.from({ length: 101 }, (_, i) => ({
            id: String(i + 1),
            name: "Row " + (i + 1),
            note: "sample",
        }));
        const changed = change === "reorder" ? [...original.slice(-1), ...original.slice(0, -1)] : [...original];
        if (change === "replace") changed[0] = { id: "102", name: "Row 102", note: "sample" };
        const hold = Promise.withResolvers<void>();
        const next = Promise.withResolvers<void>();
        const downloads: string[] = [];
        page.on("download", (file) => downloads.push(file.suggestedFilename()));
        let calls = 0;
        let retry = false;
        await page.route("**/fixture/data-table?*", async (route) => {
            const params = new URL(route.request().url()).searchParams;
            const number = Number(params.get("page"));
            const size = Number(params.get("size"));
            const exporting = size === 100 && !retry;
            if (exporting) calls++;
            if (exporting && calls === 2) {
                if (change === "revoke") return route.fulfill({ status: 403, json: { code: "FORBIDDEN" } });
                if (change === "cancel") {
                    next.resolve();
                    await hold.promise;
                }
            }
            const rows = exporting && calls > 1 ? changed : original;
            const items = rows.slice((number - 1) * size, number * size);
            await route.fulfill({ json: { items, page: number, size, total: 101, totalPages: Math.ceil(101 / size) } });
        });
        await page.goto("/tests/interaction-fixture.html?data-table");
        const button = page.getByRole("button", { name: "Download", exact: true });
        await button.click();
        if (change === "cancel") {
            await next.promise;
            try {
                await page.getByRole("searchbox").fill("Row");
                await expect(button).toBeEnabled();
            } finally {
                hold.resolve();
            }
        } else {
            await expect(page.getByRole("alert")).toContainText("Could not export all rows");
        }
        expect(downloads).toEqual([]);
        retry = true;
        const [file] = await Promise.all([page.waitForEvent("download"), button.press("Enter")]);
        expect((await tableDownload(page, file)).slice(1)).toEqual(original.map((item) => [item.name, item.note]));
        expect(downloads).toHaveLength(1);
        await expect(page.getByRole("alert")).toHaveCount(0);
    });
}

test("badge columns align by the largest group in one cell and update after filtering", async ({ page }) => {
    await page.route("**/fixture/data-table?*", (route) => {
        const grouped = new URL(route.request().url()).searchParams.get("q") === "group";
        return route.fulfill({
            json: pageData([
                { name: "First", note: "Ready", badges: ["Ready"] },
                { name: "Second", note: "Failed", badges: grouped ? ["Failed", "Retried"] : ["Failed"] },
            ]),
        });
    });
    await page.goto("/tests/interaction-fixture.html?data-table");
    const table = page.getByRole("table", { name: "Example records" });
    const header = table.getByRole("columnheader", { name: "Note" });
    const single = table.getByRole("cell", { name: "Ready" });
    const search = page.getByRole("searchbox", { name: "Search records" });
    await expect(single).toHaveCSS("text-align", "center");
    await expect(header).toHaveCSS("text-align", "center");
    await search.fill("group");
    const group = table.getByRole("cell").filter({ hasText: "Retried" });
    await expect(group).toBeVisible();
    for (const cell of [header, single, group]) await expect(cell).toHaveCSS("text-align", /^(start|left)$/);
    await expect(table.getByRole("cell", { name: "Open" }).first()).toHaveCSS("text-align", "end");
    await search.clear();
    await expect(group).toHaveCount(0);
    await expect(single).toHaveCSS("text-align", "center");
    await expect(header).toHaveCSS("text-align", "center");
});

test("wide tables keep both leading columns and the actions visible while the middle scrolls", async ({ page }) => {
    await page.route("**/fixture/data-table?*", (route) =>
        route.fulfill({
            json: {
                items: [{ name: "Example", note: "long note ".repeat(100) }],
                page: 1,
                size: 25,
                total: 1,
                totalPages: 1,
            },
        }),
    );
    await page.goto("/tests/interaction-fixture.html?data-table");
    const table = page.getByRole("table", { name: "Example records" });
    await expect(table.getByRole("cell", { name: "Example", exact: true })).toBeVisible();
    const measurements = await table.evaluate((element: HTMLTableElement) => {
        const scroller = element.parentElement;
        const header = element.tHead?.rows[0];
        const row = element.tBodies[0]?.rows[0];
        if (!scroller || !header || !row) throw new Error("The table needs a scroll area, header, and data row");
        const area = scroller.getBoundingClientRect();
        const measure = () =>
            [header, row].map(({ cells }) => ({
                first: cells[0].getBoundingClientRect().left,
                firstEnd: cells[0].getBoundingClientRect().right,
                second: cells[1].getBoundingClientRect().left,
                middle: cells[2].getBoundingClientRect().left,
                last: cells[cells.length - 1].getBoundingClientRect().right,
            }));
        const before = measure();
        scroller.scrollLeft = scroller.scrollWidth;
        return { before, after: measure(), scroll: scroller.scrollLeft, left: area.left, right: area.right };
    });
    expect(measurements.scroll).toBeGreaterThan(0);
    for (const [before, after] of measurements.before.map((before, i) => [before, measurements.after[i]])) {
        expect(Math.abs(before.first - measurements.left)).toBeLessThanOrEqual(1);
        expect(Math.abs(before.second - before.firstEnd)).toBeLessThanOrEqual(1);
        expect(Math.abs(before.last - measurements.right)).toBeLessThanOrEqual(1);
        expect(Math.abs(after.first - before.first)).toBeLessThanOrEqual(1);
        expect(Math.abs(after.second - before.second)).toBeLessThanOrEqual(1);
        expect(Math.abs(after.last - before.last)).toBeLessThanOrEqual(1);
        expect(after.middle).toBeCloseTo(before.middle - measurements.scroll);
    }
});

/**
 * * Strict-mode replay must not abort a subsequently mounted directory; verify real requests arrive and
 * * successfully display the empty list's header and row hint.
 */
test("resource directory loads after StrictMode effect replay", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const path = "/api/v1/workspaces/00000000-0000-4000-8000-000000000001/resources";
    let completedReads = 0;
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        expect(request.method()).toBe("GET");
        expect(url.pathname).toBe(path);
        expect(url.searchParams.get("kind")).toBe("DATASET");
        expect(url.searchParams.get("page")).toBe("1");
        expect(url.searchParams.get("size")).toBe("10");
        await route.fulfill({ json: { items: [], page: 1, size: 10, total: 0, totalPages: 0 } });
        completedReads++;
    });
    await page.goto("/tests/interaction-fixture.html?resource-directory");
    await expect(page.getByRole("columnheader", { name: "Name", exact: true })).toBeVisible({ timeout: 30000 });
    await expect(page.getByText("No data", { exact: true })).toBeVisible();
    expect(completedReads).toBeGreaterThan(0);
});

test("offline bundle choices and exports survive StrictMode effect replay", async ({ page }) => {
    const invoice = { id: "00000000-0000-4000-8000-000000000010", name: "Invoice" };
    const versions = [1, 2, 3].map((versionNo) => ({
        id: `00000000-0000-4000-8000-00000000011${versionNo}`,
        versionNo,
    }));
    const suite = { id: "00000000-0000-4000-8000-000000000011", name: "Checkout" };
    const environment = { id: "00000000-0000-4000-8000-000000000012", name: "Staging" };
    const suiteVersion = { id: "00000000-0000-4000-8000-000000000021", versionNo: 3 };
    const environmentVersion = { id: "00000000-0000-4000-8000-000000000022", versionNo: 5 };
    const exports: unknown[] = [];
    const bundleReads: string[] = [];
    const existing = {
        id: crypto.randomUUID(),
        workspaceId: "00000000-0000-4000-8000-000000000001",
        manifestSha256: "a".repeat(64),
        snapshotSha256: "b".repeat(64),
        validationStatus: "VALIDATED",
        createdAt: "2026-12-22T15:00:00Z",
    };
    const first = Array.from({ length: 10 }, () => ({ ...existing, id: crypto.randomUUID() }));
    const downloads: string[] = [];
    let denied = false;
    await page.route("**/api/v1/workspaces/*/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname.endsWith("/download")) {
            downloads.push(url.pathname);
            return route.fulfill({ contentType: "application/zip", body: "synthetic" });
        }
        if (url.pathname.endsWith("/bundles")) {
            if (request.method() === "POST") {
                exports.push(request.postDataJSON());
                denied = true;
                return route.fulfill({
                    status: 201,
                    json: { requestId: "export", data: { ...existing, id: crypto.randomUUID() } },
                });
            }
            bundleReads.push(url.search);
            if (denied)
                return route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Bundle listing denied" } });
            const number = Number(url.searchParams.get("page"));
            const items = number === 2 ? [existing] : first;
            return route.fulfill({
                json: { requestId: "list", data: { items, page: number, size: 10, total: 11, totalPages: 2 } },
            });
        }
        if (url.pathname.endsWith("/versions")) {
            if (url.pathname.includes(invoice.id)) {
                const matches = url.searchParams.get("q") === versions[1].id ? [versions[1]] : versions;
                return route.fulfill({ json: pageData(matches) });
            }
            const version = url.pathname.includes(environment.id) ? environmentVersion : suiteVersion;
            return route.fulfill({ json: pageData([version]) });
        }
        const kind = url.searchParams.get("kind");
        const rows =
            kind === "ENVIRONMENT" ? [environment] : kind === "SUITE" ? [suite] : kind === "CASE" ? [invoice] : [];
        return route.fulfill({ json: pageData(rows) });
    });
    await page.goto("/tests/interaction-fixture.html?bundle-workspace");
    const choice = (name: string) => page.getByRole("combobox", { name, exact: true });
    async function searchVersions(name: string, id: string, value: string) {
        const response = page.waitForResponse((r) => {
            const url = new URL(r.url());
            return url.pathname.endsWith(`/${id}/versions`) && url.searchParams.get("q") === value;
        });
        await page.getByRole("searchbox", { name, exact: true }).fill(value);
        const params = new URL((await response).url()).searchParams;
        expect(params.getAll("q")).toEqual([value]);
        expect(params.get("page")).toBe("1");
        expect(params.get("size")).toBe("10");
    }
    await choice("Resource").selectOption(invoice.id);
    const published = choice("Published version");
    const query = "a" + "𠮷".repeat(253);
    const requested = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname.endsWith(`/${invoice.id}/versions`) && url.searchParams.has("q");
    });
    const search = page.getByRole("searchbox", { name: "More versions", exact: true });
    await search.fill(query + "余");
    expect(new URL((await requested).url()).searchParams.getAll("q")).toEqual([query]);
    await expect(search).toHaveValue(query);
    await searchVersions("More versions", invoice.id, versions[1].id);
    await published.click();
    await expect(page.getByRole("option", { name: /^v2/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /^v[13]/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByRole("searchbox", { name: "More versions", exact: true }).clear();
    await published.click();
    for (const { versionNo } of versions) {
        await page.getByRole("option", { name: new RegExp("^v" + versionNo) }).click();
    }
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Add case versions" }).click();
    await expect(published).toBeFocused();
    await page.getByRole("button", { name: "Remove Invoice v2" }).press("Enter");
    await expect(page.getByRole("button", { name: "Remove Invoice v3" })).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.getByRole("button", { name: "Remove Invoice v1" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(published).toBeFocused();
    await expect(page.getByRole("list", { name: "Selected case versions" }).getByRole("listitem")).toHaveCount(0);
    await choice("Selection").selectOption("SUITE");
    await choice("Resource").selectOption(suite.id);
    await choice("Published version").click();
    await page.getByRole("option", { name: /^v3/ }).click();
    await choice("Published version").click();
    await expect(page.getByRole("tooltip")).toContainText(suiteVersion.id);
    await page.getByRole("option", { name: "Select", exact: true }).click();
    await expect(choice("Published version")).toHaveAttribute("data-placeholder", "");
    await choice("Published version").click();
    await page.getByRole("option", { name: /^v3/ }).click();
    await choice("Environment").selectOption(environment.id);
    await searchVersions("More environment versions", environment.id, "v5");
    await choice("Environment version").click();
    await page.getByRole("option", { name: /^v5/ }).click();
    const find = page.getByRole("searchbox", { name: "More bundles", exact: true });
    const pages = page.getByRole("navigation", { name: "More bundles", exact: true }).locator(".vq-page");
    await find.fill("validated");
    await expect.poll(() => bundleReads.at(-1)).toContain("q=validated");
    await pages.nth(1).press("Enter");
    const previous = page.getByRole("article").filter({ hasText: existing.id.slice(-12) });
    await expect(previous).toBeVisible();
    const submitted = bundleReads.at(-1);
    expect(submitted).toContain("page=2");
    await page.getByRole("button", { name: "Export signed bundle" }).click();
    await expect(page.getByRole("dialog")).toContainText("Bundle exported");
    expect(exports).toEqual([
        { suiteVersionId: suiteVersion.id, environmentVersionId: environmentVersion.id, validationStatus: "VALIDATED" },
    ]);
    await page.getByRole("dialog").getByRole("button", { name: "OK", exact: true }).press("Enter");
    const failure = page.getByRole("alert").filter({ hasText: "Bundle listing denied" });
    await expect(failure).toBeVisible();
    await expect(page.getByRole("article")).toHaveCount(0);
    await expect(pages).toHaveText(["1"]);
    expect(bundleReads.at(-1)).toBe(submitted);
    denied = false;
    await failure.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(previous).toBeVisible();
    await expect(find).toBeFocused();
    await expect(find).toHaveValue("validated");
    await expect(pages.nth(1)).toHaveAttribute("aria-current", "page");
    expect(bundleReads.at(-1)).toBe(submitted);
    expect(exports).toHaveLength(1);
    const control = previous.getByRole("button", { name: "Download", exact: true });
    const [file] = await Promise.all([page.waitForEvent("download"), control.press("Enter")]);
    try {
        expect(file.suggestedFilename()).toBe(`veriq-${existing.id}.zip`);
        expect(downloads).toEqual([`/api/v1/workspaces/${existing.workspaceId}/bundles/${existing.id}/download`]);
    } finally {
        await file.delete();
    }
});

test("offline bundle selection responds to revoked rights and stale versions", async ({ page }) => {
    const environment = { id: crypto.randomUUID(), name: "Staging" };
    const selected = { id: crypto.randomUUID(), name: "Checkout" };
    const version = { id: crypto.randomUUID(), versionNo: 2 };
    const target = { id: crypto.randomUUID(), versionNo: 5 };
    let failedList = "";
    const writes: string[] = [];
    await page.route("**/api/v1/workspaces/*/**", (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() !== "GET") {
            writes.push(url.pathname);
            return route.fulfill({ status: 403 });
        }
        if (url.pathname.endsWith("/bundles")) {
            return route.fulfill({ json: { requestId: "list", data: pageData([]) } });
        }
        const versions = url.pathname.endsWith("/versions");
        const env = versions ? url.pathname.includes(environment.id) : url.searchParams.get("kind") === "ENVIRONMENT";
        const label = versions
            ? env
                ? "More environment versions"
                : "More versions"
            : env
              ? "Environment"
              : "More resources";
        if (failedList === label)
            return route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: label + " unavailable" } });
        if (versions) return route.fulfill({ json: pageData([env ? target : version]) });
        const rows = [env ? environment : selected];
        return route.fulfill({ json: pageData(rows) });
    });
    await page.goto("/tests/interaction-fixture.html?bundle-workspace&permissions");
    const choice = (name: string) => page.getByRole("combobox", { name, exact: true });
    const action = (name: string) => page.getByRole("button", { name, exact: true });
    const submit = action("Export signed bundle");
    await expect(page.getByText("No bundles", { exact: true })).toBeVisible();
    await choice("Selection").selectOption("DRAFT");
    await choice("Resource").selectOption(selected.id);
    await choice("Environment").selectOption(environment.id);
    await choice("Environment version").click();
    await page.getByRole("option", { name: /^v5/ }).click();
    await expect(submit).toBeEnabled();
    await expect(page.getByText(/Unvalidated DSL snapshot/)).toBeVisible();
    await action("Revoke editing").press("Enter");
    await expect(submit).toBeDisabled();
    await expect(page.getByText(/Unvalidated DSL snapshot/)).toHaveCount(0);
    await expect(choice("Selection")).toHaveValue("CASE");
    await expect(choice("Resource")).toHaveValue("");
    await expect(choice("Selection").locator('option[value="DRAFT"]')).toHaveCount(0);
    await choice("Selection").selectOption("SUITE");
    await choice("Resource").selectOption(selected.id);
    await choice("Published version").click();
    await page.getByRole("option", { name: /^v2/ }).click();
    await expect(submit).toBeEnabled();
    for (const label of ["More environment versions", "Environment", "More versions", "More resources"]) {
        const env = label.toLowerCase().includes("environment");
        const trigger = choice(env ? "Environment version" : "Published version");
        failedList = label;
        await action("Reload choices").press("Enter");
        await expect(page.getByRole("alert")).toContainText(label + " unavailable");
        await expect(submit).toBeDisabled();
        await expect(trigger).not.toContainText(env ? "v5" : "v2");
        failedList = "";
        await action("Retry").press("Enter");
        await expect(page.getByRole("alert")).toHaveCount(0);
        await expect(page.getByRole("searchbox", { name: label, exact: true })).toBeFocused();
        await expect(trigger).toContainText(env ? "v5" : "v2");
        await expect(submit).toBeEnabled();
    }
    await action("Revoke downloads").press("Enter");
    await expect(page.getByText("Download permission required")).toBeVisible();
    await expect(page.getByRole("combobox")).toHaveCount(0);
    await expect(submit).toHaveCount(0);
    expect(writes).toEqual([]);
});

/**
 * * Place the read-only conversation in the real drawer, check list styling and long/short history scrolling,
 * * and retain behavior assertions for the compact control and pre-send draft.
 */
async function expectAgentPanelComposer(page: Page) {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const agentPath = `/api/v1/workspaces/${workspaceId}/agent`;
    const providerId = "00000000-0000-4000-8000-000000000002";
    const session = {
        id: "00000000-0000-4000-8000-000000000003",
        workspaceId,
        title: "Synthetic conversation",
        createdAt: "2026-01-01T00:00:00Z",
        archived: false,
    };
    const text =
        "A previously saved synthetic message that wraps in the Agent window and remains inside the opposite avatar.";
    const reply = [
        "Read the complete details before continuing. This reply wraps in the Agent " +
            "window, leaving room for the opposite avatar.",
        "",
        "- [Unordered entry](https://example.test/unordered)",
        "",
        "1. [Ordered entry](https://example.test/ordered)",
    ].join("\n");
    let turnCount = 1;
    const original = {
        attachmentId: "00000000-0000-4000-8000-000000000004",
        name: "history.txt",
        mediaType: "text/plain",
        sizeBytes: 12,
    };
    const originalPath =
        `${agentPath}/sessions/${session.id}/turns/` +
        `00000000-0000-4000-8000-000000000010/attachments/${original.attachmentId}`;
    let originalReads = 0;
    let originalAvailable = false;
    const historyPages: number[] = [];
    const unexpectedMethods: string[] = [];
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() !== "GET") {
            unexpectedMethods.push(request.method());
            return route.abort();
        }
        if (url.pathname === `${agentPath}/settings`) {
            return route.fulfill({
                json: {
                    defaultProviderId: providerId,
                    agentProviderId: null,
                    resolvedProviderId: providerId,
                    providerStatus: "READY",
                },
            });
        }
        if (url.pathname === `${agentPath}/sessions`) {
            const archived = url.searchParams.get("archived") === "true";
            return route.fulfill({
                json: {
                    items: archived ? [] : [session],
                    page: 1,
                    size: 25,
                    total: archived ? 0 : 1,
                    totalPages: archived ? 0 : 1,
                },
            });
        }
        if (url.pathname === `${agentPath}/sessions/${session.id}`) return route.fulfill({ json: session });
        if (url.pathname === originalPath) {
            originalReads++;
            if (!originalAvailable) return route.fulfill({ status: 503, body: "" });
            return route.fulfill({ contentType: "text/plain", body: "Saved report" });
        }
        if (url.pathname === `${agentPath}/sessions/${session.id}/tasks`) return route.fulfill({ json: { items: [] } });
        if (url.pathname === `${agentPath}/sessions/${session.id}/turns`) {
            expect(url.searchParams.get("size")).toBe("100");
            expect(url.searchParams.has("q")).toBe(false);
            const number = Number(url.searchParams.get("page"));
            historyPages.push(number);
            const turns = Array.from({ length: turnCount }, (_, index) => ({
                id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, "0")}`,
                text: index ? `Synthetic message ${index + 1}` : text,
                attachmentDetails: index ? [] : [original],
                reply,
                status: "COMPLETED",
                createdAt: session.createdAt,
            }));
            return route.fulfill({
                json: {
                    items: turns.slice((number - 1) * 100, number * 100),
                    page: number,
                    size: 100,
                    total: turns.length,
                    totalPages: Math.ceil(turns.length / 100),
                },
            });
        }
        return route.abort();
    });
    await page.goto("/tests/interaction-fixture.html?agent-appearance=panel");
    const drawer = page.getByRole("dialog", { name: "Agent" });
    await expect(drawer).toHaveCSS("width", "450px");
    const history = drawer.getByRole("list", { name: "Conversation history" });
    const turns = history.locator(":scope > li");
    const composer = drawer.locator("form.vq-agent-composer");
    const attachment = composer.getByRole("button", { name: "Add attachments", exact: true });
    const send = composer.getByRole("button", { name: "Send", exact: true });
    const expectComposerInset = async () => {
        const [drawerBox, composerBox] = await Promise.all([drawer.boundingBox(), composer.boundingBox()]);
        if (!drawerBox || !composerBox) throw new Error("The drawer and composer must be visible");
        const [attachBox, sendBox] = await Promise.all([attachment.boundingBox(), send.boundingBox()]);
        if (!attachBox || !sendBox) throw new Error("Attachment and send buttons must be visible");
        expect(attachBox.y).toBeCloseTo(sendBox.y, 0);
        const inset = drawerBox.y + drawerBox.height - composerBox.y - composerBox.height;
        expect(inset).toBeGreaterThanOrEqual(12);
        expect(inset).toBeLessThanOrEqual(36);
        return composerBox;
    };
    const picker = drawer.getByRole("button", { name: "Session history", exact: true });
    const create = drawer.getByRole("button", { name: "New conversation", exact: true });
    for (const theme of ["light", "dark"] as const) {
        await page.evaluate((mode) => (document.documentElement.dataset.theme = mode), theme);
        await expect(create).toBeVisible();
        await expect(create.locator("svg")).toHaveCSS("width", "16px");
    }
    await picker.press("Enter");
    const sessionHistory = drawer.getByRole("region", { name: "Session history" });
    await expect(sessionHistory).toBeFocused();
    await expectTabContentGap(sessionHistory.getByRole("tablist"), sessionHistory.getByRole("tabpanel"));
    const option = drawer.getByRole("button", { name: session.title, exact: true });
    await option.press("Enter");

    await expect(turns).toHaveCount(1);
    const [userBubble, agentBubble, userAvatar, agentAvatar] = await Promise.all([
        turns.first().locator(".vq-agent-user-text").boundingBox(),
        turns.first().locator(".vq-agent-reply-body").boundingBox(),
        turns.first().locator(".vq-agent-user .vq-avatar").boundingBox(),
        turns.first().locator(".vq-agent-reply .vq-agent-avatar").boundingBox(),
    ]);
    if (!userBubble || !agentBubble || !userAvatar || !agentAvatar) throw new Error("Both messages need avatars");
    expect(userBubble.x).toBeGreaterThanOrEqual(agentAvatar.x + agentAvatar.width);
    expect(agentBubble.x + agentBubble.width).toBeLessThanOrEqual(userAvatar.x);
    for (const name of ["Unordered entry", "Ordered entry"]) {
        const link = history.getByRole("link", { name, exact: true });
        const item = link.locator("..");
        await expect(link).toHaveCSS("text-decoration-line", "none");
        await expect(item).toHaveCSS("border-bottom-width", "0px");
        await expect(item).toHaveCSS("display", "list-item");
    }
    await expect(turns.last()).toHaveCSS("border-bottom-width", "0px");
    async function resizePreview(dialog: Locator, content: string) {
        await expect(dialog).toContainText(content);
        const bounds = requirePresent(await dialog.boundingBox());
        const viewport = requirePresent(page.viewportSize());
        await dialog.getByRole("button", { name: "Maximize", exact: true }).click();
        await expect(dialog).toHaveAttribute("data-full", "true");
        await expect(dialog).toHaveCSS("width", `${viewport.width}px`);
        await expect(dialog).toHaveCSS("height", `${viewport.height}px`);
        await expect(dialog).toContainText(content);
        await dialog.getByRole("button", { name: "Restore", exact: true }).press("Enter");
        await expect(dialog).toHaveAttribute("data-full", "false");
        await expect.poll(() => dialog.boundingBox()).toEqual(bounds);
        await expect(dialog).toContainText(content);
    }
    const preview = turns.first().getByRole("button", { name: "Attachment preview" });
    await preview.press("Enter");
    const viewer = page.getByRole("dialog", { name: original.name });
    await expect(viewer.getByRole("alert")).toContainText("Cannot read attachment");
    const failedReads = originalReads;
    expect(failedReads).toBeGreaterThan(0);
    originalAvailable = true;
    await viewer.getByRole("button", { name: "Retry", exact: true }).click();
    await resizePreview(viewer, "Saved report");
    expect(originalReads).toBe(failedReads + 1);
    await page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
    await expect(preview).toBeFocused();
    await expectComposerInset();
    const guidance =
        "Up to 10 TXT, Markdown, CSV, PNG or JPEG files at 10 MiB each. The model gets images and excerpts.";
    await expect(attachment).toHaveAccessibleDescription(guidance);
    const description = composer.getByText(guidance, { exact: true });
    await expect(description).toHaveCSS("position", "absolute");
    await expect(description).toHaveCSS("width", "1px");
    const tooltip = page.getByRole("tooltip").filter({ hasText: guidance });
    await page.mouse.move(0, 0);
    await expect(tooltip).toHaveCount(0);
    await attachment.hover();
    await expect(tooltip).toHaveText(guidance);
    await page.mouse.move(0, 0);
    await expect(tooltip).toHaveCount(0);
    await attachment.focus();
    await expect(tooltip).toHaveText(guidance);
    await attachment.blur();
    await expect(tooltip).toHaveCount(0);
    await expectComposerInset();
    if (page.viewportSize()?.width === 1280) {
        const [chooser] = await Promise.all([page.waitForEvent("filechooser"), attachment.click()]);
        const draft = "Unsent local draft";
        await chooser.setFiles({ name: "sample.txt", mimeType: "text/plain", buffer: Buffer.from(draft) });
        const files = composer.getByRole("list", { name: "Selected attachments", exact: true });
        await expect(files).toContainText("sample.txt");
        const local = files.getByRole("button", { name: "Attachment preview", exact: true });
        await local.click();
        const localDialog = page.getByRole("dialog", { name: "sample.txt", exact: true });
        await resizePreview(localDialog, draft);
        await localDialog.getByRole("button", { name: "Close", exact: true }).click();
        await expect(localDialog).toHaveCount(0);
        await expect(local).toBeFocused();
        expect(originalReads).toBe(failedReads + 1);
        await files.getByRole("button", { name: "Remove sample.txt", exact: true }).click();
        await expect(files).toHaveCount(0);
        const messageInput = composer.getByRole("textbox", { name: "Message", exact: true });
        await expect(messageInput).toBeFocused();
        await messageInput.fill(draft);
        const [batch] = await Promise.all([page.waitForEvent("filechooser"), attachment.press("Enter")]);
        await batch.setFiles(
            ["first.txt", "middle.txt", "last.txt"].map((name) => ({
                name,
                mimeType: "text/plain",
                buffer: Buffer.from(draft),
            })),
        );
        const expand = composer.getByRole("button", { name: "Show all 3 attachments" });
        await expect(files.getByRole("listitem")).toHaveCount(2);
        await expand.press("Enter");
        await expect(files.getByRole("listitem")).toHaveCount(3);
        const remove = (name: string) => files.getByRole("button", { name: "Remove " + name, exact: true });
        await remove("middle.txt").press("Enter");
        await expect(composer.getByRole("button", { name: "Collapse attachments" })).toHaveCount(0);
        await expect(remove("last.txt")).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(remove("first.txt")).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(files).toHaveCount(0);
        await expect(messageInput).toBeFocused();
        await expect(messageInput).toHaveValue(draft);
        await messageInput.clear();

        const setLanguage = (newValue: "en" | "zh") =>
            page.evaluate(
                (language) =>
                    window.dispatchEvent(new StorageEvent("storage", { key: "veriq.language", newValue: language })),
                newValue,
            );
        await setLanguage("zh");
        await composer.getByRole("button", { name: "添加附件", exact: true }).hover();
        await expect(page.getByRole("tooltip").filter({ hasText: "最多 10 个" })).toHaveText(
            "最多 10 个 TXT、Markdown、CSV、PNG 或 JPEG 文件，单个上限 10 MiB。模型会接收图片和文本摘录。",
        );
        await page.mouse.move(0, 0);
        await setLanguage("en");
    }

    const bubble = page.locator(".vq-agent-user-text").filter({ hasText: text });
    await expect(bubble).toHaveCSS("background-color", "rgb(70, 95, 255)");
    await expect(bubble.getByText(text, { exact: true })).toHaveCSS("color", "rgb(255, 255, 255)");
    const more = drawer.getByRole("button", { name: "More conversation actions", exact: true });
    await more.click();
    await expect(drawer.getByRole("menuitem")).toHaveText([
        "Rename conversation",
        "Refresh conversation",
        "Background tasks",
        "Archive conversation",
    ]);
    await drawer.getByRole("menuitem", { name: "Rename conversation", exact: true }).press("Escape");
    await expect(more).toBeFocused();
    await expect(composer.getByRole("button", { name: "Archive conversation" })).toHaveCount(0);
    await expect(drawer.getByRole("searchbox")).toHaveCount(0);
    await expect(drawer.getByRole("navigation", { name: "Conversation history" })).toHaveCount(0);
    await expect(composer).toHaveCSS("border-radius", "10px");
    await expect(composer.locator(".vq-agent-composer-footer")).toHaveCSS("padding-block", "7px");
    const followUp = composer.getByRole("combobox", { name: "Run follow-up" });
    for (const control of [attachment, followUp, send]) {
        await expect(control).toHaveCSS("height", "36px");
        await expect(control).toHaveCSS("width", "36px");
        await expect(control).toHaveText("");
        await expect(control.locator("svg")).toBeVisible();
    }
    await followUp.hover();
    // The focus hint on More can still be closing when the hover hint mounts.
    await expect(page.getByRole("tooltip")).toHaveText(["Run follow-up · Auto follow-up"]);
    await followUp.press("Enter");
    await expect(page.getByRole("option", { name: "Auto follow-up" })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Escape");
    await expect(followUp).toBeFocused();
    const message = page.getByRole("textbox", { name: "Message", exact: true });
    await message.fill("Unsaved draft");
    await expect(send).toBeEnabled();
    await more.press("Enter");
    await drawer.getByRole("menuitem", { name: "Rename conversation", exact: true }).press("ArrowDown");
    const refresh = drawer.getByRole("menuitem", { name: "Refresh conversation", exact: true });
    await expect(refresh).toBeFocused();
    await refresh.press("Escape");
    await expect(message).toHaveValue("Unsaved draft");

    turnCount = 18;
    await page.reload();
    await picker.click();
    await option.click();
    await expect(turns).toHaveCount(turnCount);
    await expect(turns.first()).toHaveCSS("border-bottom-width", "1px");
    await expect(turns.last()).toHaveCSS("border-bottom-width", "0px");
    const latest = turns.last();
    await expect(latest.getByText(`Synthetic message ${turnCount}`, { exact: true })).toBeVisible();
    const latestReply = latest.getByRole("link", { name: "Ordered entry", exact: true });
    await expect(latestReply).toBeInViewport();
    await expect(message).toBeInViewport();
    const reference = await expectComposerInset();
    const scroll = drawer.locator(".vq-agent-message-scroll");
    await expect.poll(() => scroll.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    await scroll.evaluate((node) => node.scrollTo({ top: node.scrollHeight, behavior: "instant" }));
    await expect(latestReply).toBeInViewport();
    const latestActions = latest.getByRole("button", { name: "Copy message", exact: true }).last();
    await expect(latestActions).toBeInViewport();
    const latestBox = await latestActions.boundingBox();
    if (!latestBox) throw new Error("The last turn's controls must be visible");
    expect(latestBox.y + latestBox.height).toBeLessThan(reference.y);
    await scroll.evaluate((node) => node.scrollTo({ top: 0, behavior: "instant" }));
    await expect(history.getByText(text, { exact: true })).toBeInViewport();
    expect((await expectComposerInset()).y).toBeCloseTo(reference.y, 1);
    const latestJump = drawer.getByRole("button", { name: "Jump to latest message", exact: true });
    await expect(latestJump).toBeVisible();
    await latestJump.press("Enter");
    await expect(latestReply).toBeInViewport();
    await expect(latestJump).toBeHidden();
    turnCount = 250;
    historyPages.length = 0;
    await page.reload();
    await picker.click();
    await option.click();
    await expect(turns.last().getByText("Synthetic message 250", { exact: true })).toBeVisible();
    expect(historyPages).toContain(3);
    expect(historyPages).not.toContain(2);
    await drawer.locator(".vq-agent-message-scroll").hover();
    await page.mouse.wheel(0, -100_000);
    await expect(history.getByRole("listitem").first()).toHaveAttribute("aria-setsize", "150");
    expect(await turns.count()).toBeLessThan(100);
    expect(historyPages).toContain(2);
    const messageAfterLoad = history.getByText("Synthetic message 201", { exact: true });
    await expect(messageAfterLoad).toBeInViewport();
    const copyBeforeScroll = turns
        .filter({ has: page.getByText("Synthetic message 201", { exact: true }) })
        .getByRole("button", { name: "Copy message" })
        .first();
    await copyBeforeScroll.focus();
    await drawer
        .locator(".vq-agent-message-scroll")
        .evaluate((element) => element.scrollTo({ top: element.scrollHeight, behavior: "instant" }));
    await expect(history.getByText("Synthetic message 250", { exact: true })).toBeInViewport();
    await expect(copyBeforeScroll).toBeFocused();
    expect(unexpectedMethods).toEqual([]);
}

for (const viewport of [
    { width: 1280, height: 800 },
    { width: 2048, height: 900 },
]) {
    const suffix = viewport.width === 1280 ? "" : " at a wide viewport";
    test(`Agent panel keeps its composer at the bottom and only separates conversation turns${suffix}`, async ({
        page,
    }) => {
        await page.setViewportSize(viewport);
        await expectAgentPanelComposer(page);
    });
}

/**
 * * In the test drawer use the real model dialog to check required rules, mouse and keyboard interaction, and
 * * capture the two nullable fields the adapter actually sends.
 */
test("Model settings dropdowns preserve missing selections and submit empty provider choices as null", async ({
    page,
}) => {
    await page.setViewportSize({ width: 1920, height: 800 });
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const workspacePath = `/api/v1/workspaces/${workspaceId}`;
    const settingsPath = `${workspacePath}/agent/settings`;
    const defaultProvider = "00000000-0000-4000-8000-000000000002";
    const disabledProvider = "00000000-0000-4000-8000-000000000003";
    const createdAt = "2026-01-01T00:00:00Z";
    const user = {
        id: "00000000-0000-4000-8000-000000000004",
        displayName: "Synthetic owner",
        email: "owner@example.test",
        createdAt,
    };
    const workspaceEntry = { id: workspaceId, key: "model-settings", name: "Model settings workspace", role: "OWNER" };
    const providerPages: number[] = [];
    let providerTotal = 102;
    let cleared = false;
    const responses: Record<string, unknown> = {
        [workspacePath]: { ...workspaceEntry, workspaceId, createdAt, revision: 1, archived: false },
        "/api/v1/setup": { initialized: true },
        "/api/v1/me": identityFixture(user),
        "/api/v1/workspaces": {
            items: [{ ...workspaceEntry, workspaceId: workspaceEntry.id, archived: false, createdAt }],
            page: 1,
            size: 25,
            total: 1,
            totalPages: 1,
        },
        "/api/v1/notifications": { items: [], unreadCount: 0, readThrough: "fixture" },
        [`${workspacePath}/agent/sessions`]: { items: [], page: 1, size: 25, total: 0, totalPages: 0 },
    };
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === "/api/v1/notifications/stream") {
            return route.fulfill({
                contentType: "text/event-stream",
                body: 'event: inbox\ndata: {"revision":"1"}\n\n',
            });
        }
        if (url.pathname === settingsPath && request.method() === "GET") {
            return route.fulfill({
                json: {
                    defaultProviderId: cleared ? null : defaultProvider,
                    agentProviderId: cleared ? null : disabledProvider,
                    resolvedProviderId: null,
                    providerStatus: cleared ? "UNCONFIGURED" : "UNAVAILABLE",
                },
            });
        }
        if (url.pathname === settingsPath && request.method() === "PUT") {
            cleared = true;
            return route.fulfill({
                json: { ...request.postDataJSON(), resolvedProviderId: null, providerStatus: "UNCONFIGURED" },
            });
        }
        if (url.pathname === `${workspacePath}/ai/providers` && request.method() === "GET") {
            expect(url.searchParams.get("size")).toBe("100");
            if (url.searchParams.has("q")) {
                expect(url.searchParams.get("q")).toBe("Needle");
                expect(url.searchParams.get("page")).toBe("1");
                return route.fulfill({
                    json: {
                        items: [{ id: "needle", name: "Needle provider", model: "remote-result", enabled: true }],
                        page: 1,
                        size: 100,
                        total: 1,
                        totalPages: 1,
                    },
                });
            }
            providerPages.push(Number(url.searchParams.get("page")));
            const next = url.searchParams.get("page") === "2";
            const items = next
                ? [
                      { id: defaultProvider, name: "Paged provider", model: "synthetic-model", enabled: true },
                      {
                          id: "00000000-0000-4000-8000-000000000005",
                          name: "Additional provider",
                          model: "synthetic-model",
                          enabled: true,
                      },
                  ]
                : [
                      { id: disabledProvider, name: "Disabled provider", model: "synthetic-model", enabled: false },
                      ...Array.from({ length: 99 }, (_, index) => ({
                          id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, "0")}`,
                          name: `Provider ${index + 1}`,
                          model: "synthetic-model",
                          enabled: true,
                      })),
                  ];
            return route.fulfill({
                json: {
                    items,
                    page: next ? 2 : 1,
                    size: 100,
                    total: providerTotal,
                    totalPages: Math.ceil(providerTotal / 100),
                },
            });
        }
        if (url.pathname === workspacePath + "/ai/providers/" + disabledProvider)
            return route.fulfill({
                json: { id: disabledProvider, name: "Disabled provider", model: "synthetic-model", enabled: false },
            });
        if (url.pathname === workspacePath + "/ai/providers/" + defaultProvider)
            return route.fulfill({
                json: { id: defaultProvider, name: "Paged provider", model: "synthetic-model", enabled: true },
            });
        const data = responses[url.pathname];
        return data ? route.fulfill({ json: data }) : route.abort();
    });
    await page.goto("/workspaces?tab=agent-settings&workspaceId=" + workspaceId);
    const dialog = page.locator("form.vq-agent-settings");
    const workspace = dialog.getByRole("combobox", { name: "Workspace default provider", exact: true });
    const conversation = dialog.getByRole("combobox", { name: "Conversation provider", exact: true });
    const descriptions = [
        [
            workspace,
            "Workspace default provider",
            "Choose the workspace default or select No default provider to clear it.",
        ],
        [
            conversation,
            "Conversation provider",
            "Choose a provider for conversations or inherit the workspace default.",
        ],
    ] as const;
    for (const [field, name, description] of descriptions) {
        const label = dialog.locator("label").filter({ has: page.getByText(name, { exact: true }) });
        const marker = label.getByText("*", { exact: true });
        const hint = dialog.getByText(description, { exact: true });
        await expect(field).toHaveAccessibleDescription(description);
        await expect.soft(field).toHaveAttribute("aria-required", "true", { timeout: 500 });
        await expect.soft(marker).toHaveCSS("color", "rgb(166, 45, 45)", { timeout: 500 });
        await expect(hint).toHaveCSS("font-size", "12px");
        const [fieldBox, hintBox] = await Promise.all([field.boundingBox(), hint.boundingBox()]);
        if (!fieldBox || !hintBox) throw new Error("The provider field and its hint must be visible");
        expect(hintBox.y).toBeGreaterThanOrEqual(fieldBox.y + fieldBox.height);
        const [dialogBox, controlBox] = await Promise.all([
            label.locator("..").boundingBox(),
            field.locator("..").boundingBox(),
        ]);
        if (!dialogBox || !controlBox) throw new Error("Model field and its provider control must be visible");
        expect(controlBox.x - dialogBox.x).toBeCloseTo(
            dialogBox.x + dialogBox.width - controlBox.x - controlBox.width,
            1,
        );
    }
    await expect(workspace).toHaveValue("Paged provider synthetic-model");
    await expect(conversation).toHaveValue("Disabled provider synthetic-model");
    await workspace.press("Enter");
    const options = page.getByRole("listbox");
    const disabledOption = options.getByRole("option", { name: "Disabled provider synthetic-model" });
    const headers = options.locator(".vq-option-header > span");
    await expect(headers).toHaveText(["Provider", "Model", ""]);
    await expect(headers.last()).toHaveCSS("width", "50px");
    await expect(disabledOption).toBeDisabled();
    await expect(disabledOption.locator(":scope > span")).toHaveText(["Disabled provider", "synthetic-model"]);
    await expect(disabledOption).toHaveCSS("display", "grid");
    await expect(options.locator("..")).toHaveCSS("padding-inline", "6px");
    await expect(disabledOption).toHaveCSS("padding-inline", "6px");
    const menuStarts = await disabledOption
        .locator(":scope > span")
        .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().left));
    expect(
        await headers.evaluateAll((cells) => cells.slice(0, -1).map((cell) => cell.getBoundingClientRect().left)),
    ).toEqual(menuStarts);
    await page.keyboard.press("Escape");
    await expect(workspace.locator("..").locator(".vq-option-summary")).toHaveText("Paged provider · synthetic-model");
    await expect(options).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(workspace).toBeFocused();
    await expect(workspace.locator("..")).toHaveCSS("outline-style", "none");

    await expect(dialog.getByRole("searchbox")).toHaveCount(0);
    await expect(dialog.getByRole("navigation", { name: "More providers" })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Load less", exact: true })).toHaveCount(0);
    expect(providerPages).not.toContain(2);
    await workspace.click();
    await dialog.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Load less", exact: true })).toBeEnabled();
    await workspace.click();
    await expect(options.getByRole("option", { name: "Additional provider synthetic-model" })).toBeVisible();
    await dialog.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Load less", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(workspace).toHaveValue("Paged provider synthetic-model");
    await workspace.click();
    await expect(options.getByRole("option", { name: "Additional provider synthetic-model" })).toHaveCount(0);
    // The menu must be above the workspace form and receive real pointer events.
    await options.getByRole("option", { name: "No default provider", exact: true }).click({ trial: true });
    await workspace.fill("Needle");
    await expect(options.getByRole("option", { name: "Needle provider remote-result", exact: true })).toBeVisible();
    await expect(options.getByRole("option", { name: "Provider 1 synthetic-model", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
    await options.getByRole("option", { name: "No default provider", exact: true }).click();
    await conversation.click();
    await options.getByRole("option", { name: "Inherit workspace default", exact: true }).press("Enter");

    const saveRequest = page.waitForRequest(
        (request) => new URL(request.url()).pathname === settingsPath && request.method() === "PUT",
    );
    await dialog.getByRole("button", { name: "Save model settings", exact: true }).click();
    expect((await saveRequest).postDataJSON()).toEqual({ defaultProviderId: null, agentProviderId: null });
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    await expect(result.getByText("Model settings saved", { exact: true })).toBeVisible();
    await result.getByRole("button", { name: "OK", exact: true }).click();
    providerTotal = 100;
    await page.reload();
    await expect(workspace).toHaveValue("No default provider");
    await expect(conversation).toHaveValue("Inherit workspace default");
    await workspace.click();
    await expect(dialog.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Load less", exact: true })).toHaveCount(0);
});

/**
 * Conversation selection reads the simulated API through the real page; additions and removals change only
 * the loaded page, and search is always answered by the server.
 */
test("Conversation history loads batches of 100 and searches on the server", async ({ page }) => {
    const historyBatch = Promise.withResolvers<void>();
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const base = `/api/v1/workspaces/${workspaceId}`;
    const createdAt = "2026-01-01T00:00:00Z";
    const user = { id: "owner", displayName: "Synthetic owner", email: "owner@example.test", createdAt };
    const requested: { page: number; q: string | null }[] = [];
    let total = 101;
    const session = (id: string, title: string) => ({ id, title, createdAt, archived: false });
    const last = session("last-session", "Conversation on second batch");
    const data: Record<string, unknown> = {
        "/api/v1/setup": { initialized: true },
        "/api/v1/me": identityFixture(user),
        "/api/v1/workspaces": {
            items: [
                {
                    workspaceId,
                    key: "combo",
                    name: "Combobox workspace",
                    role: "OWNER",
                    archived: false,
                    createdAt,
                },
            ],
            page: 1,
            size: 100,
            total: 1,
            totalPages: 1,
        },
        "/api/v1/notifications": { items: [], unreadCount: 0, readThrough: "fixture" },
        [`${base}/agent/settings`]: {
            defaultProviderId: null,
            agentProviderId: null,
            resolvedProviderId: null,
            providerStatus: "READY",
        },
        [`${base}/agent/sessions/last-session`]: last,
        [`${base}/agent/sessions/last-session/turns`]: { items: [], page: 1, size: 25, total: 0, totalPages: 0 },
    };
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/v1/notifications/stream")
            return route.fulfill({
                contentType: "text/event-stream",
                body: 'event: inbox\ndata: {"revision":"1"}\n\n',
            });
        if (url.pathname === `${base}/agent/sessions`) {
            if (url.searchParams.get("archived") === "true")
                return route.fulfill({ json: { items: [], page: 1, size: 25, total: 0, totalPages: 0 } });
            expect(url.searchParams.get("size")).toBe("100");
            const number = Number(url.searchParams.get("page"));
            const q = url.searchParams.get("q");
            requested.push({ page: number, q });
            if (q) {
                expect(q).toBe("Remote query");
                expect(number).toBe(1);
            }
            if (number === 2) await historyBatch.promise;
            const items = q
                ? [session("remote-only", "Server matched title")]
                : number === 2
                  ? [last]
                  : Array.from({ length: 100 }, (_, i) => session(`session-${i}`, `Conversation ${i + 1}`));
            return route.fulfill({
                json: {
                    items,
                    page: number,
                    size: 100,
                    total: q ? 1 : total,
                    totalPages: q ? 1 : Math.ceil(total / 100),
                },
            });
        }
        return data[url.pathname] ? route.fulfill({ json: data[url.pathname] }) : route.abort();
    });
    await page.goto("/notifications");
    await page.getByRole("banner").getByRole("button", { name: "Open Agent window", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Agent", exact: true });
    const history = sheet.getByRole("button", { name: "Session history", exact: true });
    const field = sheet.getByRole("searchbox", { name: "Search conversations", exact: true });
    await history.click();
    const options = sheet.getByRole("list", { name: "Conversations", exact: true });
    await expect(options.getByRole("button")).toHaveCount(100);
    await expect(sheet.getByRole("navigation")).toHaveCount(0);
    await expect(sheet.getByRole("button", { name: "Load less", exact: true })).toHaveCount(0);
    expect(requested.some((request) => request.page === 2)).toBe(false);
    const moreSessions = sheet.getByRole("button", { name: "Load more", exact: true });
    await moreSessions.scrollIntoViewIfNeeded();
    const originalLayout = await Promise.all([moreSessions.boundingBox(), options.boundingBox()]);
    await moreSessions.click();
    try {
        await expect(moreSessions).toHaveAttribute("aria-busy", "true");
        await expect(moreSessions).toBeDisabled();
        expect(await Promise.all([moreSessions.boundingBox(), options.boundingBox()])).toEqual(originalLayout);
    } finally {
        historyBatch.resolve();
    }
    await expect(options.getByRole("button")).toHaveCount(101);
    await sheet.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(options.getByRole("button")).toHaveCount(100);
    await expect(options.getByRole("button", { name: last.title, exact: true })).toHaveCount(0);
    await expect(sheet.getByRole("button", { name: "Load less", exact: true })).toHaveCount(0);
    await field.fill("Remote query");
    await expect(options.getByRole("button", { name: "Server matched title", exact: true })).toBeVisible();
    await expect(options.getByRole("button")).toHaveCount(1);
    await expect(sheet.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
    expect(requested).toContainEqual({ page: 1, q: "Remote query" });
    await field.press("Escape");
    await expect(options).toHaveCount(0);
    await expect(sheet).toBeVisible();
    await expect(history).toBeFocused();
    await history.press("Enter");
    await field.fill("");
    await sheet.getByRole("button", { name: "Load more", exact: true }).click();
    await options.getByRole("button", { name: last.title, exact: true }).click();
    await expect(sheet.locator(".vq-agent-thread-title")).toHaveText(last.title);
    await expect(sheet.getByRole("button", { name: "More conversation actions", exact: true })).toBeVisible();
    total = 100;
    await page.reload();
    await expect(sheet).toBeVisible();
    await history.click();
    await expect(sheet.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
    await expect(sheet.getByRole("button", { name: "Load less", exact: true })).toHaveCount(0);
});

/**
 * The compact picker keeps archived sessions searchable and paginated after removing the width switch.
 */
test("Agent picker can browse archived sessions and still rename and archive an active conversation", async ({
    page,
}) => {
    const base = "/api/v1/workspaces/00000000-0000-4000-8000-000000000001/agent";
    const reads: { archived: boolean; page: number }[] = [];
    const archives: string[] = [];
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === base + "/settings") return route.fulfill({ json: { providerStatus: "READY" } });
        if (route.request().method() === "DELETE" && url.pathname.startsWith(base + "/sessions/")) {
            archives.push(url.pathname);
            return route.fulfill({ json: {} });
        }
        if (url.pathname.endsWith("/turns") || url.pathname.endsWith("/tasks"))
            return route.fulfill({ json: { items: [], page: 1, size: 100, total: 0, totalPages: 0 } });
        if (url.pathname.startsWith(base + "/sessions/"))
            return route.fulfill({
                json: { id: url.pathname.split("/").at(-1), title: "Active conversation 1", archived: false },
            });
        if (url.pathname !== base + "/sessions") return route.abort();
        expect(url.searchParams.get("size")).toBe("100");
        const archived = url.searchParams.get("archived") === "true";
        const number = Number(url.searchParams.get("page"));
        reads.push({ archived, page: number });
        const q = url.searchParams.get("q");
        if (q) expect(q).toBe("missing");
        const count = q ? 0 : number === 1 ? 100 : 1;
        return route.fulfill({
            json: {
                items: Array.from({ length: count }, (_, index) => ({
                    id: `${archived}-${number}-${index}`,
                    title: `${archived ? "Archived" : "Active"} conversation ${(number - 1) * 100 + index + 1}`,
                    archived,
                    createdAt: "2026-01-01T00:00:00Z",
                })),
                page: number,
                size: 100,
                total: q ? 0 : 101,
                totalPages: q ? 0 : 2,
            },
        });
    });
    await page.goto("/tests/interaction-fixture.html?agent-appearance=page");
    const picker = page.getByRole("searchbox", { name: "Search conversations", exact: true });
    const history = page.getByRole("button", { name: "Session history", exact: true });
    const more = page.getByRole("button", { name: "More conversation actions", exact: true });
    const archiveFilter = page.getByRole("tab", { name: "Archived conversations", exact: true });
    const options = page.getByRole("list", { name: "Conversations", exact: true }).getByRole("button");
    await history.click();
    await expect(options).toHaveCount(100);
    await expect(options.first()).toHaveAccessibleName("Active conversation 1");
    await page.getByRole("button", { name: "Active conversation 1", exact: true }).click();
    await more.click();
    await page.getByRole("menuitem", { name: "Rename conversation", exact: true }).click();
    const rename = page.getByRole("dialog", { name: "Rename conversation", exact: true });
    await expect(rename).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(rename.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(rename.getByRole("textbox", { name: "Conversation title", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(rename).toBeHidden();
    await expect(more).toBeFocused();
    const archiveButton = page.getByRole("menuitem", { name: "Archive conversation", exact: true });
    await more.click();
    await archiveButton.click();
    const archive = page.getByRole("dialog", { name: "Archive conversation", exact: true });
    await expect(archive).toBeVisible();
    await archive.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(archives).toEqual([]);
    await more.click();
    await archiveButton.click();
    await archive.getByRole("button", { name: "Archive conversation", exact: true }).click();
    await expect(archive).toHaveCount(0);
    expect(archives).toEqual([base + "/sessions/false-1-0"]);

    await expect(archiveFilter).toHaveAttribute("aria-selected", "true");
    await page.getByRole("tab", { name: "Recent", exact: true }).click();
    await expect(options.first()).toHaveAccessibleName("Active conversation 1");
    await archiveFilter.click();
    await expect(archiveFilter).toHaveAttribute("aria-selected", "true");
    await expect(options.first()).toHaveAccessibleName("Archived conversation 1");
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(options).toHaveCount(101);
    await page.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(options).toHaveCount(100);
    expect(reads).toContainEqual({ archived: true, page: 2 });
    expect(reads).not.toContainEqual({ archived: false, page: 2 });
    await picker.fill("missing");
    await expect(page.getByText("No conversations found", { exact: true })).toBeVisible();
    await expect(options).toHaveCount(0);
});

for (const mode of ["light", "dark", "forced"] as const) {
    test(`tabs, text fields and Select keep their resting styles on focus in ${mode} mode`, async ({ page }) => {
        if (mode === "forced") await page.emulateMedia({ forcedColors: "active" });
        await page.goto("/tests/interaction-fixture.html?focus");
        if (mode === "dark") await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
        const selected = page.getByRole("tab", { name: "Basic information" });
        const members = page.getByRole("tab", { name: "Members" });
        const restingSelected = await selected.evaluate((element) => ({
            background: getComputedStyle(element).backgroundColor,
            color: getComputedStyle(element).color,
        }));
        const restingMembers = await members.evaluate((element) => ({
            background: getComputedStyle(element).backgroundColor,
            color: getComputedStyle(element).color,
        }));
        await members.focus();
        await expect(members).toBeFocused();
        await expect(members).toHaveCSS("background-color", restingMembers.background);
        await expect(members).toHaveCSS("color", restingMembers.color);
        await selected.press("ArrowRight");
        await expect(members).toBeFocused();
        await expect(members).toHaveCSS("outline-style", "none");
        await expect(members).toHaveCSS("background-color", restingMembers.background);
        await expect(members).toHaveCSS("color", restingMembers.color);
        await expect(selected).toHaveAttribute("aria-selected", "true");
        await expect(selected).toHaveCSS("background-color", restingSelected.background);
        await expect(selected).toHaveCSS("color", restingSelected.color);
        await members.press("ArrowLeft");
        await expect(selected).toBeFocused();
        await expect(selected).toHaveCSS("background-color", restingSelected.background);
        await expect(selected).toHaveCSS("color", restingSelected.color);

        const search = page.getByRole("searchbox", { name: "Search synthetic items" });
        const searchFrame = page.locator(".vq-user-search");
        const restingSearch = await searchFrame.evaluate((el) => {
            const style = getComputedStyle(el);
            return { fill: style.backgroundColor, border: style.borderColor };
        });
        await search.click();
        await expect(search).toBeFocused();
        await expect(searchFrame).toHaveCSS("background-color", restingSearch.fill);
        if (mode !== "forced") await expect(searchFrame).toHaveCSS("border-color", restingSearch.border);
        await expect(search).toHaveCSS("outline-style", "none");
        await search.press("Tab");
        await expect(page.getByRole("textbox", { name: "Synthetic name" })).toBeFocused();
        for (const label of ["Synthetic email", "Synthetic description"]) {
            const field = page.getByRole("textbox", { name: label });
            await expect(field).toHaveCSS("padding-inline", "12px");
            const resting = await field.evaluate((el) => {
                const style = getComputedStyle(el);
                return { fill: style.backgroundColor, border: style.border };
            });
            await field.click();
            await expect(field).toBeFocused();
            await expect(field).toHaveCSS("background-color", resting.fill);
            if (mode !== "forced") await expect(field).toHaveCSS("border", resting.border);
            await expect(field).toHaveCSS("outline-style", "none");
            await expect(field).toHaveCSS("box-shadow", "none");
        }

        const selector = page.getByRole("combobox", { name: "Synthetic select" });
        const restingSelector = await selector.evaluate((el) => {
            const style = getComputedStyle(el);
            return { fill: style.backgroundColor, border: style.borderColor };
        });
        await page.getByRole("button", { name: "Synthetic dropdown" }).press("Tab");
        await expect(selector).toBeFocused();
        await expect(selector).toHaveCSS("background-color", restingSelector.fill);
        if (mode !== "forced") await expect(selector).toHaveCSS("border-color", restingSelector.border);
        await expect(selector).toHaveCSS("outline-style", "none");
        await selector.press("Enter");
        const popup = page.getByRole("listbox");
        const expandedTrigger = page.locator(".vq-select-trigger[data-state='open']");
        await expect(expandedTrigger).toHaveCSS("background-color", restingSelector.fill);
        if (mode !== "forced") await expect(expandedTrigger).toHaveCSS("border-color", restingSelector.border);
        const beta = popup.getByRole("option", { name: "Beta" });
        await beta.hover();
        if (mode !== "forced") {
            const hoverFill = mode === "dark" ? "rgba(255, 255, 255, 0.05)" : "rgb(243, 244, 246)";
            await expect(beta).toHaveCSS("background-color", hoverFill);
        }
        await page.keyboard.press("ArrowUp");
        await expect(popup.getByRole("option", { name: "Alpha", exact: true })).toBeFocused();
        await page.keyboard.press("ArrowDown");
        await expect(beta).toBeFocused();
        await page.mouse.move(0, 0);
        await expect(beta).toHaveCSS("background-color", /^rgba\(\d+, \d+, \d+, 0\)$/);
        await beta.press("Enter");
        await expect(selector).toBeFocused();
        await expect(selector).toContainText("Beta");
        await expect(selector.locator(".vq-dropdown-check")).toHaveCount(0);
        await expect(selector).toHaveCSS("background-color", restingSelector.fill);
        await selector.click();
        await expect(beta.locator(".vq-dropdown-check")).toBeVisible();
        await expect(beta).toHaveCSS("background-color", /^rgba\(\d+, \d+, \d+, 0\)$/);
    });
}

/**
 * Pointer hover changes the option background. Moving focus with the arrow keys keeps the resting style.
 * Measure overlay padding, option spacing, and trigger height.
 */
for (const type of ["dropdown", "select"] as const) {
    test(`menu backgrounds follow pointer hover in ${type}`, async ({ page }) => {
        await page.goto("/tests/interaction-fixture.html?focus");
        const trigger = page.getByRole(type === "select" ? "combobox" : "button", { name: `Synthetic ${type}` });
        const role = type === "select" ? "option" : "menuitemcheckbox";
        const alpha = page.getByRole(role, { name: "Alpha" });
        const beta = page.getByRole(role, { name: "Beta" });
        const disabled = page.getByRole(role, { name: "Disabled option" });
        const triggerBox = await trigger.boundingBox();
        if (!triggerBox) throw new Error("The closed menu trigger must be visible");
        await trigger.click();
        const popup = page.getByRole(type === "select" ? "listbox" : "menu");
        await expect(popup).toHaveCSS("padding-block-start", "8px");
        await expect(popup).toHaveCSS("padding-block-end", "8px");
        await expect(popup).toHaveCSS("padding-inline", "6px");
        await expect(alpha).toHaveCSS("padding-inline", "6px");
        const [menuBox, first, second] = await Promise.all([
            popup.boundingBox(),
            alpha.boundingBox(),
            beta.boundingBox(),
        ]);
        if (!menuBox || !first || !second) throw new Error("The open menu and its options must be visible");
        expect(menuBox.width).toBeGreaterThanOrEqual(triggerBox.width);
        expect(menuBox.width).toBeLessThan(260);
        // One border pixel plus six pixels of space outside the hover background.
        expect(first.x - menuBox.x).toBeCloseTo(7, 0);
        expect(menuBox.x + menuBox.width - first.x - first.width).toBeCloseTo(7, 0);
        expect(first.height).toBeCloseTo(triggerBox.height, 1);
        expect(second.height).toBeCloseTo(triggerBox.height, 1);
        expect(second.y - (first.y + first.height)).toBeCloseTo(2, 1);
        await expect(alpha).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        if (type === "select") await expect(alpha.locator(".vq-dropdown-check")).toBeVisible();
        else await expect(alpha).toBeChecked();
        await page.keyboard.press("Escape");
        await trigger.press("Enter");
        await expect(alpha).toBeFocused();
        await expect(alpha).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await disabled.hover();
        await expect(disabled).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await alpha.hover();
        await expect(alpha).toHaveCSS("background-color", "rgb(243, 244, 246)");
        await beta.hover();
        await expect(beta).toBeFocused();
        await expect(beta).toHaveCSS("background-color", "rgb(243, 244, 246)");
        await expect(beta).toHaveCSS("outline-style", "none");
        await expect(alpha).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await page.keyboard.press("ArrowUp");
        await expect(alpha).toBeFocused();
        await page.keyboard.press("ArrowDown");
        await expect(beta).toBeFocused();
        await page.mouse.move(0, 0);
        await expect(beta).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await page.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
    });
}

/**
 * * Verify in an isolated view that the workspace radio filter keeps member-page dimensions, and use the
 * * keyboard to update the visible selection, selected item, and stable assistive-technology name.
 */
test("workspace list choice filters keep their inline layout and accessible summary in an independent view", async ({
    page,
}) => {
    await page.goto("/tests/interaction-fixture.html?focus");
    const label = page.getByText("Status", { exact: true });
    const trigger = page.getByRole("button", { name: "Status", exact: true });
    await expect(trigger).toHaveText("All");
    await expect(trigger).toHaveAccessibleDescription("All");
    await expect(trigger).toHaveCSS("height", "36px");
    const fontSize = await trigger.evaluate((element) => getComputedStyle(element).fontSize);
    await expect(label).toHaveCSS("font-size", fontSize);
    const [labelBox, triggerBox] = await Promise.all([label.boundingBox(), trigger.boundingBox()]);
    if (!labelBox || !triggerBox) throw new Error("The list filter label and trigger must be visible");
    expect(triggerBox.x - (labelBox.x + labelBox.width)).toBeCloseTo(8, 1);
    expect(triggerBox.y + triggerBox.height / 2).toBeCloseTo(labelBox.y + labelBox.height / 2, 1);

    await trigger.press("Enter");
    const menu = page.getByRole("menu");
    const all = menu.getByRole("menuitemradio", { name: "All", exact: true });
    await expect(all).toBeChecked();
    await expect(all).toHaveCSS("font-size", fontSize);
    const disabled = menu.getByRole("menuitemradio", { name: "Disabled", exact: true });
    await page.keyboard.press("End");
    await expect(disabled).toBeFocused();
    const hint = page.getByRole("tooltip");
    await expect(hint).toHaveText("Disabled");
    await expect(disabled).toHaveAccessibleDescription("Disabled");
    await expect(all.locator(".vq-dropdown-check svg")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(hint).toHaveCount(0);
    await expect(disabled).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveText("Disabled");
    await expect(trigger).toHaveAccessibleDescription("Disabled");
    await trigger.click();
    await expect(disabled).toBeChecked();
    await expect(disabled.locator(".vq-dropdown-check svg")).toBeVisible();
    await all.hover();
    await expect(hint).toHaveText("All");
    await page.keyboard.press("Escape");
    await expect(hint).toHaveCount(0);
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
});

/**
 * Long options can widen a narrow menu and keep the same height as the trigger.
 */
for (const type of ["dropdown", "select"] as const) {
    test(`menu width adapts to long options in ${type}`, async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto("/tests/interaction-fixture.html?focus=long-menu");
        const trigger = page.getByRole(type === "select" ? "combobox" : "button", { name: `Synthetic ${type}` });
        const popup = page.getByRole(type === "select" ? "listbox" : "menu");
        const label = `Long synthetic option ${"identifier".repeat(20)}`;
        const item = popup.getByRole(type === "select" ? "option" : "menuitem", { name: label, exact: true });
        const triggerBox = await trigger.boundingBox();
        await trigger.press("Enter");
        await expect(item).toBeVisible();
        const [menuBox, itemBox] = await Promise.all([popup.boundingBox(), item.boundingBox()]);
        if (!triggerBox || !menuBox || !itemBox) throw new Error("The expanded long option must be measurable");
        expect(menuBox.width).toBeGreaterThan(triggerBox.width);
        expect(menuBox.x).toBeGreaterThanOrEqual(-0.5);
        expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(1280.5);
        expect(itemBox.height).toBe(triggerBox.height);
        expect(await popup.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
        await expect(item.locator("[title]")).toHaveCount(0);
        await page.keyboard.press("End");
        await expect(item).toBeFocused();
        const hint = page.getByRole("tooltip");
        await expect(hint).toHaveText(label);
        await page.keyboard.press("Home");
        await expect(hint).toHaveCount(0);
        await item.hover();
        await expect(hint).toHaveText(label);
        await page.keyboard.press("Escape");
        await expect(hint).toHaveCount(0);
        await expect(popup).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(popup).toBeHidden();
        await expect(trigger).toBeFocused();
    });
}

test("Monaco Find and the active command use the resting appearance", async ({ page }) => {
    await page.goto("/tests/interaction-fixture.html?focus=editor");
    const editor = page.locator(".vq-monaco");
    await expect(editor.locator(".view-lines")).toBeVisible({ timeout: 30000 });
    await editor.locator(".view-lines").click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+f" : "Control+f");
    await editor.getByRole("textbox", { name: "Find", exact: true }).click();
    const find = editor.locator(".find-widget .synthetic-focus");
    await expect(find).toHaveCSS("outline-style", "none");
    await expect(find).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await editor.locator(".view-lines").click();
    await page.keyboard.press("F1");
    const commands = editor.locator(".quick-input-list > .monaco-list");
    await expect(commands).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(commands).toBeFocused();
    const command = commands.locator(".monaco-list-row.focused");
    await expect(command).toHaveCSS("outline-style", "none");
    await expect(command).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});

/**
 * Obtain browser layout coordinates character by character from the real suggestion text, rejecting text
 * outside the parent box, avoiding mistaking a clipped screen-reader description for visible suggestion text.
 * Here only non-whitespace characters of synthetic suggestions are measured, without moving the mouse,
 * triggering clicks, modifying component styles, or adding page locator markers.
 */
function adviceCharacterCenters(this: Text) {
    const bounds = this.parentElement?.getBoundingClientRect();
    if (!bounds) return [];
    const points: { x: number; y: number }[] = [];
    const range = document.createRange();
    for (let offset = 0; offset < this.length; offset += 1) {
        if (/\s/.test(this.data[offset])) continue;
        range.setStart(this, offset);
        range.setEnd(this, offset + 1);
        const rect = range.getBoundingClientRect();
        const x = Math.floor(rect.left + rect.width / 2);
        const y = Math.floor(rect.top + rect.height / 2);
        if (rect.width <= 0 || rect.height <= 0) return [];
        if (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom) return [];
        if (x < 0 || x >= window.innerWidth || y < 0 || y >= window.innerHeight) return [];
        points.push({ x, y });
    }
    return points;
}

/**
 * Check the full suggestion text using the current Chromium's actual foreground hit results, ignoring the
 * pointer-disabled attribute, so even a non-clickable tooltip must sit in front of the drawer.
 * Candidates come from the actual text nodes of complete suggestions, not relying on the tooltip role
 * happening to be in a visible container, nor on any level number or hidden test marker.
 * The center of every non-whitespace character must hit that text's parent box or a descendant; an isolated
 * screen-reader copy, even with text, cannot replace the occluded visible body.
 */
async function adviceIsUnobscured(page: Page, advice: string): Promise<boolean> {
    const session = await page.context().newCDPSession(page);
    try {
        const { root } = await session.send("DOM.getDocument", { depth: -1 });
        const candidates: number[] = [];
        function collect(node: typeof root) {
            if (node.nodeType === 3 && node.nodeValue === advice) candidates.push(node.nodeId);
            for (const child of node.children ?? []) collect(child);
        }
        collect(root);
        for (const nodeId of candidates) {
            const { object } = await session.send("DOM.resolveNode", { nodeId });
            if (!object.objectId) throw new Error("ADVICE_TEXT_NODE_NOT_RESOLVED");
            const measurement = await session.send("Runtime.callFunctionOn", {
                objectId: object.objectId,
                functionDeclaration: adviceCharacterCenters.toString(),
                returnByValue: true,
            });
            expect(measurement.exceptionDetails).toBeUndefined();
            const points = measurement.result.value as { x: number; y: number }[];
            if (points.length === 0) continue;
            let unobscured = true;
            for (const point of points) {
                const front = await session.send("DOM.getNodeForLocation", {
                    ...point,
                    ignorePointerEventsNone: true,
                });
                const resolved = await session.send("DOM.resolveNode", { backendNodeId: front.backendNodeId });
                if (!resolved.object.objectId) throw new Error("ADVICE_FRONT_NODE_NOT_RESOLVED");
                const hit = await session.send("Runtime.callFunctionOn", {
                    objectId: object.objectId,
                    functionDeclaration: "function(front) { return this.parentElement.contains(front); }",
                    arguments: [{ objectId: resolved.object.objectId }],
                    returnByValue: true,
                });
                expect(hit.exceptionDetails).toBeUndefined();
                if (hit.result.value !== true) {
                    unobscured = false;
                    break;
                }
            }
            if (unobscured) return true;
        }
        return false;
    } finally {
        await session.detach();
    }
}

test.beforeEach(async ({ page }) => {
    // The standalone component test accepts only synthetic responses registered by this case; unmatched
    // requests must not enter other test services through the Vite proxy.
    await page.context().route("**/{api,internal}/**", (route) => route.abort());

    const queries = "**/workspaces/synthetic-dataset/table-queries";
    await serveFormPages(page, queries + "**");
    await page.route(queries + "/import-preview", (route) => {
        const request = route.request();
        expect(request.method()).toBe("POST");
        expect(request.postDataJSON()).toMatchObject({
            dataset: { schemaVersion: "2.0", source: { kind: "STATIC", rows: expect.any(Array) } },
            columns: expect.any(Array),
        });
        return route.fulfill({ json: { issues: [] } });
    });
    await page.route("**/api/v1/workspaces/*/resource-version-options?*", (route) =>
        route.fulfill({ json: { items: [], page: 1, size: 25, total: 0, totalPages: 0 } }),
    );
    await page.route("**/api/v1/workspaces/bindings/resource-version-options/original", (route) =>
        route.fulfill({
            json: {
                id: "original",
                kind: "DATASET",
                resourceId: "original",
                resourceName: "Original dataset",
                resourceKey: "original",
                versionNo: 1,
                content: { kind: "DATASET", document: { schemaVersion: "1.0", columns: {}, rows: [] } },
            },
        }),
    );
    await page.goto("/tests/interaction-fixture.html");
    await expect(page.getByRole("heading", { name: "Synthetic resource interactions" })).toBeVisible();
});

/**
 * Top-level value controls follow field declarations; changing a declaration only marks incompatible values in
 * the draft, and switching back to the original declaration still reads the complete existing content.
 * When it needs to become an integer, the user must explicitly replace the old value and enter it directly in
 * the number control without choosing another type.
 */
test("dataset field summaries edit through a cancellable dialog and rename row values together", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const fields = drawer.getByRole("group", { name: "Dataset fields", exact: true });
    const rows = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    await expect(fields.locator(".vq-dataset-field-card")).toHaveCount(1);
    await expect(fields.getByRole("textbox")).toHaveCount(0);
    await expect(fields.getByRole("combobox")).toHaveCount(0);
    const fieldName = fields.getByText("name", { exact: true });
    await fieldName.focus();
    await expect(page.getByRole("tooltip")).toHaveText("name");
    await page.keyboard.press("Tab");
    await expect(fields.getByRole("button", { name: "Edit field", exact: true })).toBeFocused();
    await expect(drawer.getByRole("searchbox", { name: "Search dataset fields", exact: true })).toHaveCount(0);
    await expect(drawer.getByRole("navigation", { name: "Dataset field pagination", exact: true })).toHaveCount(0);
    await rows.getByRole("textbox", { name: "name", exact: true }).fill("Keep this value");
    await fields.getByRole("button", { name: "Edit field", exact: true }).click();
    const editing = page.getByRole("dialog", { name: "Edit field", exact: true });
    await editing.getByRole("textbox", { name: "Field name", exact: true }).fill("cancelled");
    await editing.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(fields.getByText("name", { exact: true })).toBeVisible();
    await expect(rows.getByRole("textbox", { name: "name", exact: true })).toHaveValue("Keep this value");
    await drawer.getByRole("button", { name: "Add field", exact: true }).first().click();
    const adding = page.getByRole("dialog", { name: "Add field", exact: true });
    const newName = adding.getByRole("textbox", { name: "Field name", exact: true });
    await newName.fill("wrong name");
    await adding.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(newName).toHaveAttribute("aria-invalid", "true");
    await expect(adding.getByRole("alert")).toHaveCount(0);
    await newName.fill("field_1");
    await expect(newName).not.toHaveAttribute("aria-invalid", "true");
    await adding.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(fields.getByText("field_1", { exact: true })).toBeVisible();
    await fields
        .locator(".vq-dataset-field-card")
        .filter({ has: page.getByText("name", { exact: true }) })
        .getByRole("button", { name: "Edit field", exact: true })
        .click();
    await editing.getByRole("textbox", { name: "Field name", exact: true }).fill("field_1");
    await expect(editing.getByRole("alert")).toBeVisible();
    await expect(editing.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
    await editing.getByRole("textbox", { name: "Field name", exact: true }).fill("renamed");
    await editing.getByRole("checkbox", { name: "Required", exact: true }).uncheck();
    await editing.getByRole("checkbox", { name: "Nullable", exact: true }).check();
    await editing.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(editing).toHaveCount(0);
    const renamed = fields
        .locator(".vq-dataset-field-card")
        .filter({ has: page.getByText("renamed", { exact: true }) });
    await expect(renamed).toContainText("Optional");
    await expect(renamed).toContainText("Nullable");
    const renamedValue = rows.getByRole("textbox", { name: "renamed", exact: true });
    await expect(renamedValue).toHaveValue("Keep this value");
    const inputBox = requirePresent(await renamedValue.boundingBox());
    const nullBox = requirePresent(await rows.getByRole("button", { name: "Set to null", exact: true }).boundingBox());
    expect(inputBox.width).toBeGreaterThanOrEqual(150);
    expect(inputBox.x + inputBox.width).toBeLessThanOrEqual(nullBox.x);
    const height = await renamed.evaluate((row) => row.getBoundingClientRect().height);
    expect(height).toBeLessThanOrEqual(90);
    const cards = fields.locator(".vq-dataset-field-card");
    const narrow = await cards.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().y));
    expect(narrow[1]).toBeGreaterThan(requirePresent(narrow[0]));
    await resizeDrawer(drawer, "wide");
    const wide = await cards.evaluateAll((items) =>
        items.map((item) => {
            const box = item.getBoundingClientRect();
            return { x: box.x, y: box.y, width: box.width };
        }),
    );
    expect(requirePresent(wide[1]).y).toBe(requirePresent(wide[0]).y);
    expect(requirePresent(wide[1]).x).toBeGreaterThan(requirePresent(wide[0]).x);
    expect(requirePresent(wide[0]).width).toBeLessThan(requirePresent(await fields.boundingBox()).width / 2);
    expect(await fields.evaluate((list) => list.scrollWidth <= list.clientWidth)).toBe(true);
});

/**
 * Scroll an editable cell between the pinned Row key and action columns before using its control.
 */
async function revealDatasetCellControl(control: Locator) {
    await control.scrollIntoViewIfNeeded();
    await control.evaluate((element) => {
        const row = element.closest("tr");
        const scroller = row?.closest("table")?.parentElement;
        const keyCell = row?.cells[1];
        const actionCell = row?.cells.item(row.cells.length - 1);
        if (!scroller || !keyCell || !actionCell) throw new Error("Missing dataset table and pinned columns");
        const start = keyCell.getBoundingClientRect().right;
        const end = actionCell.getBoundingClientRect().left;
        const { left, width } = element.getBoundingClientRect();
        const center = left + width / 2;
        if (center <= start || center >= end) scroller.scrollLeft += center - (start + end) / 2;
    });
}

test("dataset tree parent combobox loads choices on demand and keeps row search independent", async ({ page }) => {
    const created: string[] = [];
    const deleted: string[] = [];
    const parentReads: URL[] = [];
    page.on("request", (request) => {
        if (!request.url().includes("/table-queries")) return;
        if (request.method() === "POST" && request.postDataJSON()?.kind === "DATASET_ROWS") created.push(request.url());
        if (request.method() === "DELETE") deleted.push(request.url());
        if (request.method() === "GET" && new URL(request.url()).searchParams.get("size") === "100")
            parentReads.push(new URL(request.url()));
    });
    await page.getByRole("button", { name: "Edit synthetic tree dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic tree dataset", exact: true });
    await expect(drawer.getByRole("textbox", { name: "Row key", exact: true })).toHaveCount(1);
    await expect(drawer.getByRole("searchbox", { name: "Parent node", exact: true })).toHaveCount(0);
    expect(parentReads).toHaveLength(0);
    const parent = drawer.getByRole("combobox", { name: "Parent node", exact: true });
    await revealDatasetCellControl(parent);
    await parent.click();
    await expect(drawer.getByRole("option", { name: "row_1", exact: true })).toBeVisible();
    expect(parentReads.at(-1)?.searchParams.get("page")).toBe("1");
    await expect(drawer.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
    await parent.fill("missing");
    await expect(drawer.getByText("No matching rows.", { exact: true })).toBeVisible();
    await expect(drawer.getByRole("textbox", { name: "Row key", exact: true })).toHaveCount(1);
    await parent.press("Escape");
    expect(created).toHaveLength(1);
    await drawer.getByRole("searchbox", { name: "Search row keys", exact: true }).fill("missing");
    await expect(drawer.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    expect(created).toHaveLength(1);
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => deleted.length).toBe(1);
});

test("dataset parent choices load more or less and select a parent outside the row page", async ({ page }) => {
    await page.goto("/tests/interaction-fixture.html?datasetRows=105");
    await page.getByRole("button", { name: "Edit synthetic tree dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic tree dataset", exact: true });
    const paging = drawer.getByRole("navigation", { name: "Dataset row pagination", exact: true });
    const add = drawer.getByRole("button", { name: "Add row", exact: true });
    const rowHeading = drawer.getByRole("heading", { name: "Dataset rows", exact: true });
    const [headingBox, addBox] = await Promise.all([rowHeading.boundingBox(), add.boundingBox()]);
    if (!headingBox || !addBox) throw new Error("Missing dataset heading actions");
    expect(Math.abs(headingBox.y + headingBox.height / 2 - addBox.y - addBox.height / 2)).toBeLessThan(2);
    expect(addBox.x).toBeGreaterThanOrEqual(headingBox.x + headingBox.width);
    const parent = drawer.getByRole("combobox", { name: "Parent node", exact: true }).first();
    await revealDatasetCellControl(parent);
    await parent.click();
    await expect(drawer.getByRole("option", { name: "node_100", exact: true })).toBeVisible();
    await expect(drawer.getByRole("option", { name: "node_105", exact: true })).toHaveCount(0);
    await drawer.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(drawer.getByRole("option", { name: "node_105", exact: true })).toBeVisible();
    await drawer.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(drawer.getByRole("option", { name: "node_105", exact: true })).toHaveCount(0);
    await parent.fill("node_105");
    await drawer.getByRole("option", { name: "node_105", exact: true }).click();
    await expect(parent).toHaveValue("node_105");
    await expect(drawer.getByRole("textbox", { name: "Row key", exact: true }).first()).toHaveValue("node_001");
    await revealDatasetCellControl(parent);
    await parent.click();
    await drawer.getByRole("option", { name: "Root node", exact: true }).click();
    await expect(parent).toHaveValue("Root node");
    await drawer.getByRole("combobox", { name: "Dataset rows per page", exact: true }).click();
    await page.getByRole("option", { name: "10", exact: true }).click();
    await expect(drawer.getByRole("textbox", { name: "Row key", exact: true })).toHaveCount(10);
    await expect(paging.getByRole("spinbutton", { name: "Go to page", exact: true })).toHaveCount(0);
    await paging.getByRole("button", { name: "2", exact: true }).click();
    await expect(paging.getByRole("button", { name: "2", exact: true })).toHaveAttribute("aria-current", "page");
    await add.click();
    const adding = page.getByRole("dialog", { name: "Add row", exact: true });
    await expect(adding).toBeVisible();
    const drawerBox = await adding.boundingBox();
    const viewport = page.viewportSize();
    if (!drawerBox || !viewport) throw new Error("Missing add-row sheet");
    expect(Math.abs(drawerBox.x + drawerBox.width - viewport.width)).toBeLessThan(2);
    expect(drawerBox.width).toBe(425);
    await expect(adding.locator(".vq-sheet-resizer")).toBeVisible();
    await expect(adding.getByRole("textbox", { name: "Row key", exact: true })).toHaveAccessibleDescription(
        /unique key.*160/,
    );
    await expect(adding.getByRole("combobox", { name: "Parent node", exact: true })).toHaveAccessibleDescription(
        /Root node/,
    );
    await expect(adding.getByRole("spinbutton", { name: "Sibling order", exact: true })).toHaveAccessibleDescription(
        /Lower values come first/,
    );
    await expect(adding.getByRole("textbox", { name: "name", exact: true })).toHaveAccessibleDescription(
        /one or more lines/,
    );
    await expect(drawer.getByText("Showing 11 to 20 of 105 entries", { exact: true })).toHaveCount(1);
    await adding.getByRole("textbox", { name: "Row key", exact: true }).fill("node_001");
    await expect(adding.getByRole("button", { name: "Add row", exact: true })).toBeDisabled();
    await adding.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(adding).toHaveCount(0);
    await add.click();
    await adding.getByRole("textbox", { name: "Row key", exact: true }).fill("node_added");
    await adding.getByRole("textbox", { name: "name", exact: true }).fill("Added node");
    await adding.getByRole("combobox", { name: "Parent node", exact: true }).fill("node_100");
    await adding.getByRole("option", { name: "node_100", exact: true }).click();
    await adding.getByRole("spinbutton", { name: "Sibling order", exact: true }).fill("106");
    await adding.getByRole("button", { name: "Add row", exact: true }).click();
    await expect(adding).toHaveCount(0);
    await expect(drawer.getByText("Showing 11 to 20 of 106 entries", { exact: true })).toBeVisible();
    await expect(paging.getByRole("button", { name: "2", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(drawer.getByRole("textbox", { name: "Row key", exact: true })).toHaveCount(10);
    await drawer.getByRole("searchbox", { name: "Search row keys", exact: true }).fill("node_added");
    const table = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    await expect(table.getByRole("textbox", { name: "Row key", exact: true })).toHaveCount(1);
    await expect(table.getByRole("textbox", { name: "name", exact: true })).toHaveValue("Added node");
    await expect(table.getByRole("combobox", { name: "Parent node", exact: true })).toHaveValue("node_100");
    await expect(table.getByRole("spinbutton", { name: "Sibling order", exact: true })).toHaveValue("106");
});

test("dataset row table shows a centered spinner on initial read and page changes", async ({ page }) => {
    await page.goto("/tests/interaction-fixture.html?datasetRows=105");
    const releases: (() => void)[] = [];
    const holds = Array.from({ length: 2 }, () => new Promise<void>((resolve) => releases.push(resolve)));
    const firstPageRequested = Promise.withResolvers<void>();
    await page.route("**/workspaces/synthetic-dataset/table-queries/**", async (route) => {
        const query = new URL(route.request().url()).searchParams;
        if (route.request().method() === "GET" && query.get("size") === "10") {
            if (query.get("page") === "1") firstPageRequested.resolve();
            await holds[Number(query.get("page")) - 1];
        }
        return route.fallback();
    });
    // Record button state changes before the first query receipt. Even if enabling and re-disabling happen in
    // the same frame, an entry mistakenly allowed during loading can still be detected.
    await page.evaluate(() => {
        new MutationObserver((changes) => {
            if (
                changes.some(
                    ({ oldValue, target }) =>
                        oldValue !== null &&
                        target instanceof HTMLButtonElement &&
                        target.matches(".vq-dataset-row-section .vq-dataset-add-action"),
                )
            )
                document.body.setAttribute("data-add-row-enabled", "true");
        }).observe(document.body, {
            attributes: true,
            attributeOldValue: true,
            attributeFilter: ["disabled"],
            subtree: true,
        });
    });
    await page.getByRole("button", { name: "Edit synthetic tree dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic tree dataset", exact: true });
    const table = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    const loading = table.getByRole("status", { name: /Loading/ });
    const spinner = loading.locator("svg");
    await expect(spinner).toBeVisible();
    await expect(loading).toHaveText("");
    await expect(table.getByRole("columnheader", { name: "Row key", exact: true })).toBeVisible();
    const cell = table.getByRole("cell").filter({ has: page.getByRole("status") });
    await expect(cell).toHaveCSS("text-align", "center");
    await expect(cell).toHaveCSS("vertical-align", "middle");
    const [viewport, hint, placeholder] = await Promise.all([
        table.locator("..").boundingBox(),
        spinner.boundingBox(),
        cell.boundingBox(),
    ]);
    if (!viewport || !hint || !placeholder) throw new Error("Missing loading placeholder");
    await expect(table.locator("tbody > tr")).toHaveCount(1);
    expect(Math.abs(hint.x + hint.width / 2 - viewport.x - viewport.width / 2)).toBeLessThan(3);
    await expect(loading).toBeInViewport();
    await firstPageRequested.promise;
    const addRow = drawer.getByRole("button", { name: "Add row", exact: true });
    await expect(addRow).toBeDisabled();
    expect(await page.locator("body").getAttribute("data-add-row-enabled")).toBeNull();
    releases[0]();
    await expect(table.getByRole("textbox", { name: "Row key", exact: true })).toHaveCount(10);
    await expect(loading).toHaveCount(0);
    const defaultRowHeight = await table.evaluate((element) =>
        Number.parseFloat(getComputedStyle(element).getPropertyValue("--vq-table-row-height")),
    );
    expect(placeholder.height).toBeCloseTo(defaultRowHeight);
    await expect(addRow).toBeEnabled();
    await drawer
        .getByRole("navigation", { name: "Dataset row pagination", exact: true })
        .getByRole("button", { name: "Next", exact: true })
        .click();
    await expect(spinner).toBeVisible();
    await expect(loading).toHaveText("");
    releases[1]();
    await expect(loading).toHaveCount(0);
    await expect(table.getByRole("textbox", { name: "Row key", exact: true }).first()).toHaveValue("node_011");
});

test("dataset field removal confirms before deleting and cancellation preserves values", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const fields = drawer.getByRole("group", { name: "Dataset fields", exact: true });
    const value = drawer.getByRole("textbox", { name: "name", exact: true });
    await value.fill("Preserve me");
    await fields.getByRole("button", { name: "Remove field", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "Remove field", exact: true });
    await expect(confirmation).toHaveAccessibleDescription("Remove this field and all its values from the draft?");
    await expect(confirmation.locator(".vq-dialog-description")).toHaveCSS("text-align", "center");
    await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(fields.getByText("name", { exact: true })).toBeVisible();
    await expect(value).toHaveValue("Preserve me");
    await fields.getByRole("button", { name: "Remove field", exact: true }).click();
    await confirmation.getByRole("button", { name: "Remove field", exact: true }).click();
    await expect(confirmation).toHaveCount(0);
    await expect(fields.getByText("No data", { exact: true })).toBeVisible();
    await expect(value).toHaveCount(0);
    await expect(drawer.getByRole("textbox", { name: "Row key", exact: true })).toHaveCount(1);
});

test("dataset row removal requires confirmation and cancellation preserves the row", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const rows = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    const value = rows.getByRole("textbox", { name: "name", exact: true });
    await value.fill("Keep until confirmed");
    await value.press("Tab");
    await expect(rows).toHaveAttribute("aria-busy", "false");
    expect(requirePresent(await value.boundingBox()).width).toBeGreaterThanOrEqual(150);
    const removeIcon = rows.getByRole("button", { name: "Remove row", exact: true }).locator("svg");
    await expect.poll(() => removeIcon.evaluate((icon) => (icon as SVGSVGElement).getBBox().width)).toBeGreaterThan(0);
    await rows.getByRole("button", { name: "Remove row", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "Remove row", exact: true });
    await expect(confirmation).toHaveAccessibleDescription("Remove this row from the draft?");
    await expect(confirmation.locator(".vq-dialog-description")).toHaveCSS("text-align", "center");
    await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(value).toHaveValue("Keep until confirmed");
    await rows.getByRole("button", { name: "Remove row", exact: true }).click();
    await confirmation.getByRole("button", { name: "Remove row", exact: true }).click();
    await expect(confirmation).toHaveCount(0);
    await expect(value).toHaveCount(0);
    await expect(rows.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Add row", exact: true })).toBeFocused();
});

test("dataset row editors follow declared field types and preserve mismatches", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const rows = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    const setType = async (value: string) => {
        await drawer.getByRole("button", { name: "Edit field", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "Edit field", exact: true });
        await dialog.getByRole("combobox", { name: "Field type", exact: true }).click();
        await page.getByRole("option", { name: value, exact: true }).click();
        await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    };
    const original = rows.getByRole("textbox", { name: "name", exact: true });
    await original.fill("Preserve the original");
    await expect(rows.getByRole("combobox", { name: "name Type", exact: true })).toHaveCount(0);

    await setType("Integer");
    await expect(rows.getByText("Expected Integer. Current type is String.", { exact: true })).toBeVisible();
    await setType("String");
    await expect(original).toHaveValue("Preserve the original");

    await setType("Integer");
    const reset = rows.getByRole("button", { name: "Reset value", exact: true });
    await revealDatasetCellControl(reset);
    await reset.click();
    const count = rows.getByRole("spinbutton", { name: "name", exact: true });
    await expect(count).toHaveValue("0");
    await expect(count).toHaveAttribute("step", "1");
    await count.press("ControlOrMeta+a");
    await count.pressSequentially("-12");
    await count.press("Tab");
    await expect(count).toHaveValue("-12");
    await count.fill("1.5");
    await count.press("Tab");
    await expect(count).toHaveValue("-12");
    await count.clear();
    await count.press("Tab");
    await expect(count).toHaveValue("-12");

    await setType("Number");
    await expect(count).toHaveValue("-12");
    await expect(count).toHaveAttribute("step", "any");
    await count.press("ControlOrMeta+a");
    await count.pressSequentially("2e-1");
    await count.press("Tab");
    await expect(count).toHaveJSProperty("valueAsNumber", 0.2);

    await setType("String");
    await setType("Number");
    await expect(count).toHaveJSProperty("valueAsNumber", 0.2);
});

/**
 * * Fields allowing nulls explicitly edit empty and missing values, boolean controls use checkboxes directly,
 * * and attributes with undeclared types inside objects can still choose a type.
 */
test("dataset field deletion saves the reduced document and survives a page reload", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const ws = "00000000-0000-4000-8000-000000000001";
    const id = "00000000-0000-4000-8000-000000000002";
    const base = `/api/v1/workspaces/${ws}`;
    const user = { id: "owner", email: "owner@example.test", displayName: "Owner", systemAdmin: false };
    const workspace = { id: ws, key: "dataset", name: "Dataset workspace", role: "OWNER", archived: false };
    const resource = {
        id,
        workspaceId: ws,
        key: "dataset",
        name: "Dataset deletion",
        kind: "DATASET",
        status: "DRAFT",
        latestVersionId: null,
    };
    let draft = {
        revision: 1,
        documentHash: "a".repeat(64),
        content: {
            kind: "DATASET",
            document: {
                schemaVersion: "2.0",
                shape: "TABLE",
                fields: {
                    name: { type: "string", required: true, nullable: false },
                    code: { type: "string", required: true, nullable: false },
                },
                source: { kind: "STATIC", rows: [{ key: "row_1", values: { name: "Keep", code: "Remove" } }] },
            },
        },
    };
    let saved: unknown;
    const responses: Record<string, unknown> = {
        "/api/v1/setup": { initialized: true },
        "/api/v1/me": identityFixture(user),
        "/api/v1/workspaces": {
            items: [{ ...workspace, workspaceId: workspace.id }],
            page: 1,
            size: 25,
            total: 1,
            totalPages: 1,
        },
        "/api/v1/notifications": { items: [], unreadCount: 0 },
        [base]: { ...workspace, workspaceId: workspace.id },
        [`${base}/resources/${id}`]: resource,
    };
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        const reply = (data: unknown) => route.fulfill({ json: data });
        if (path in responses) return reply(responses[path]);
        if (path.endsWith("/draft")) {
            if (request.method() === "PUT") {
                const body = request.postDataJSON();
                saved = body.content;
                draft = { revision: draft.revision + 1, documentHash: "b".repeat(64), content: body.content };
            }
            return reply(draft);
        }
        if (path.endsWith("/versions") || path.endsWith("/dependents"))
            return reply({ items: [], page: 1, size: 25, total: 0, totalPages: 0 });
        return route.abort();
    });
    const initialQueries: unknown[] = [];
    page.on("request", (request) => {
        if (request.method() === "POST" && request.url().endsWith("/table-queries"))
            initialQueries.push(request.postDataJSON());
    });
    await serveFormPages(page, "**/table-queries**", {
        resourceId: id,
        revision: draft.revision,
        rows: draft.content.document.source.rows,
    });
    await page.goto(`/resources/datasets/${id}?workspaceId=${ws}`);
    await expect(
        page
            .getByRole("table", { name: "Dataset rows", exact: true })
            .getByRole("textbox", { name: "Row key", exact: true }),
    ).toHaveCount(1);
    expect(initialQueries).toEqual([{ kind: "DATASET_ROWS", draft: { resourceId: id, revision: 1 } }]);
    const fields = page.getByRole("group", { name: "Dataset fields", exact: true });
    await fields
        .locator(".vq-dataset-field-card")
        .filter({ has: page.getByText("code", { exact: true }) })
        .getByRole("button", { name: "Remove field", exact: true })
        .click();
    await page
        .getByRole("dialog", { name: "Remove field", exact: true })
        .getByRole("button", { name: "Remove field", exact: true })
        .click();
    await expect(fields.locator(".vq-dataset-field-name")).toHaveText(["name"]);
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect.poll(() => saved).toBeDefined();
    expect(saved).toMatchObject({
        document: {
            fields: { name: { type: "string" } },
            source: { rows: [{ key: "row_1", values: { name: "Keep" } }] },
        },
    });
    expect(Object.keys(draft.content.document.fields)).toEqual(["name"]);
    expect(Object.keys(requirePresent(draft.content.document.source.rows[0]).values)).toEqual(["name"]);
    await page.reload();
    await expect(fields.locator(".vq-dataset-field-name")).toHaveText(["name"]);
});

test("editing a null dataset value keeps focus in the cell without moving the drawer", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    await drawer.getByRole("button", { name: "Edit field", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit field", exact: true });
    await dialog.getByRole("checkbox", { name: "Nullable", exact: true }).check();
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    const rows = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    const setNull = rows.getByRole("button", { name: "Set to null", exact: true });
    await revealDatasetCellControl(setNull);
    await setNull.click();
    const edit = rows.getByRole("button", { name: "Edit value", exact: true });
    await expect(edit).toBeFocused();
    await revealDatasetCellControl(edit);
    const nullBox = await rows.getByText("null", { exact: true }).boundingBox();
    const editBox = await edit.boundingBox();
    expect(
        Math.abs(
            requirePresent(nullBox).y +
                requirePresent(nullBox).height / 2 -
                requirePresent(editBox).y -
                requirePresent(editBox).height / 2,
        ),
    ).toBeLessThanOrEqual(1);
    const before = await rows.boundingBox();
    await edit.click();
    const input = rows.getByRole("textbox", { name: "name", exact: true });
    await expect(input).toBeFocused();
    await page.keyboard.type("Edited from null");
    await expect(input).toHaveValue("Edited from null");
    await expect(rows).toHaveAttribute("aria-busy", "false");
    await expect(input).toBeFocused();
    const after = await rows.boundingBox();
    expect(Math.abs(requirePresent(after).y - requirePresent(before).y)).toBeLessThanOrEqual(1);
    expect(Math.abs(requirePresent(after).x - requirePresent(before).x)).toBeLessThanOrEqual(1);
});

test("dataset add row explains optional values and stacks the include and null controls", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    await drawer.getByRole("button", { name: "Edit field", exact: true }).click();
    const field = page.getByRole("dialog", { name: "Edit field", exact: true });
    await field.getByRole("combobox", { name: "Field type", exact: true }).click();
    await page.getByRole("option", { name: "Boolean", exact: true }).click();
    await field.getByRole("checkbox", { name: "Required", exact: true }).uncheck();
    await field.getByRole("checkbox", { name: "Nullable", exact: true }).check();
    await field.getByRole("button", { name: "Apply", exact: true }).click();
    await drawer.getByRole("button", { name: "Add row", exact: true }).click();
    const adding = page.getByRole("dialog", { name: "Add row", exact: true });
    const value = adding.getByRole("combobox", { name: "name", exact: true });
    const include = adding.getByRole("checkbox", { name: "Include value", exact: true });
    const setNull = adding.getByRole("checkbox", { name: "Set to null", exact: true });
    await expect(value).toHaveAccessibleDescription("Choose True or False.");
    await expect(include).toHaveAccessibleDescription(/omit this field/);
    await expect(setNull).toHaveAccessibleDescription(/use null/);
    const first = requirePresent(await include.boundingBox());
    const second = requirePresent(await setNull.boundingBox());
    expect(second.x).toBeCloseTo(first.x, 0);
    expect(second.y).toBeGreaterThan(first.y + first.height);
    await expect(value).toBeDisabled();
    await expect(setNull).toBeDisabled();
    await include.check();
    await expect(value).toBeEnabled();
    await setNull.check();
    await expect(value).toBeDisabled();
    await setNull.uncheck();
    await expect(value).toBeEnabled();
    await adding.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(adding).toHaveCount(0);
});

test("adding a dataset row focuses the first invalid control and returns to the enabled trigger", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    await drawer.getByRole("button", { name: "Edit field", exact: true }).click();
    const field = page.getByRole("dialog", { name: "Edit field", exact: true });
    await field.getByRole("combobox", { name: "Field type", exact: true }).click();
    await page.getByRole("option", { name: "Object", exact: true }).click();
    await field.getByRole("button", { name: "Apply", exact: true }).click();
    const trigger = drawer.getByRole("button", { name: "Add row", exact: true });
    await trigger.click();
    const adding = page.getByRole("dialog", { name: "Add row", exact: true });
    const key = adding.getByRole("textbox", { name: "Row key", exact: true });
    const value = adding.getByRole("textbox", { name: "name", exact: true });
    const save = adding.getByRole("button", { name: "Add row", exact: true });
    await key.fill("-invalid");
    await value.fill("[]");
    await save.click();
    await expect(key).toBeFocused();
    await expect(key).toHaveAttribute("aria-invalid", "true");
    await key.fill("valid_row");
    await save.click();
    await expect(value).toBeFocused();
    await expect(value).toHaveAttribute("aria-invalid", "true");
    await value.fill("{}");
    await save.click();
    await expect(adding).toHaveCount(0);
    await expect(trigger).toBeFocused();
});

test("dataset rows distinguish null, missing and nested JSON types", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    await resizeDrawer(drawer, "wide");
    const rows = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    const setType = async (value: string) => {
        await drawer.getByRole("button", { name: "Edit field", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "Edit field", exact: true });
        await dialog.getByRole("combobox", { name: "Field type", exact: true }).click();
        await page.getByRole("option", { name: value, exact: true }).click();
        await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    };
    const setNull = rows.getByRole("button", { name: "Set to null", exact: true });
    await setType("Boolean");
    await rows.getByRole("button", { name: "Reset value", exact: true }).click();
    const booleanValue = rows.getByRole("combobox", { name: "name", exact: true });
    await expect(booleanValue).toContainText("False");
    await booleanValue.click();
    await expect(page.getByRole("option")).toHaveText(["True", "False"]);
    await page.getByRole("option", { name: "True", exact: true }).click();
    await expect(booleanValue).toContainText("True");
    await expect(setNull).toHaveCount(0);
    const setNullable = async (checked: boolean) => {
        await drawer.getByRole("button", { name: "Edit field", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "Edit field", exact: true });
        await dialog.getByRole("checkbox", { name: "Nullable", exact: true }).setChecked(checked);
        await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    };
    await setNullable(true);
    await setNull.click();
    await expect(rows.getByText("null", { exact: true })).toBeVisible();
    await expect(booleanValue).toHaveCount(0);
    await setNullable(false);
    await expect(rows.getByText("Expected Boolean. Current type is Null.", { exact: true })).toBeVisible();
    await setNullable(true);
    await expect(rows.getByText("null", { exact: true })).toBeVisible();
    await rows.getByRole("button", { name: "Edit value", exact: true }).click();
    await expect(booleanValue).toContainText("False");
    await expect(booleanValue).toBeFocused();
    await rows.getByRole("button", { name: "Mark missing", exact: true }).click();
    await expect(rows.getByRole("button", { name: "Set name", exact: true })).toBeFocused();

    await setType("Object");
    await rows.getByRole("button", { name: "Set name", exact: true }).click();
    await expect(rows.getByText("JSON value", { exact: true })).toBeFocused();
    await rows.getByText("JSON value", { exact: true }).click();
    await expect(rows.getByRole("combobox", { name: "name Type", exact: true })).toHaveCount(0);
    await rows.getByRole("textbox", { name: "name Field name", exact: true }).fill("nested");
    await rows.getByRole("button", { name: "Add field", exact: true }).click();
    const nestedType = rows.getByRole("combobox", { name: "name.nested Type", exact: true });
    await nestedType.click();
    await page.getByRole("listbox").getByRole("option", { name: "number", exact: true }).click();
    await expect(rows.getByRole("spinbutton", { name: "name.nested", exact: true })).toHaveValue("0");
    expect(await rows.evaluate(inspectFieldFrames)).toEqual([]);

    await setType("Array");
    await rows.getByRole("button", { name: "Reset value", exact: true }).click();
    await rows.getByText("JSON value", { exact: true }).click();
    await rows.getByRole("button", { name: "Add value", exact: true }).click();
    await expect(rows.getByRole("combobox", { name: "name Type", exact: true })).toHaveCount(0);
    const elementType = rows.getByRole("combobox", { name: "name[0] Type", exact: true });
    await expect(elementType.getByText("string", { exact: true })).toBeVisible();
});

/**
 * The dataset field dropdown should respond to ordinary clicks in a scrollable drawer and allow keyboard cancel
 * to return to the trigger control, after which the next selection can still be committed to the draft.
 * The case also checks that the drawer stays open after pressing Escape, preventing the option overlay from
 * stealing focus outside the drawer or closing the editing session early.
 */
test("dataset field type opens above the drawer and can be changed or dismissed", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    await drawer.getByRole("button", { name: "Edit field", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit field", exact: true });
    const type = dialog.getByRole("combobox", { name: "Field type", exact: true });
    await type.click();
    const list = page.getByRole("listbox");
    await expect(list).toBeVisible();
    await expect(list.getByRole("option")).toHaveText(["String", "Number", "Integer", "Boolean", "Object", "Array"]);
    await expect(list.getByRole("option", { name: "String", exact: true })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await expect(drawer).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(type).toBeFocused();
    await type.click();
    await list.getByRole("option", { name: "Number", exact: true }).click();
    await expect(type.getByText("Number", { exact: true })).toBeVisible();
    await expect(type).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await expect(list.getByRole("option", { name: "Number", exact: true })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(list.getByRole("option", { name: "Integer", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await expect(drawer).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(type).toBeFocused();
    await expect(type.getByText("Number", { exact: true })).toBeVisible();

    await page.keyboard.press("Enter");
    await expect(list.getByRole("option", { name: "Number", exact: true })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(list.getByRole("option", { name: "Integer", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(list).toBeHidden();
    await expect(type.getByText("Integer", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(
        drawer.getByRole("group", { name: "Dataset fields", exact: true }).getByText("Integer", { exact: true }),
    ).toBeVisible();
});

async function expectAddIcon(button: Locator) {
    const icon = button.locator('svg[aria-hidden="true"]');
    await expect(icon).toBeVisible();
    const box = requirePresent(await icon.boundingBox());
    const control = requirePresent(await button.boundingBox());
    expect(box.width).toBe(16);
    expect(box.height).toBe(16);
    expect(Math.abs(box.y + box.height / 2 - control.y - control.height / 2)).toBeLessThan(1);
    const labelLeft = await button.evaluate((element) => {
        const label = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
        if (!label) throw new Error("Missing add button label");
        const range = document.createRange();
        range.selectNodeContents(label);
        return range.getBoundingClientRect().left;
    });
    expect(labelLeft - box.x - box.width).toBeCloseTo(6, 0);
}

/**
 * A narrow drawer still places format and file controls on the same row, with text occupying the next full
 * row, and the import button keeps enough visible spacing from the previous item.
 * Field cards display fully in a narrow drawer without horizontal overflow, and no divider is drawn above
 * the field area.
 */
test("dataset drawer lays out fields and import controls in a narrow sheet", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    await expect(drawer).toHaveCSS("width", "425px");
    const fields = drawer.getByRole("group", { name: "Dataset fields", exact: true });
    await expect(fields.locator(".vq-dataset-field-card")).toHaveCount(1);
    expect(await fields.evaluate((list) => list.scrollWidth <= list.clientWidth)).toBe(true);
    const heading = drawer.getByRole("heading", { name: "Dataset fields", exact: true });
    await expect(heading.locator("..")).toHaveCSS("border-top-width", "0px");
    const tabs = await drawer.getByRole("tablist", { name: "Dataset editor" }).boundingBox();
    const title = await heading.boundingBox();
    if (!tabs || !title) throw new Error("Dataset fields or editor tabs are not rendered");
    expect(title.y).toBeGreaterThanOrEqual(tabs.y + tabs.height);
    expect(Math.abs(tabs.x - title.x)).toBeLessThan(2);

    const addField = drawer.getByRole("button", { name: "Add field", exact: true });
    const addRow = drawer.getByRole("button", { name: "Add row", exact: true });
    await expectAddIcon(addField);
    const header = heading.locator("..");
    const [headerBox, buttonBox, headingBox] = await Promise.all([
        header.boundingBox(),
        addField.boundingBox(),
        heading.boundingBox(),
    ]);
    expect(
        Math.abs(
            requirePresent(buttonBox).x +
                requirePresent(buttonBox).width -
                requirePresent(headerBox).x -
                requirePresent(headerBox).width,
        ),
    ).toBeLessThan(2);
    expect(
        Math.abs(
            requirePresent(buttonBox).y +
                requirePresent(buttonBox).height / 2 -
                requirePresent(headingBox).y -
                requirePresent(headingBox).height / 2,
        ),
    ).toBeLessThan(2);

    await expectAddIcon(addRow);
    const fill = await addField.evaluate((button) => getComputedStyle(button).backgroundColor);
    expect(fill).toBe("rgb(70, 95, 255)");
    await expect(addRow).toHaveCSS("background-color", fill);

    const [format, file, input, apply] = await Promise.all([
        drawer.getByRole("combobox", { name: "Import format" }).boundingBox(),
        drawer.getByRole("button", { name: "Choose import file", exact: true }).boundingBox(),
        drawer.getByRole("textbox", { name: "Import text" }).boundingBox(),
        drawer.getByRole("button", { name: "Apply import" }).boundingBox(),
    ]);
    if (!format || !file || !input || !apply) throw new Error("Import controls are not rendered");
    expect(Math.abs(format.y - file.y)).toBeLessThan(2);
    expect(format.x + format.width).toBeLessThan(file.x);
    expect(input.width).toBeGreaterThan(file.width);
    expect(input.y).toBeGreaterThan(file.y + file.height);
    await expect(drawer.getByRole("button", { name: "Preview import", exact: true })).toHaveCount(0);
    expect(apply.y - (input.y + input.height)).toBeGreaterThanOrEqual(8);
});

/**
 * When the user uses the menu in the same drawer to become the JSON format import and modifies text, the old
 * preflight becomes invalid and only the latest preflight can write data rows.
 * A mouse-opened menu closes only itself on Escape; the file control and menu selection are linked, observing
 * changes and the final import result through public labels.
 */
test("dataset import menu selects a format and applies the current preview", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    await expect(drawer).toHaveCSS("width", "425px");
    const format = drawer.getByRole("combobox", { name: "Import format" });
    await format.click();
    const menu = page.getByRole("listbox");
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(drawer).toBeVisible();
    await expect(format).toBeFocused();
    await format.click();
    await expect(menu.getByRole("option")).toHaveText(["CSV", "JSON", "Excel (.xlsx)"]);
    const excelLineCount = await menu.getByRole("option", { name: "Excel (.xlsx)" }).evaluate((option) => {
        const text = document.createTreeWalker(option, NodeFilter.SHOW_TEXT).nextNode();
        if (!text) return 0;
        const range = document.createRange();
        range.selectNodeContents(text);
        return range.getClientRects().length;
    });
    expect(excelLineCount).toBe(1);
    await menu.getByRole("option", { name: "JSON", exact: true }).click();
    await expect(format).toBeFocused();
    await expect(drawer.getByLabel("Import file", { exact: true })).toHaveAttribute("accept", ".json");
    const input = drawer.getByRole("textbox", { name: "Import text" });
    const apply = drawer.getByRole("button", { name: "Apply import" });
    await input.fill(JSON.stringify([{ key: "imported", values: { name: "First value" } }]));
    const previewTable = drawer.getByRole("table", { name: "Import preview", exact: true });
    await expect(previewTable.getByRole("columnheader", { name: "name (String)", exact: true })).toBeVisible();
    await expect(previewTable.getByRole("row", { name: "imported First value" })).toBeVisible();
    await expect(apply).toBeEnabled();
    await input.fill(JSON.stringify([{ key: "imported", values: { name: "Updated value" } }]));
    await expect(apply).toBeDisabled();
    await apply.click();
    await expect(drawer.getByRole("textbox", { name: "Row key", exact: true })).toHaveValue("imported");
    await expect(drawer.getByRole("textbox", { name: "name", exact: true })).toHaveValue("Updated value");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
});

test("an incomplete import preview cannot be applied and the same file can be retried", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const picker = drawer.getByLabel("Import file", { exact: true });
    const file = { name: "retry.csv", mimeType: "text/csv", buffer: Buffer.from("key,name\nrow_2,Example") };
    const apply = drawer.getByRole("button", { name: "Apply import" });
    await page.route("**/table-queries/import-preview", (route) => route.fulfill({ json: {} }), { times: 1 });
    await picker.setInputFiles(file);
    const failure = page.getByRole("dialog", { name: "Operation failed", exact: true });
    await expect(failure).toContainText("The import preview was incomplete");
    await failure.getByRole("button", { name: "OK" }).click();
    await expect(apply).toBeDisabled();
    await picker.setInputFiles(file);
    await expect(apply).toBeEnabled();
});

test("dataset import rejects invalid UTF-8 before preflight and keeps the previous text", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const file = drawer.getByLabel("Import file", { exact: true });
    const input = drawer.getByRole("textbox", { name: "Import text" });
    const apply = drawer.getByRole("button", { name: "Apply import" });
    const previews: string[] = [];
    const dismissEncodingError = async () => {
        const failure = page.getByRole("dialog", { name: "Operation failed", exact: true });
        await expect(failure).toContainText("UTF-8");
        await failure.getByRole("button", { name: "OK", exact: true }).click();
        await expect(drawer.getByRole("button", { name: "Choose import file" })).toBeFocused();
    };
    page.on("request", (request) => {
        if (request.url().endsWith("/table-queries/import-preview")) previews.push(request.url());
    });
    const csv = "key,name\nexample,测试";
    await file.setInputFiles({ name: "valid.csv", mimeType: "text/csv", buffer: Buffer.from("\uFEFF" + csv) });
    await expect(apply).toBeEnabled();
    await expect(input).toHaveValue(csv);
    await file.setInputFiles({
        name: "invalid.csv",
        mimeType: "text/csv",
        buffer: Buffer.concat([Buffer.from(csv), Buffer.from([0xc3])]),
    });
    await dismissEncodingError();
    await expect(input).toHaveValue(csv);
    await expect(apply).toBeDisabled();
    await drawer.getByRole("combobox", { name: "Import format" }).click();
    await page.getByRole("option", { name: "JSON", exact: true }).click();
    const json = '[{"name":"Original"}]';
    await input.fill(json);
    await expect(apply).toBeEnabled();
    await file.setInputFiles({
        name: "invalid.json",
        mimeType: "application/json",
        buffer: Buffer.concat([Buffer.from('[{"name":"'), Buffer.from([0xff]), Buffer.from('"}]')]),
    });
    await dismissEncodingError();
    await expect(input).toHaveValue(json);
    await expect(apply).toBeDisabled();
    await input.fill('[{"name":"New","number":1e-5000}]');
    await expect(drawer.getByRole("alert")).toContainText("INVALID_JSON");
    await expect(apply).toBeDisabled();
    expect(previews).toHaveLength(2);
});

/**
 * The first row defines new fields and selects a recognizable number column; during preview the draft stays
 * unchanged, and on apply fields and typed data rows are replaced together.
 * The number also remains as a text business field, the row key uses a legal prefix, and numeric text in a
 * mixed-type field keeps its original string.
 */
test("dataset CSV import applies inferred fields and identifier-derived row keys together", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const fields = drawer.getByRole("group", { name: "Dataset fields", exact: true });
    const records = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    const fieldNames = fields.locator(".vq-dataset-field-name");
    const rowKeys = records.getByRole("textbox", { name: "Row key", exact: true });
    const apply = drawer.getByRole("button", { name: "Apply import" });
    const keyHeader = "Employee delivery location department regional office system account source identifier code";
    const keyField = keyHeader.replaceAll(" ", "_");
    const initialPreflight = Promise.withResolvers<void>();
    let preflights = 0;
    page.on("request", (request) => {
        if (new URL(request.url()).pathname.endsWith("/table-queries/import-preview")) preflights++;
    });
    await page.route(
        "**/table-queries/import-preview",
        async (route) => {
            await initialPreflight.promise;
            await route.fallback();
        },
        { times: 1 },
    );
    await drawer.getByLabel("Import file", { exact: true }).setInputFiles({
        name: "synthetic-employees.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(
            `${keyHeader},employee name,enabled,score,department\n001,Ada,true,2,operations\n010,Bo,false,3.5,42`,
        ),
    });
    const preview = drawer.getByRole("table", { name: "Import preview", exact: true });
    try {
        const progress = drawer.getByRole("progressbar", { name: "Import file progress" });
        await expect(progress).toHaveAttribute("value", "100");
        await expect(drawer.getByText("100%", { exact: true })).toBeVisible();
        const checking = drawer.getByRole("status", { name: "Checking import…", exact: true });
        await expect(checking.locator("svg")).toBeVisible();
        await expect(checking).toHaveText("");
        await expect(apply).toBeDisabled();
        await expect(preview).toHaveCount(0);
    } finally {
        initialPreflight.resolve();
    }
    await expect(drawer.getByText(/Row key uses column/u)).toHaveCount(0);
    await expect(drawer.getByText(/Rows ready to apply/u)).toHaveCount(0);
    await expect(preview.locator("thead tr")).toHaveCount(1);
    await expect(preview.getByRole("columnheader")).toHaveText([
        "#",
        "Row key",
        `${keyField} (String)`,
        "employee_name (String)",
        "enabled (Boolean)",
        "score (Number)",
        "department (String)",
    ]);
    const department = preview.getByRole("columnheader", { name: "department (String)", exact: true });
    const departmentHeading = await department.evaluate((header) => {
        const name = header.querySelector("button");
        const type = header.querySelector(".vq-dataset-import-field-heading > span");
        if (!name || !type) throw new Error("Expected an editable column name and its type");
        const nameBounds = name.getBoundingClientRect();
        const typeBounds = type.getBoundingClientRect();
        return { horizontalGap: typeBounds.left - nameBounds.right, overlap: nameBounds.bottom - typeBounds.top };
    });
    expect(departmentHeading.horizontalGap).toBeGreaterThan(0);
    expect(departmentHeading.overlap).toBeGreaterThan(0);
    const offsets = await preview.evaluate((table) => {
        const cells = table.querySelectorAll("tbody tr:first-child td");
        const textLeft = (element: Element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            return range.getBoundingClientRect().left;
        };
        return Array.from(
            table.querySelectorAll("thead th"),
            (header, index) => textLeft(header.querySelector("button") ?? header) - textLeft(cells.item(index)),
        ).slice(1);
    });
    for (const offset of offsets) expect(Math.abs(offset)).toBeLessThan(1);
    await expect(preview.getByRole("columnheader", { name: `${keyField} (String)`, exact: true })).toHaveCSS(
        "white-space",
        "nowrap",
    );
    await expect(drawer.getByRole("progressbar", { name: "Import file progress" })).toHaveCSS("height", "10px");
    await expect(preview.getByRole("row", { name: /^\d+ id_001/u }).locator("td:not(.vq-table-row-number)")).toHaveText(
        ["id_001", "001", "Ada", "true", "2", "operations"],
    );
    await expect(preview.getByRole("row", { name: /^\d+ id_010/u }).locator("td:not(.vq-table-row-number)")).toHaveText(
        ["id_010", "010", "Bo", "false", "3.5", "42"],
    );
    await expect(drawer.getByRole("table", { name: "Imported column mapping" })).toHaveCount(0);
    await expect(drawer.getByText("The blank starter field name will be removed.", { exact: true })).toBeVisible();
    await expect(fieldNames).toHaveCount(1);
    await expect(fieldNames).toHaveText("name");
    await expect(rowKeys).toHaveValue("row_1");

    const editName = preview.getByRole("button", { name: "employee_name", exact: true });
    const nameInput = preview.getByRole("textbox", { name: "Dataset field", exact: true });
    const saveName = preview.getByRole("button", { name: "Save", exact: true });
    const cancelName = preview.getByRole("button", { name: "Cancel", exact: true });
    const originalWidth = await preview
        .getByRole("columnheader", { name: "employee_name (String)", exact: true })
        .evaluate((header) => header.getBoundingClientRect().width);
    await editName.click();
    await expect(nameInput).toHaveCSS("height", "36px");
    await expect(nameInput).toHaveCSS("padding-left", "12px");
    await expect(nameInput).toHaveCSS("padding-right", "12px");
    await nameInput.fill("cancelled");
    await cancelName.click();
    await expect(editName).toBeFocused();
    await expect(nameInput).toHaveCount(0);
    expect(preflights).toBe(1);
    await editName.press("Enter");
    await expect(nameInput).toHaveValue("employee_name");
    const [nameBox, saveBox, cancelBox] = await Promise.all([
        nameInput.boundingBox(),
        saveName.boundingBox(),
        cancelName.boundingBox(),
    ]);
    if (!nameBox || !saveBox || !cancelBox) throw new Error("Expected three column editing controls");
    expect(saveBox.y + saveBox.height / 2).toBeCloseTo(nameBox.y + nameBox.height / 2, 0);
    expect(cancelBox.y).toBeCloseTo(saveBox.y, 0);
    expect(cancelBox.x).toBeGreaterThan(saveBox.x);
    const editingLayout = await nameInput.evaluate((input) => {
        const header = input.closest("th");
        const typeLabel = header?.querySelector(".vq-dataset-import-field-heading > span");
        if (!header || !typeLabel) throw new Error("Expected a field type in the column header");
        const type = typeLabel.getBoundingClientRect();
        const cell = header.getBoundingClientRect();
        return { width: cell.width, typeLeft: type.left, typeRight: type.right, right: cell.right };
    });
    expect(editingLayout.typeLeft).toBeGreaterThan(cancelBox.x + cancelBox.width);
    expect(editingLayout.typeRight).toBeLessThan(editingLayout.right);
    expect(editingLayout.width).toBeGreaterThan(originalWidth);
    expect(nameBox.width).toBeLessThan(160);
    await nameInput.fill("id");
    expect(requirePresent(await nameInput.boundingBox()).width).toBeLessThan(nameBox.width);
    await nameInput.fill("field_".repeat(12));
    const longWidth = requirePresent(await nameInput.boundingBox()).width;
    expect(longWidth).toBeGreaterThan(nameBox.width);
    expect(longWidth).toBeLessThanOrEqual(160);
    await preview.getByRole("cell", { name: "Ada", exact: true }).click();
    await expect(nameInput).toHaveCount(0);
    await expect(apply).toBeEnabled();

    await editName.click();
    await expect(nameInput).toHaveValue("employee_name");
    await nameInput.press("Tab");
    await expect(saveName).toBeFocused();
    await saveName.press("Tab");
    await expect(cancelName).toBeFocused();
    await cancelName.press("Tab");
    await expect(preview.getByRole("button", { name: "enabled", exact: true })).toBeFocused();
    await expect(nameInput).toHaveCount(0);

    await editName.click();
    await nameInput.fill("enabled");
    await nameInput.press("Enter");
    await expect(nameInput).toHaveAttribute("aria-invalid", "true");
    await nameInput.press("Tab");
    await expect(saveName).toBeFocused();
    await saveName.press("Enter");
    await expect(nameInput).toBeFocused();
    await expect(nameInput).toHaveValue("enabled");
    await expect(fieldNames).toHaveText("name");
    expect(preflights).toBe(1);
    await nameInput.press("Tab");
    await saveName.press("Shift+Tab");
    await expect(nameInput).toHaveAttribute("aria-invalid", "true");
    await expect(nameInput).toHaveAccessibleDescription("This field name already exists.");
    await nameInput.fill("candidate");
    await expect(nameInput).not.toHaveAttribute("aria-invalid", "true");
    await expect(preview.getByRole("alert")).toHaveCount(0);
    await page.route(
        "**/table-queries/import-preview",
        (route) => route.fulfill({ json: { issues: [{ row: 2, field: "candidate", code: "FIELD_TYPE" }] } }),
        { times: 1 },
    );
    await nameInput.press("Enter");
    await expect(nameInput).toHaveAccessibleDescription("2 · candidate · FIELD_TYPE");
    await expect(nameInput).toBeFocused();
    await expect(fieldNames).toHaveText("name");
    await expect(apply).toBeDisabled();
    await nameInput.press("Escape");
    await expect(preview.getByRole("alert")).toHaveCount(0);
    await expect(drawer).toBeVisible();
    await expect(editName).toBeFocused();

    await editName.click();
    await nameInput.fill("staff_name");
    const recheck = page.waitForResponse((response) =>
        new URL(response.url()).pathname.endsWith("/table-queries/import-preview"),
    );
    await saveName.click();
    const request = (await recheck).request().postDataJSON();
    expect(request.columns).toContainEqual({ header: "employee name", field: "staff_name", type: "string" });
    expect(
        request.dataset.source.rows.map(({ values }: { values: Record<string, unknown> }) => values.staff_name),
    ).toEqual(["Ada", "Bo"]);
    expect(request.dataset.source.rows[0].values).not.toHaveProperty("employee_name");
    await expect(preview.getByRole("columnheader", { name: "staff_name (String)", exact: true })).toBeVisible();
    await expect(preview.getByRole("columnheader", { name: "employee name", exact: true })).toHaveCount(0);
    await expect(preview.getByRole("cell", { name: "Ada", exact: true })).toBeVisible();
    await expect(fieldNames).toHaveText(["name"]);

    await apply.click();
    await expect(drawer.locator(".vq-dataset-field-name")).toHaveCount(5);
    await expect(fieldNames).toHaveText([keyField, "staff_name", "enabled", "score", "department"]);
    await expect(rowKeys.nth(0)).toHaveValue("id_001");
    await expect(rowKeys.nth(1)).toHaveValue("id_010");
    await expect(records.getByRole("textbox", { name: keyField, exact: true }).first()).toHaveValue("001");
    await expect(records.getByRole("textbox", { name: "staff_name", exact: true }).first()).toHaveValue("Ada");
    await expect(records.getByRole("combobox", { name: "enabled", exact: true }).first()).toContainText("True");
    await expect(records.getByRole("spinbutton", { name: "score", exact: true }).last()).toHaveValue("3.5");
    await expect(records.getByRole("textbox", { name: "department", exact: true }).last()).toHaveValue("42");
});

/**
 * * Use a tree draft to verify the import preview exposes parent-key columns and automatic ordering; after
 * * applying, read the actual input boxes to ensure parent references and sibling order are written to the
 * * correct rows.
 */
test("dataset tree import previews parent aliases and applies generated sibling orders", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic tree dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic tree dataset", exact: true });
    const input = drawer.getByRole("textbox", { name: "Import text" });
    await input.fill("parent,id,dept_code,dept_parent\n,001,A,\n001,003,A1,A\n,002,B,\n001,004,A2,A");
    await expect(drawer.getByText(/Parent key uses column parent\./u)).toBeVisible();
    await expect(
        drawer.getByText(/Sibling order will be generated within each parent group in file order\./u),
    ).toBeVisible();
    const preview = drawer.getByRole("table", { name: "Import preview", exact: true });
    await expect(preview.getByRole("columnheader", { name: "Parent node", exact: true })).toBeVisible();
    const orderHeading = preview.getByRole("columnheader", { name: "Sibling order", exact: true });
    const example = preview.getByRole("row", { name: /^\d+ id_004/u }).getByRole("cell");
    await expect(orderHeading).toHaveCSS("text-align", "center");
    await expect(example.nth(3)).toHaveCSS("text-align", "center");
    for (const index of [1, 2]) {
        await expect(example.nth(index)).toHaveCSS("font-family", /mono|consolas|menlo/i);
        await expect(example.nth(index)).toHaveCSS("position", "static");
    }
    await expect(preview.getByRole("row", { name: /^\d+ id_004/u }).locator("td:not(.vq-table-row-number)")).toHaveText(
        ["id_004", "id_001", "1", "001", "004", "A2", "A"],
    );
    await drawer.getByRole("button", { name: "Apply import" }).click();
    const records = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    const parents = records.getByRole("combobox", { name: "Parent node", exact: true });
    const orders = records.getByRole("spinbutton", { name: "Sibling order", exact: true });
    await expect(parents).toHaveCount(4);
    await expect(orders).toHaveCount(4);
    expect(await parents.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value))).toEqual([
        "Root node",
        "id_001",
        "Root node",
        "id_001",
    ]);
    expect(await orders.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value))).toEqual([
        "0",
        "0",
        "1",
        "1",
    ]);
});

test("the dataset import tab places Apply import next to Save draft", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const workspaceId = randomUUID();
    const id = randomUUID();
    const base = `/api/v1/workspaces/${workspaceId}`;
    const resourcePath = `${base}/resources/${id}`;
    const user = { id: "owner", email: "owner@example.test", displayName: "Owner", systemAdmin: false };
    const workspace = { id: workspaceId, key: "import-test", name: "Import test", role: "OWNER", archived: false };
    const rows = [{ key: "original", values: { title: "Original value" } }];
    const emptyPage = { items: [], page: 1, size: 25, total: 0, totalPages: 0 };
    const responses: Record<string, unknown> = {
        "/api/v1/setup": { initialized: true },
        "/api/v1/me": identityFixture(user),
        "/api/v1/workspaces": {
            ...emptyPage,
            items: [{ ...workspace, workspaceId: workspace.id }],
            total: 1,
            totalPages: 1,
        },
        "/api/v1/notifications": { items: [], unreadCount: 0 },
        [base]: { ...workspace, workspaceId: workspace.id },
        [resourcePath]: { id, workspaceId, key: "data", name: "Import dataset", kind: "DATASET", status: "DRAFT" },
        [`${resourcePath}/draft`]: {
            resourceId: id,
            revision: 1,
            documentHash: "a".repeat(64),
            content: {
                kind: "DATASET",
                document: {
                    schemaVersion: "2.0",
                    shape: "TABLE",
                    fields: { title: { type: "string", required: true, nullable: false } },
                    source: { kind: "STATIC", rows },
                },
            },
        },
        [`${resourcePath}/versions`]: emptyPage,
        [`${resourcePath}/dependents`]: emptyPage,
    };
    await page.route("**/api/v1/**", (route) => {
        const path = new URL(route.request().url()).pathname;
        return path in responses ? route.fulfill({ json: responses[path] }) : route.abort();
    });
    await serveFormPages(page, "**/table-queries**", { resourceId: id, revision: 1, rows });
    await page.route("**/table-queries/import-preview", (route) => route.fulfill({ json: { issues: [] } }));
    await page.goto(`/resources/datasets/${id}?workspaceId=${workspaceId}`);
    await page.getByRole("tab", { name: "Import", exact: true }).click();
    const panel = page.getByRole("tabpanel", { name: "Import", exact: true });
    const apply = panel.getByRole("button", { name: "Apply import", exact: true });
    const save = panel.getByRole("button", { name: "Save draft", exact: true });
    await expect(apply).toBeDisabled();
    const body = panel.locator(".vq-dataset-import-body");
    await expect(panel.getByText("Import rows", { exact: true })).toHaveCount(0);
    await expect(body).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(body).toHaveCSS("border-width", "1px");
    await expect(body).toHaveCSS("border-style", "solid");
    await expect(body.getByRole("button", { name: "Publish version", exact: true })).toBeVisible();
    for (const name of ["JSON", "Excel", "Text", "CSV"]) {
        await body.getByRole("radio", { name, exact: true }).check();
        const input =
            name === "Text"
                ? body.getByRole("textbox", { name: "Import text" })
                : body.getByRole("button", { name: "Choose import file" });
        await expect(input).toBeVisible();
        if (name === "Text" || name === "CSV") {
            await page.locator(".vq-content-inner").screenshot({ path: test.info().outputPath(name + ".png") });
        }
    }
    const file = panel.getByLabel("Import file", { exact: true });
    const rejection = { row: 2, field: "title", code: "INVALID_VALUE" };
    await page.route(
        "**/table-queries/import-preview",
        (route) => route.fulfill({ json: { issues: [rejection, rejection] } }),
        { times: 1 },
    );
    await file.setInputFiles({
        name: "rows.csv",
        mimeType: "text/csv",
        buffer: Buffer.from("key,title\nimported,Rejected value"),
    });
    const failure = page.getByRole("dialog", { name: "Operation failed", exact: true });
    await expect(failure.getByRole("listitem")).toHaveText(["2 · title · INVALID_VALUE"]);
    await page.keyboard.press("Escape");
    await expect(panel.getByRole("button", { name: "Choose import file" })).toBeFocused();
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await expect(apply).toBeDisabled();
    await file.setInputFiles({
        name: "rows.csv",
        mimeType: "text/csv",
        buffer: Buffer.from("key,title\nimported,New value"),
    });
    await expect(panel.getByRole("cell", { name: "New value", exact: true })).toBeVisible();
    await expect(apply).toBeEnabled();
    const [applyBox, saveBox] = await Promise.all([apply.boundingBox(), save.boundingBox()]);
    if (!applyBox || !saveBox) throw new Error("Expected visible draft actions");
    expect(applyBox.y).toBeCloseTo(saveBox.y, 0);
    expect(applyBox.x + applyBox.width).toBeLessThan(saveBox.x);
    await apply.click();
    const feedback = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    await feedback.getByRole("button", { name: "OK", exact: true }).click();
    await expect(save).toBeFocused();
});

test("a wide import preview keeps the row values aligned when changing the column page", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const headers = Array.from({ length: 27 }, (_, index) => `field_${index + 1}`);
    const values = headers.map((header) => `value of ${header}`);
    const firstKey = "imported_".padEnd(145, "a");
    await drawer.getByRole("textbox", { name: "Import text", exact: true }).fill(
        [
            ["key", ...headers],
            [firstKey, ...values],
            ["other_row", ...values],
        ]
            .map((row) => row.join(","))
            .join("\n"),
    );
    const preview = drawer.getByRole("table", { name: "Import preview", exact: true });
    const destinationHeaders = preview.locator("thead th:not(.vq-table-row-number)");
    await expect(destinationHeaders).toHaveCount(11);
    await expect(preview.getByRole("cell", { name: firstKey, exact: true })).toHaveCSS("white-space", "nowrap");
    const toolbar = drawer
        .locator(".vq-data-table-toolbar")
        .filter({ has: page.getByRole("combobox", { name: /^(Search row keys|搜索数据行标识)$/u }) });
    const toolbarControls = [
        toolbar.getByRole("combobox", { name: "Search row keys", exact: true }),
        toolbar.getByRole("combobox", { name: "Search column mappings", exact: true }),
        toolbar.getByRole("button", { name: "All", exact: true }),
        toolbar.getByRole("button", { name: "Sort", exact: true }),
        toolbar.getByRole("button", { name: "Download", exact: true }),
    ];
    for (const width of ["425px", "1280px"]) {
        if (width === "1280px") await resizeDrawer(drawer, "wide");
        await expect(drawer).toHaveCSS("width", width);
        await expect(toolbar.getByRole("combobox", { name: /^Search / })).toHaveCount(2);
        for (const field of toolbarControls.slice(0, 2)) {
            const available = await field.evaluate(async (input: HTMLInputElement) => {
                await document.fonts.ready;
                const context = document.createElement("canvas").getContext("2d");
                if (!context) throw new Error("Unable to measure the search prompt");
                context.font = getComputedStyle(input).font;
                return input.clientWidth - context.measureText(input.placeholder).width;
            });
            expect(available, "Both import search prompts must fit at " + width).toBeGreaterThanOrEqual(0);
        }
        expect(await toolbar.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    }
    const toolbarBoxes = await Promise.all(toolbarControls.map((control) => control.boundingBox()));
    const toolCenters = toolbarBoxes.map((box) => {
        if (!box) throw new Error("Expected a visible import toolbar control");
        return box.y + box.height / 2;
    });
    expect(Math.max(...toolCenters) - Math.min(...toolCenters)).toBeLessThan(1);
    expect(await preview.locator("..").evaluate((viewport) => viewport.scrollWidth > viewport.clientWidth)).toBe(true);
    await expect(destinationHeaders.first()).toHaveCSS("position", "static");
    await expect(destinationHeaders.last()).toHaveCSS("position", "static");
    await expect(
        preview
            .getByRole("row", { name: /^\d+ imported/u })
            .getByRole("cell")
            .first(),
    ).toHaveCSS("position", "static");
    await expect(
        preview
            .getByRole("row", { name: /^\d+ imported/u })
            .getByRole("cell")
            .last(),
    ).toHaveCSS("position", "static");
    const columnPager = drawer.getByRole("navigation", { name: "Import column pagination", exact: true });
    await columnPager.getByRole("button", { name: "3", exact: true }).click();
    await expect(destinationHeaders).toHaveCount(8);
    await expect(
        preview.getByRole("row", { name: /^\d+ imported/u }).locator("td:not(.vq-table-row-number)"),
    ).toHaveText([firstKey, ...Array.from({ length: 7 }, (_, i) => "value of field_" + (21 + i))]);
    const exportPreview = async () => {
        const [file] = await Promise.all([
            page.waitForEvent("download"),
            toolbar.getByRole("button", { name: "Download", exact: true }).click(),
        ]);
        return tableDownload(page, file);
    };
    expect((await exportPreview()).slice(1)).toEqual([
        [firstKey, ...values],
        ["other_row", ...values],
    ]);
    const columnSearch = drawer.getByRole("combobox", { name: "Search column mappings", exact: true });
    await columnSearch.fill("field_12");
    await drawer.getByRole("option", { name: "field_12", exact: true }).click();
    await expect(preview.getByRole("columnheader", { name: "field_12 (String)", exact: true })).toBeVisible();
    await expect(
        preview.getByRole("row", { name: /^\d+ imported/u }).locator("td:not(.vq-table-row-number)"),
    ).toHaveText([firstKey, "value of field_12"]);
    const rowSearch = drawer.getByRole("combobox", { name: "Search row keys", exact: true });
    await rowSearch.fill("other");
    await drawer.getByRole("option", { name: "other_row", exact: true }).click();
    await expect(preview.getByRole("cell", { name: firstKey, exact: true })).toHaveCount(0);
    await expect(preview.getByRole("cell", { name: "other_row", exact: true })).toBeVisible();
    expect((await exportPreview()).slice(1)).toEqual([["other_row", "value of field_12"]]);
    await toolbar.getByRole("button", { name: "All", exact: true }).click();
    await expect(rowSearch).toHaveValue("");
    await expect(columnSearch).toHaveValue("");
    await expect(destinationHeaders).toHaveCount(11);
    await expect(preview.getByRole("cell", { name: firstKey, exact: true })).toBeVisible();
    await page.evaluate(() =>
        window.dispatchEvent(new StorageEvent("storage", { key: "veriq.language", newValue: "zh" })),
    );
    await expect(drawer.getByRole("combobox", { name: "搜索数据行标识", exact: true })).toBeVisible();
    await expect(drawer.getByRole("combobox", { name: "搜索列映射", exact: true })).toBeVisible();
    await expect(toolbar.getByRole("button", { name: "查看全部", exact: true })).toBeVisible();
    const keyHeading = drawer
        .getByRole("table", { name: "导入预览", exact: true })
        .getByRole("columnheader", { name: "数据行 Key", exact: true });
    await expect(keyHeading).toBeVisible();
    expect(
        await keyHeading.evaluate((header) => {
            const range = document.createRange();
            range.selectNodeContents(header);
            return range.getClientRects().length;
        }),
    ).toBe(1);
});

/**
 * An ordinary click must pass through the correct visual level to reach the confirm button; the count change
 * and subsequent input together prove the drawer remains usable after nested confirmation.
 * Only asserting the dialog is visible cannot detect being blocked by a higher-layer mask, so actual clicks
 * and visible state updates are retained.
 */
test("nested archive confirmation receives an ordinary click and leaves the sheet usable", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic resource", exact: true }).click();
    await page.getByRole("button", { name: "Archive synthetic resource", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "Archive synthetic resource?", exact: true });
    await expect(confirmation).toBeVisible();
    await expect(confirmation).toHaveAttribute("data-vq-dialog", "center");
    await confirmation.getByRole("button", { name: "Confirm archive", exact: true }).click();
    await expect(confirmation).toBeHidden();
    await expect(page.getByRole("status")).toHaveText("Archive confirmations: 1");
    await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toHaveAttribute(
        "data-vq-dialog",
        "sheet",
    );
    const phrase = page.getByRole("textbox", { name: "Synthetic recovery phrase", exact: true });
    await phrase.fill("edited synthetic phrase");
    await expect(phrase).toHaveValue("edited synthetic phrase");
});

/**
 * The cancel path separately uses a real pointer click, requiring the confirmation count to keep its original
 * value, avoiding verifying only the affirmative action while missing the cancel button on the same level.
 * The drawer must continue to exist, and a subsequent normal close proves cancel did not mistakenly close the
 * outer editing session.
 */
test("nested cancel preserves the count and the sheet", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic resource", exact: true }).click();
    await page.getByRole("button", { name: "Archive synthetic resource", exact: true }).click();
    await page.getByRole("button", { name: "Cancel archive", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText("Archive confirmations: 0");
    await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close", exact: true }).click();
});

/**
 * Nested exit should affect only the topmost confirmation; once visible, first verify the confirm button is
 * operable, then send the exit key, avoiding judging readiness only from the panel appearing.
 * The action dry run does not trigger confirm business and does not guarantee the keyboard listener is ready;
 * below must still verify the outer layer is editable and the count unchanged.
 */
test("Escape dismisses only the nested confirmation", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic resource", exact: true }).click();
    await page.getByRole("button", { name: "Archive synthetic resource", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Archive synthetic resource?", exact: true })).toBeVisible();
    await page
        .getByRole("dialog", { name: "Archive synthetic resource?", exact: true })
        .getByRole("button", { name: "Confirm archive", exact: true })
        .click({ trial: true });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Archive synthetic resource?", exact: true })).toBeHidden();
    await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeVisible();
    await expect(page.getByRole("status")).toHaveText("Archive confirmations: 0");
    const phrase = page.getByRole("textbox", { name: "Synthetic recovery phrase", exact: true });
    await phrase.fill("still editable");
    await expect(phrase).toHaveValue("still editable");
});

/**
 * Edit and add entries each go through two rounds of open and close, opened each time by key from the exact
 * original node, to detect focus loss caused by strict mode or repeated mounting.
 * The two exit methods generate tests independently; an earlier exit failure does not prevent the other
 * close entry from getting its own diagnostics.
 */
for (const openerName of ["Edit synthetic resource", "Create synthetic resource"]) {
    for (const closeWith of ["Escape", "Close"]) {
        test(`${openerName} restores its exact live opener after ${closeWith}`, async ({ page }) => {
            const opener = page.getByRole("button", { name: openerName, exact: true });
            for (let cycle = 0; cycle < 2; cycle += 1) {
                await opener.focus();
                await expect(opener).toBeFocused();
                await page.keyboard.press("Enter");
                await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeVisible();
                if (closeWith === "Escape") await page.keyboard.press("Escape");
                else await page.getByRole("button", { name: "Close", exact: true }).click();
                await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeHidden();
                await expect(opener).toBeFocused();
            }
        });
    }
}

/**
 * Simulate a list refresh removing the original entry; after closing, only require focus to still belong to a
 * live document and other entries to remain usable, without imposing an as-yet-unselected fallback target.
 * The modal panel hides the background's accessible roles, so capture the original node first, and after the
 * panel opens operate only on that handle and release it at the end.
 */
test("a detached opener allows safe close and another live opener", async ({ page }) => {
    const opener = page.getByRole("button", { name: "Edit synthetic resource", exact: true });
    const openerNode = await opener.elementHandle();
    if (!openerNode) throw new Error("DETACHED_OPENER_NODE_MISSING");
    try {
        await opener.focus();
        await page.keyboard.press("Enter");
        await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeVisible();
        await openerNode.evaluate((element) => element.remove());
    } finally {
        await openerNode.dispose();
    }
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeHidden();
    expect(await page.evaluate(() => document.activeElement?.isConnected)).toBe(true);
    await page.getByRole("button", { name: "Create synthetic resource", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeVisible();
});

/**
 * Focus moves from the drawer close button into the input, then to the field help below it, ensuring the
 * actual keyboard order matches the order displayed in the interface.
 * The field's own native label is used to find the help button, neither binding to the question-mark defect
 * name nor requiring any new hidden locator marker.
 * After reaching help there must also be a semantic name, complete visible text, and a described-by
 * relationship; merely putting the button back in order while losing suggestion content is not enough.
 */
test("Tab reaches meaningful field help and exposes its complete advice", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic resource", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic resource", exact: true });
    const input = drawer.getByRole("textbox", { name: "Synthetic recovery phrase", exact: true });
    const help = drawer.getByRole("button", { name: "Help for Synthetic recovery phrase", exact: true });
    await page.getByRole("button", { name: "Close", exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(input).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(help).toBeFocused();
    await expect(help.locator('svg[aria-hidden="true"]')).toBeVisible();
    const [inputBox, helpBox] = await Promise.all([input.boundingBox(), help.boundingBox()]);
    if (!inputBox || !helpBox) throw new Error("The field and help button must be visible");
    expect(helpBox.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height);
    await expect(help).toHaveAccessibleName(/Synthetic recovery phrase/i);
    const advice = "Use a unique synthetic recovery phrase. Store it offline and never reuse an account password.";
    const tooltip = page.getByRole("tooltip").filter({ hasText: advice });
    await page.mouse.move(0, 0);
    await expect(tooltip).toHaveText(advice);
    await expect(tooltip).toBeVisible();
    await expect(tooltip.getByText(advice, { exact: true })).toHaveCSS("font-size", "12px");
    await expect(help).toHaveAccessibleDescription(advice);
    const tooltipBox = await tooltip.boundingBox();
    if (!tooltipBox) throw new Error("The help text must be visible");
    expect(tooltipBox.y).toBeGreaterThanOrEqual(helpBox.y + helpBox.height);
    expect(await adviceIsUnobscured(page, advice), "Every rendered advice character must be above the drawer").toBe(
        true,
    );
    await page.keyboard.press("Escape");
    await expect(tooltip).toBeHidden();
    await expect(help).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(drawer.getByRole("button", { name: "Archive synthetic resource", exact: true })).toBeFocused();
});

/**
 * * Both explicit required fields and implicit optional fields go through browser measurement; help text is
 * * placed below the input and supplements the original screen-reader description without changing the field name.
 */
for (const { name, hint, description, required } of [
    {
        name: "Synthetic nickname",
        hint: "Shown to synthetic peers.",
        description: "Visible to current members. Shown to synthetic peers.",
        required: true,
    },
    {
        name: "Synthetic initials",
        hint: "Used in the avatar.",
        description: "Used in the avatar.",
        required: false,
    },
]) {
    test(`inline guidance follows the control for ${name}`, async ({ page }) => {
        await page.getByRole("button", { name: "Edit synthetic resource", exact: true }).click();
        const drawer = page.getByRole("dialog", { name: "Synthetic resource", exact: true });
        const caption = drawer.locator("label").filter({ has: page.getByText(name, { exact: true }) });
        const label = caption.getByText(name, { exact: true });
        const advice = drawer.getByText(hint, { exact: true });
        const input = drawer.getByRole("textbox", { name, exact: true });
        const [labelBox, inputBox, adviceBox] = await Promise.all([
            label.boundingBox(),
            input.boundingBox(),
            advice.boundingBox(),
        ]);
        if (!labelBox || !inputBox || !adviceBox) throw new Error("The field, label and advice must be visible");
        expect(inputBox.y).toBeGreaterThanOrEqual(labelBox.y + labelBox.height);
        expect(adviceBox.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height);
        await expect(advice).toHaveCSS("font-size", "12px");
        await expect(input).toHaveAccessibleDescription(description);
        await expect(input).toHaveJSProperty("required", required);

        const marker = caption.getByText("*", { exact: true });
        if (required) {
            await expect(marker).toHaveCSS("color", "rgb(166, 45, 45)");
            const markerBox = await marker.boundingBox();
            if (!markerBox) throw new Error("The required marker must be visible");
            expect(markerBox.x + markerBox.width).toBeLessThanOrEqual(labelBox.x);
            expect(markerBox.y).toBeLessThan(labelBox.y + labelBox.height);
            expect(markerBox.y + markerBox.height).toBeGreaterThan(labelBox.y);
        } else {
            await expect(marker).toHaveCount(0);
        }
    });
}

/**
 * Verify the shared 425px initial and minimum width, retaining the draft through resizing.
 */
test("the right drawer can be resized down to 425px and retains its draft", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const trigger = page.getByRole("button", { name: "Edit synthetic resource", exact: true });
    await trigger.press("Enter");
    const drawer = page.getByRole("dialog", { name: "Synthetic resource", exact: true });
    await expect(drawer).toHaveCSS("width", "425px");
    await expect(drawer).toHaveCSS("border-radius", "0px");
    const input = drawer.getByRole("textbox", { name: /Synthetic recovery phrase/ });
    await input.fill("Unsaved synthetic advice");
    await resizeDrawer(drawer, "wide");
    await expect(drawer).toHaveCSS("width", "1280px");
    await resizeDrawer(drawer, "narrow");
    await expect(drawer).toHaveCSS("width", "425px");
    await page.setViewportSize({ width: 1600, height: 900 });
    const handle = drawer.locator(".vq-sheet-resizer");
    await expect
        .poll(async () => {
            const [grip, panel] = await Promise.all([handle.boundingBox(), drawer.boundingBox()]);
            return grip && panel ? Math.abs(grip.x - panel.x) : Infinity;
        })
        .toBeLessThan(3);
    const bounds = await handle.boundingBox();
    const drawerBounds = await drawer.boundingBox();
    if (!bounds || !drawerBounds) throw new Error("The drawer and the resize handle must be visible");
    const handleX = bounds.x + bounds.width / 2;
    const handleY = bounds.y + bounds.height / 2;
    await page.mouse.move(handleX, handleY);
    await page.mouse.down();
    await page.mouse.move(handleX - 80, handleY, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await drawer.boundingBox())?.width ?? 0).toBeCloseTo(505, 0);
    const wider = await handle.boundingBox();
    if (!wider) throw new Error("The resized drawer handle must remain visible");
    await page.mouse.move(wider.x + wider.width / 2, handleY);
    await page.mouse.down();
    await page.mouse.move(1590, handleY, { steps: 5 });
    await page.mouse.up();
    await expect(drawer).toHaveCSS("width", "425px");
    await page.setViewportSize({ width: 1920, height: 900 });
    await expect(drawer).toHaveCSS("width", "425px");
    await expect(input).toHaveValue("Unsaved synthetic advice");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(trigger).toBeFocused();
});

/**
 * When long content shows a traditional scrollbar, the actual distance from the dialog title to the left and
 * right outer edges should still be equal.
 */
test("dialogs keep equal horizontal whitespace with and without scrollbars", async ({ page }) => {
    await page.addStyleTag({ content: "::-webkit-scrollbar { width: 14px; }" });
    await page.getByRole("button", { name: "Edit synthetic resource", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Synthetic resource", exact: true });
    await sheet.getByRole("button", { name: "Archive synthetic resource", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Archive synthetic resource?", exact: true });
    const heading = dialog.getByRole("heading", { name: "Archive synthetic resource?", exact: true });
    const expectEqualSides = async () => {
        const [outer, inner] = await Promise.all([dialog.boundingBox(), heading.boundingBox()]);
        if (!outer || !inner) throw new Error("Dialog and its heading must be visible");
        const left = inner.x - outer.x;
        const right = outer.x + outer.width - inner.x - inner.width;
        expect(left).toBeGreaterThan(0);
        expect(left).toBeCloseTo(right, 1);
    };
    await expectEqualSides();
    await dialog.evaluate((element) => {
        element.style.maxHeight = "180px";
        element.style.overflowY = "auto";
        const longContent = document.createElement("div");
        longContent.style.height = "400px";
        element.append(longContent);
    });
    await expect.poll(() => dialog.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
    await expectEqualSides();
});

/**
 * Check the shared text button dimensions and keyboard order across both presentation sizes.
 */
test("default and regular text buttons share the control dimensions", async ({ page }) => {
    const button = page.getByRole("button", { name: "Default synthetic action", exact: true });
    const regular = page.getByRole("button", { name: "Regular synthetic action", exact: true });
    for (const control of [button, regular]) {
        await expect(control).toHaveCSS("height", "36px");
        await expect(control).toHaveCSS("padding-left", "12px");
        await expect(control).toHaveCSS("padding-right", "12px");
    }
    await button.focus();
    await page.keyboard.press("Tab");
    await expect(regular).toBeFocused();
});

/**
 * Check pagination typography and dimensions at supported widths, retaining long numbers and keyboard paging.
 */
test("pagination follows table typography and fits wide page numbers", async ({ page }) => {
    await page.goto("/tests/interaction-fixture.html?pagination");
    const row = page.getByRole("cell", { name: "Synthetic member", exact: true });
    const navigation = page.getByRole("navigation", { name: "Synthetic table pages", exact: true });
    const previous = navigation.getByRole("button", { name: "Previous", exact: true });
    const current = navigation.getByRole("button", { name: "10001", exact: true });
    const next = navigation.getByRole("button", { name: "Next", exact: true });
    for (const width of [1280, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        const bodySize = await row.evaluate((cell) => getComputedStyle(cell).fontSize);
        for (const button of [previous, current, next]) {
            await expect(button).toHaveCSS("font-size", bodySize);
            await expect(button).toHaveCSS("height", "36px");
        }
        const layout = await current.evaluate((button) => {
            const range = document.createRange();
            range.selectNodeContents(button);
            const text = range.getBoundingClientRect();
            const box = button.getBoundingClientRect();
            return text.left >= box.left && text.right <= box.right;
        });
        expect(layout).toBe(true);
    }
    await expect(current).toHaveAttribute("aria-current", "page");
    await next.press("Enter");
    await expect(navigation.getByRole("button", { name: "10002", exact: true })).toHaveAttribute(
        "aria-current",
        "page",
    );
    await expect(next).toBeDisabled();
});

/**
 * * Hover both page numbers with the mouse and read the actual background and text colors, then focus by
 * * keyboard while the mouse still rests, verifying that focus does not override hover or selection.
 */
for (const [theme, plainHover, plainText] of [
    ["light", "rgb(242, 244, 247)", "rgb(52, 64, 84)"],
    ["dark", "rgb(38, 50, 68)", "rgb(208, 213, 221)"],
] as const) {
    test(`pagination keeps hover and selection colors on focus in the ${theme} theme`, async ({ page }) => {
        await page.goto("/tests/interaction-fixture.html?pagination");
        await page.locator("html").evaluate((root, theme) => {
            root.dataset.theme = theme;
        }, theme);
        const navigation = page.getByRole("navigation", { name: "Synthetic table pages", exact: true });
        const plain = navigation.getByRole("button", { name: "10000", exact: true });
        const current = navigation.getByRole("button", { name: "10001", exact: true });
        await plain.hover();
        await expect(plain).toHaveCSS("background-color", plainHover);
        await expect(plain).toHaveCSS("color", plainText);
        await expect(current).toHaveCSS("background-color", "rgb(70, 95, 255)");
        await expect(current).toHaveCSS("color", "rgb(255, 255, 255)");

        await current.hover();
        await expect(current).toHaveCSS("background-color", "rgb(54, 65, 245)");
        await expect(current).toHaveCSS("color", "rgb(255, 255, 255)");

        await plain.focus();
        await page.keyboard.press("Tab");
        await expect(current).toBeFocused();
        expect(await current.evaluate((button) => button.matches(":hover:focus-visible"))).toBe(true);
        await expect(current).toHaveCSS("background-color", "rgb(54, 65, 245)");
        await expect(current).toHaveCSS("color", "rgb(255, 255, 255)");
        await expect(current).toHaveCSS("outline-style", "none");
    });
}

/**
 * * Dataset empty state, filter no-match, and imported-row-key-only keep their respective headers; the
 * * explanation must be a real cell spanning all columns of the current header.
 */
test("dataset editor keeps column headers above empty results", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const fields = drawer.getByRole("group", { name: "Dataset fields", exact: true });
    const rows = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    await rows.getByRole("button", { name: "Remove row", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Remove row", exact: true })
        .getByRole("button", { name: "Remove row", exact: true })
        .click();
    await expect(rows.getByRole("columnheader", { name: "Row key" })).toBeVisible();
    const empty = rows.getByRole("cell", { name: "No data", exact: true });
    await expect(empty).toHaveAttribute("colspan", "4");
    await expect(empty).toHaveCSS("text-align", "center");
    await drawer.getByRole("button", { name: "Add row", exact: true }).click();
    const addRow = page.getByRole("dialog", { name: "Add row", exact: true });
    await addRow.getByRole("textbox", { name: "name", exact: true }).fill("Synthetic row");
    await addRow.getByRole("button", { name: "Add row", exact: true }).click();
    await drawer.getByRole("searchbox", { name: "Search row keys", exact: true }).fill("unmatched-row-key");
    const filtered = rows.getByRole("cell", { name: "No data" });
    await expect(filtered).toHaveAttribute("colspan", "4");
    await expect(filtered).toHaveCSS("text-align", "center");
    const offset = await filtered.evaluate((cell) => {
        const viewport = cell.closest(".table-scroll");
        if (!viewport) throw new Error("Missing dataset viewport");
        const text = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT).nextNode();
        if (!text) throw new Error("Missing empty result");
        const range = document.createRange();
        range.selectNodeContents(text);
        const bounds = viewport.getBoundingClientRect();
        const label = range.getBoundingClientRect();
        return Math.abs((label.left + label.right - bounds.left - bounds.right) / 2);
    });
    expect(offset).toBeLessThanOrEqual(1);
    await fields.getByRole("button", { name: "Remove field", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Remove field", exact: true })
        .getByRole("button", { name: "Remove field", exact: true })
        .click();
    const emptyFields = fields.getByText("No data", { exact: true });
    await expect(emptyFields).toBeVisible();
    await expect(emptyFields).toHaveCSS("min-height", "48px");
    await expect(emptyFields).toHaveCSS("place-items", "center");
    await expect(filtered).toHaveAttribute("colspan", "3");

    const importPreview = drawer.getByRole("table", { name: "Import preview", exact: true });
    await expect(importPreview).toHaveCount(0);
    await drawer.getByRole("textbox", { name: "Import text", exact: true }).fill("key\nimported_row\n");
    await expect(importPreview.getByRole("columnheader")).toHaveText(["#", "Row key"]);
    await expect(importPreview.getByRole("cell", { name: "imported_row", exact: true })).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Apply import", exact: true })).toBeEnabled();
    const emptyBounds = await drawer.locator("td.vq-table-empty:visible").evaluateAll((cells) =>
        cells.map((cell) => {
            const range = document.createRange();
            range.selectNodeContents(cell);
            const text = range.getBoundingClientRect(),
                bounds = cell.getBoundingClientRect();
            return {
                height: bounds.height,
                vertical: getComputedStyle(cell).verticalAlign,
                offset: Math.abs((text.top + text.bottom - bounds.top - bounds.bottom) / 2),
            };
        }),
    );
    expect(emptyBounds.length).toBeGreaterThan(0);
    for (const bounds of emptyBounds) {
        expect(bounds.height).toBeCloseTo(48);
        expect(bounds.vertical).toBe("middle");
        expect(bounds.offset).toBeLessThan(2);
    }
});

/**
 * * The real conversation component delegates follow-up through an authorized run card; across conversations
 * * and after reopening only the current conversation's task shows, and stopping follow-up keeps the original
 * * run state.
 */
test("background following survives reopening and leaves the conversation and run independent", async ({ page }) => {
    test.setTimeout(55_000);
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const root = `/api/v1/workspaces/${workspaceId}`;
    const base = `${root}/agent/sessions`;
    const first = {
        id: "00000000-0000-4000-8000-000000000003",
        title: "Release tests",
        archived: false,
        createdAt: "2026-01-01T00:00:00Z",
    };
    const second = { ...first, id: "00000000-0000-4000-8000-000000000004", title: "Another conversation" };
    const thread = `${base}/${first.id}`;
    const otherThread = `${base}/${second.id}`;
    const runId = "00000000-0000-4000-8000-000000000005";
    const taskId = "00000000-0000-4000-8000-000000000006";
    const task = { id: taskId, runId, mode: "MANUAL", state: "FOLLOWING" };
    const turn = {
        id: "00000000-0000-4000-8000-000000000007",
        createdAt: first.createdAt,
        text: "Watch this run",
        status: "COMPLETED",
    };
    const proposal = {
        type: "TRIGGER_PLAN",
        planId: "00000000-0000-4000-8000-000000000009",
        planRevision: 1,
        delegateRun: true,
    };
    const queries: string[] = [];
    const taskPages: number[] = [];
    let failNextTaskPage = false;
    let created = false;
    let revoked = false;
    let finished = false;
    let analyzing = false;
    let analysis: { basis: string; suggestions: string[] } | undefined;
    const analysisTask = () => ({
        id: "00000000-0000-4000-8000-000000000008",
        runId,
        mode: "MANUAL",
        state: analysis ? "COMPLETED" : "ANALYZING",
        analysis,
    });
    const savedTurns: Record<string, unknown>[] = [{ ...turn, relatedRunId: runId, proposal }];
    const submissions: Record<string, unknown>[] = [];
    const requests: string[] = [];
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const { pathname, searchParams } = new URL(request.url());
        const data = (value: unknown) => route.fulfill({ json: value });
        const rows = (items: unknown[]) =>
            data({ items, page: 1, size: 25, total: items.length, totalPages: items.length ? 1 : 0 });
        if (pathname === root + "/agent/settings") return data({ providerStatus: "READY" });
        if (pathname === base) return rows(searchParams.get("archived") === "false" ? [first, second] : []);
        if (pathname === thread) return data(first);
        if (pathname === otherThread) return data(second);
        if (pathname === thread + "/turns" && request.method() === "GET") return rows(savedTurns);
        if (pathname === thread + "/turns" && request.method() === "POST") {
            const body = request.postDataJSON();
            submissions.push(body);
            const confirmed = {
                ...turn,
                id: body.requestId,
                text: body.text,
                reply: "Plan confirmed.",
                receipt: { type: "TRIGGER_PLAN", planId: proposal.planId, planRevision: 1, runId, decision: "REUSED" },
            };
            savedTurns.push(confirmed);
            return data(confirmed);
        }
        if (pathname === otherThread + "/turns" || pathname === otherThread + "/tasks") return rows([]);
        if (pathname === root + `/runs/${runId}/report/header`) {
            return data({
                run: { id: runId, workspaceId, state: finished ? "FINISHED" : "RUNNING" },
                finishedCaseCount: 0,
                statistics: { caseCount: 0 },
                gateAtExecution: { passed: true },
                gateNow: { passed: true },
            });
        }
        if (pathname.endsWith("/events/stream")) return route.abort();
        if (pathname === thread + "/tasks" && request.method() === "GET") {
            if (revoked) return route.fulfill({ status: 404, json: { code: "AGENT_SESSION_NOT_FOUND" } });
            if (searchParams.has("runId")) {
                expect(searchParams.get("runId")).toBe(runId);
                expect(searchParams.get("size")).toBe("1");
                return rows(analyzing ? [analysisTask()] : created ? [task] : []);
            }
            expect(searchParams.get("size")).toBe("100");
            const number = Number(searchParams.get("page"));
            taskPages.push(number);
            if (number === 2 && failNextTaskPage) {
                failNextTaskPage = false;
                return route.fulfill({ status: 503, json: { code: "SERVICE_UNAVAILABLE" } });
            }
            if (searchParams.has("q")) {
                queries.push(requirePresent(searchParams.get("q")));
                await new Promise((resolve) => setTimeout(resolve, 180));
                return rows([]);
            }
            const saved = analyzing ? [analysisTask(), task] : created ? [task] : [];
            const items =
                number === 2
                    ? [{ ...task, id: "last-task", runId: "loaded-extra-run", state: "COMPLETED" }]
                    : [
                          ...saved,
                          ...Array.from({ length: 100 - saved.length }, (_, index) => ({
                              ...task,
                              id: `saved-task-${index}`,
                              runId: `saved-run-${index}`,
                              state: "COMPLETED",
                          })),
                      ];
            return data({ items, page: number, size: 100, total: 101, totalPages: 2 });
        }
        requests.push(pathname);
        if (pathname === thread + "/tasks" && request.method() === "POST") {
            const requestId = expect.stringMatching(/^[a-f0-9-]{36}$/);
            if (created) {
                expect(request.postDataJSON()).toEqual({ runId, requestId, analyze: true });
                analyzing = true;
                return data(analysisTask());
            }
            expect(request.postDataJSON()).toEqual({ runId, requestId });
            created = true;
            return data(task);
        }
        if (pathname === thread + "/turns/stream") {
            const message = request.postDataJSON();
            submissions.push(message);
            const reply = { ...turn, id: message.requestId, text: message.text, reply: "Received" };
            savedTurns.push(reply);
            return route.fulfill({
                contentType: "text/event-stream",
                body: `event: done\ndata: ${JSON.stringify(reply)}\n\n`,
            });
        }
        if (pathname === `${thread}/tasks/${taskId}/stop` && request.method() === "POST") {
            expect(request.postData()).toBeNull();
            task.state = "STOPPED";
            return data(task);
        }
        return route.abort();
    });
    await page.goto("/tests/interaction-fixture.html?agent-appearance=page");
    const choose = async (title: string) => {
        await page.getByRole("button", { name: "Session history", exact: true }).click();
        await page.getByRole("button", { name: title, exact: true }).click();
    };
    await choose(first.title);
    const report = page.getByRole("region", { name: "Run status" });
    const systemMessage = page.locator(".vq-agent-system-message").filter({ has: report });
    await expect(systemMessage.getByText("VeriQ", { exact: true })).toBeVisible();
    await expect(report).toHaveClass(/vq-agent-reply-body/);
    const runActions = report.locator(".vq-agent-message-actions");
    await expect(runActions).toHaveCSS("justify-content", /^(flex-end|flow-end)$/);
    const follow = runActions.getByRole("button", { name: "Follow in background" });
    await expect(follow).toHaveClass(/vq-btn-ghost/);
    await expect(follow).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(follow).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
    const confirmation = page.getByRole("button", { name: "Confirm run saved plan" });
    await expect(confirmation).toHaveClass(/vq-btn-ghost/);
    await expect(confirmation.locator("..")).toHaveCSS("justify-content", /^(flex-end|flow-end)$/);
    await follow.click();
    const tasks = page.getByRole("region", { name: "Background tasks", exact: true });
    const openTasks = async () => {
        await page.getByRole("button", { name: "More conversation actions", exact: true }).click();
        await page.getByRole("menuitem", { name: "Background tasks", exact: true }).click();
    };
    await expect(tasks).toHaveCount(0);
    expect(taskPages).toEqual([]);
    await openTasks();
    await expect(tasks).toContainText("Following run");
    await expect(tasks.getByRole("button", { name: "Load less", exact: true })).toHaveCount(0);
    expect(taskPages).not.toContain(2);
    const search = tasks.getByRole("combobox", { name: "Search background tasks" });
    await tasks.getByRole("button", { name: "Load more", exact: true }).press("Enter");
    await expect(tasks).toContainText("loaded-extra-run");
    await expect(search).toBeFocused();
    await tasks.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(tasks).not.toContainText("loaded-extra-run");
    await expect(tasks.getByRole("button", { name: "Load less", exact: true })).toHaveCount(0);
    await expect(search).toBeFocused();
    failNextTaskPage = true;
    await tasks.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(tasks.getByRole("alert")).toBeVisible();
    await tasks.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(tasks).toContainText("loaded-extra-run");
    await expect(search).toBeFocused();
    await search.pressSequentially("sam", { delay: 35 });
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("sam");
    await expect.poll(() => queries.includes("sam")).toBe(true);
    await expect(tasks).not.toContainText("Following run");
    await expect(tasks.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
    await expect(report.getByRole("button", { name: "Follow in background" })).toHaveCount(0);
    await search.fill("");
    const mode = page.getByRole("combobox", { name: "Run follow-up" });
    await expect(mode).toHaveAttribute("aria-description", "Auto follow-up");
    await mode.click();
    await page.getByRole("option", { name: "Delegate follow-up", exact: true }).click();
    await expect(mode).toHaveAttribute("aria-description", "Delegate follow-up");
    await page.getByRole("textbox", { name: "Message" }).fill("Describe this run");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Received", { exact: true })).toBeVisible();
    expect(submissions[0]?.delegationMode).toEqual("SUBAGENT");
    await expect(mode).toHaveAttribute("aria-description", "Auto follow-up");
    await mode.click();
    await page.getByRole("option", { name: "Main conversation only", exact: true }).click();
    await expect(mode).toHaveAttribute("aria-description", "Main conversation only");
    await page.getByRole("textbox", { name: "Message" }).fill("confirm action");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Plan confirmed.", { exact: true })).toBeVisible();
    expect(submissions[1]).toEqual({
        text: "confirm action",
        requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
        expectedProposalId: turn.id,
    });
    await choose(second.title);
    await expect(tasks).toHaveCount(0);
    await page.reload();
    await choose(first.title);
    await openTasks();
    await tasks.getByRole("button", { name: "Stop following" }).press("Enter");
    await expect(tasks).toContainText("Stopped following");
    await expect(search).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(tasks).toHaveCount(0);
    await expect(page.getByRole("button", { name: "More conversation actions", exact: true })).toBeFocused();
    await expect(report).toContainText("RUNNING");
    expect(requests).toEqual([thread + "/tasks", thread + "/turns/stream", `${thread}/tasks/${taskId}/stop`]);
    finished = true;
    const refresh = runActions.getByRole("button", { name: "Refresh run status" });
    await expect(refresh).toHaveClass(/vq-btn-ghost/);
    await refresh.click();
    await expect(report).toContainText("FINISHED");
    const analyze = runActions.getByRole("button", { name: "Analyze in background" });
    await expect(analyze).toHaveClass(/vq-btn-ghost/);
    await analyze.click();
    await openTasks();
    await expect(tasks).toContainText("Analyzing run");
    await expect(tasks.getByRole("button", { name: "Stop following" })).toBeEnabled();
    analysis = { basis: "The readiness check timed out.", suggestions: ["Review the startup log."] };
    await expect(tasks).toContainText(analysis.basis);
    await expect(tasks.getByText(analysis.suggestions[0], { exact: true })).toBeVisible();
    revoked = true;
    await expect(page.getByRole("alert").filter({ hasText: "AGENT_SESSION_NOT_FOUND" })).toBeVisible({
        timeout: 15_000,
    });
    await expect(tasks).toHaveCount(0);
    await expect(report).toHaveCount(0);
});

/**
 * * Open the members page as an ordinary workspace administrator; only operable members within this space
 * * can be managed, and changes and removals are initiated through actual forms.
 */
test("workspace administrators edit roles and membership status and confirm removal without system access", async ({
    page,
}) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const ws = "00000000-0000-4000-8000-000000000101";
    const base = `/api/v1/workspaces/${ws}`;
    const createdAt = "2026-01-01T00:00:00Z";
    const user = {
        id: "00000000-0000-4000-8000-000000000102",
        email: "admin@example.test",
        displayName: "Manager",
        systemAdmin: false,
        disabled: false,
        createdAt,
    };
    const owner = {
        userId: "00000000-0000-4000-8000-000000000103",
        email: "owner@example.test",
        displayName: "Owner",
        role: "OWNER",
        status: "ACTIVE",
        userDisabled: false,
    };
    const member = {
        ...owner,
        userId: "00000000-0000-4000-8000-000000000104",
        email: "worker@example.test",
        role: "EDITOR",
        displayName: "Worker",
        revision: 3,
    };
    const workspace = { id: ws, name: "Membership", key: "membership", role: "ADMIN", archived: false, createdAt };
    const requests: string[] = [];
    let rejectUpdate!: () => void;
    const pending = new Promise<void>((resolve) => {
        rejectUpdate = resolve;
    });
    let removed = false;
    const responses: Record<string, unknown> = {
        "/api/v1/setup": { initialized: true },
        "/api/v1/me": identityFixture(user),
        "/api/v1/workspaces": {
            items: [{ ...workspace, workspaceId: workspace.id }],
            page: 1,
            size: 25,
            total: 1,
            totalPages: 1,
        },
        [base]: { ...workspace, workspaceId: workspace.id },
        [base + "/invitations"]: { items: [], page: 1, size: 25, total: 0, totalPages: 0 },
        "/api/v1/notifications": { items: [], unreadCount: 0 },
    };
    await page.route("**/api/v1/**", async (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        const reply = (data: unknown) => route.fulfill({ json: data });
        if (path === "/api/v1/admin/users") requests.push("system directory");
        if (path === base + "/members")
            return reply({
                items: removed ? [owner] : [owner, member],
                page: 1,
                size: 25,
                total: removed ? 1 : 2,
                totalPages: 1,
            });
        if (path === base + "/members/" + member.userId) {
            requests.push(req.method());
            if (req.method() === "PUT") {
                expect(req.postDataJSON()).toEqual({ role: "EXECUTOR", status: "DISABLED", expectedRevision: 3 });
                if (requests.length === 1) {
                    await pending;
                    return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Try again" } });
                }
                Object.assign(member, req.postDataJSON());
                return reply(member);
            }
            if (req.method() === "DELETE") {
                removed = true;
                return reply({});
            }
        }
        return path in responses ? reply(responses[path]) : route.abort();
    });
    await page.goto("/workspaces?tab=members");
    const table = page.getByRole("table", { name: "Members" });
    const row = table.getByRole("row").filter({ hasText: member.email });
    await expect(table.getByRole("row").filter({ hasText: owner.email }).getByRole("button")).toHaveCount(0);
    await row.getByRole("button", { name: "Edit membership" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit membership" });
    const roleHint = "Choose a role to set what the member can do in this workspace.";
    const statusHint = "Select Disabled to revoke the member’s access to this workspace.";
    await expect(dialog.getByRole("combobox", { name: "Role", exact: true })).toHaveAccessibleDescription(roleHint);
    await expect(dialog.getByRole("combobox", { name: "Membership status", exact: true })).toHaveAccessibleDescription(
        statusHint,
    );
    for (const hint of [roleHint, statusHint]) {
        await expect(dialog.getByText(hint, { exact: true })).toHaveCSS("font-size", "12px");
    }
    const setLanguage = (language: "en" | "zh") =>
        page.evaluate((newValue) => {
            window.dispatchEvent(new StorageEvent("storage", { key: "veriq.language", newValue }));
        }, language);
    await setLanguage("zh");
    const localized = page.getByRole("dialog", { name: "编辑成员关系" });
    await expect(localized.getByRole("combobox", { name: "角色", exact: true })).toHaveAccessibleDescription(
        "选择成员在此工作区的角色，以调整其操作权限。",
    );
    await expect(localized.getByRole("combobox", { name: "成员状态", exact: true })).toHaveAccessibleDescription(
        "设为「禁用」后，成员将无法访问此工作区。",
    );
    await setLanguage("en");
    await dialog.getByRole("combobox", { name: "Role", exact: true }).click();
    await expect(page.getByRole("option", { name: "Owner", exact: true })).toHaveCount(0);
    await page.getByRole("option", { name: "Executor", exact: true }).click();
    await dialog.getByRole("combobox", { name: "Membership status" }).click();
    await page.getByRole("option", { name: "Disabled", exact: true }).click();
    const save = dialog.getByRole("button", { name: "Save member" });
    const membershipForm = page.locator('[data-vq-dialog="center"] form');
    await save.click();
    const feedback = page.locator(".vq-operation-result");
    try {
        await expect(feedback).toHaveAttribute("data-result", "pending");
        await page.keyboard.press("Escape");
        await expect(feedback).toBeVisible();
        // The feedback temporarily hides the parent from the accessibility tree.
        await expect(membershipForm).toBeAttached();
        await page.keyboard.press("Escape");
        await expect(feedback).toHaveAttribute("data-result", "pending");
    } finally {
        rejectUpdate();
    }
    await expect(feedback).toHaveAttribute("data-result", "failure");
    await expect(membershipForm).toBeAttached();
    expect(requests).toEqual(["PUT"]);
    await feedback.getByRole("button", { name: "OK" }).click();
    await expect(save).toBeFocused();
    await expect(dialog.getByRole("combobox", { name: "Role", exact: true })).toContainText("Executor");
    await expect(dialog.getByRole("combobox", { name: "Membership status" })).toContainText("Disabled");
    await save.press("Enter");
    await expect(page.getByText("Membership updated", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(row.getByRole("button", { name: "Edit membership" })).toBeFocused();
    await expect(row).toContainText("Executor");
    await expect(row).toContainText("Disabled");
    await row.getByRole("button", { name: "Remove member" }).click();
    const removal = page.getByRole("dialog", { name: "Remove member" });
    await expect(removal).toContainText(member.email);
    expect(requests).toEqual(["PUT", "PUT"]);
    await removal.getByRole("button", { name: "Remove member" }).click();
    await expect(page.getByText("Member removed", { exact: true })).toBeVisible();
    expect(requests).toEqual(["PUT", "PUT", "DELETE"]);
    await expect(row).toHaveCount(0);
});

test("dataset version choices ignore an earlier response after reselection or removal", async ({ page }) => {
    const failedResponses: string[] = [];
    page.on("response", (response) => {
        if (response.status() >= 500) failedResponses.push(new URL(response.url()).pathname);
    });
    const root = "**/api/v1/workspaces/bindings/resource-version-options";
    const versions = ["original", "slow", "fast"].map((id) => ({
        id,
        kind: "DATASET",
        resourceId: id,
        resourceName: id,
        resourceKey: id,
        versionNo: 1,
    }));
    await page.route(root + "?*", (route) =>
        route.fulfill({ json: { items: versions, page: 1, size: 25, total: 3, totalPages: 1 } }),
    );
    const pause = () => Promise.withResolvers<void>();
    let delayed = pause();
    let delivered = pause();
    await page.route(root + "/*", async (route) => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1);
        if (id === "slow") await delayed.promise;
        await route
            .fulfill({
                json: {
                    ...versions.find((row) => row.id === id),
                    content: {
                        kind: "DATASET",
                        document: { schemaVersion: "1.0", columns: {} },
                    },
                },
            })
            .catch(() => {});
        if (id === "slow") delivered.resolve();
    });
    const editors = new Map<string, number>();
    await page.route("**/api/v1/workspaces/bindings/table-queries**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const id = url.pathname.split("/").at(-1) ?? "";
        if (request.method() === "POST") {
            const body = request.postDataJSON();
            if (body.kind !== "EDITOR_CHOICES") return route.fallback();
            expect(body.rows).toEqual([{ id: "editor", value: { fields: {}, variables: {}, steps: [] } }]);
            const id = randomUUID();
            editors.set(id, 1);
            return route.fulfill({ json: { id, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } });
        }
        const revision = editors.get(id);
        if (!revision) return route.fallback();
        if (request.method() === "DELETE") {
            editors.delete(id);
            return route.fulfill({ status: 204 });
        }
        if (request.method() === "PUT") {
            const body = request.postDataJSON();
            expect(body.revision).toBe(revision);
            expect(body.rows).toEqual([{ id: "editor", value: { fields: {}, variables: {}, steps: [] } }]);
            editors.set(id, revision + 1);
            return route.fulfill({
                json: { id, revision: revision + 1, expiresAt: "2099-01-01T00:00:00Z" },
            });
        }
        return route.fulfill({
            json: { items: [], page: 1, size: 25, total: 0, totalPages: 0, revision },
        });
    });
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?binding-race");
    const output = page.getByLabel("Bound version");
    const select = async (id: string) => {
        await page.getByRole("combobox", { name: "Named dataset version · sample", exact: true }).click();
        const requested = page.waitForRequest((req) =>
            new URL(req.url()).pathname.endsWith("/resource-version-options/" + id),
        );
        await page.getByRole("option", { name: new RegExp("^" + id + " ·") }).click();
        await requested;
    };
    await select("slow");
    await select("fast");
    await expect(output).toContainText("fast");
    const finishDelayed = async () => {
        delayed.resolve();
        await delivered.promise;
        await page.evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
        );
    };
    await finishDelayed();
    await expect(output).toContainText("fast");
    delayed = pause();
    delivered = pause();
    await select("slow");
    await page.getByRole("button", { name: /Remove alias|删除别名/ }).click();
    await finishDelayed();
    await expect(output).toHaveText("{}");
    await expect(page.getByRole("combobox", { name: "Named dataset version · sample", exact: true })).toHaveCount(0);
    expect(failedResponses).toEqual([]);
});

test("a new streamed turn jumps directly to the final page of a long conversation", async ({ page }) => {
    const session = { id: "00000000-0000-4000-8000-000000000003", title: "Long conversation", archived: false };
    const history = Array.from({ length: 51 }, (_, i) => ({
        id: "old-" + i,
        createdAt: new Date(i * 1000).toISOString(),
        text: "Prior saved " + i,
        reply: "Saved reply " + i,
        status: "COMPLETED",
    }));
    const requested: number[] = [];
    const submissions: { text: string; requestId: string }[] = [];
    const envelope = (items: unknown[], page = 1, total = items.length) => ({
        items,
        page,
        size: 25,
        total,
        totalPages: Math.ceil(total / 25),
    });
    await page.route("**/api/v1/**", async (route) => {
        const { pathname, searchParams } = new URL(route.request().url());
        const response = (data: unknown) => route.fulfill({ json: data });
        if (pathname.endsWith("/settings")) return response({ providerStatus: "READY" });
        if (pathname.endsWith("/sessions"))
            return response(envelope(searchParams.get("archived") === "false" ? [session] : []));
        if (pathname.endsWith("/" + session.id)) return response(session);
        if (pathname.endsWith("/tasks")) return response(envelope([]));
        if (pathname.endsWith("/turns")) {
            const n = Number(searchParams.get("page"));
            requested.push(n);
            return response(envelope(history.slice((n - 1) * 25, n * 25), n, history.length));
        }
        if (pathname.endsWith("/turns/stream")) {
            submissions.push(route.request().postDataJSON());
            if (submissions.length === 1)
                return route.fulfill({ status: 503, json: { code: "AGENT_STREAM_INTERRUPTED" } });
            const turn = {
                id: "live",
                createdAt: new Date().toISOString(),
                text: "New message",
                reply: "",
                status: "RUNNING",
            };
            history.push(turn);
            return route.fulfill({
                contentType: "text/event-stream",
                body:
                    "event: start\ndata: " +
                    JSON.stringify(turn) +
                    '\n\nevent: delta\ndata: {"text":"Live response"}\n\n',
            });
        }
        return route.abort();
    });
    await page.goto("/tests/interaction-fixture.html?agent-appearance=page");
    await page.getByRole("button", { name: "Session history", exact: true }).click();
    await page.getByRole("button", { name: "Long conversation", exact: true }).click();
    // The conversation locates the last page from the paging receipt and waits for the saved message in the
    // last page to appear before sending, avoiding treating the initial load's intermediate state as a jump result.
    await expect(page.getByText("Prior saved 50", { exact: true })).toBeVisible();
    const input = page.getByRole("textbox", { name: "Message", exact: true });
    await input.fill("New message");
    await input.dispatchEvent("keydown", { key: "Enter", keyCode: 229, isComposing: true, bubbles: true });
    expect(submissions).toHaveLength(0);
    const initialHeight = requirePresent(await input.boundingBox()).height;
    await input.press("Shift+Enter");
    await expect(input).toHaveValue("New message\n");
    await input.fill(Array(7).fill("Draft line").join("\n"));
    await expect.poll(async () => (await input.boundingBox())?.height ?? 0).toBeGreaterThan(initialHeight);
    await input.fill("New message");
    await input.press("Enter");
    const failure = page.getByRole("dialog", { name: "Operation failed", exact: true });
    await expect(failure).toBeVisible();
    await failure.getByRole("button", { name: "OK", exact: true }).click();
    await expect(input).toHaveValue("New message");
    await input.press("Enter");
    await expect(page.getByText("Live response", { exact: true })).toBeVisible();
    await expect(input).toHaveValue("");
    expect(submissions.map(({ text }) => text)).toEqual(["New message", "New message"]);
    expect(submissions[0].requestId).toBe(submissions[1].requestId);
    await expect(page.getByText("Prior saved 0", { exact: true })).toHaveCount(0);
    expect(new Set(requested)).toEqual(new Set([1, 3]));
});

test("case binding choices use one raw editor source and load more and recover an expired editor source", async ({
    page,
}) => {
    const base = "/api/v1/workspaces/bindings/table-queries";
    const calls: number[] = [];
    const owners = new Set<string>();
    const bindingSearches: (string | null)[] = [];
    let declarations: string[] = [];
    let revision = 0;
    let expired = false;
    await page.route("**" + base + "**", async (route) => {
        const req = route.request(),
            url = new URL(req.url());
        if (req.method() === "DELETE") return route.fulfill({ status: 204 });
        if (req.method() === "POST" || req.method() === "PUT") {
            const body = req.postDataJSON();
            if (req.method() === "POST") expect(body.kind).toBe("EDITOR_CHOICES");
            expect(body.rows).toHaveLength(1);
            declarations = Object.keys(body.rows[0].value.variables);
            expect(declarations).toHaveLength(201);
            revision++;
            return route.fulfill({
                json: { id: "source-" + revision, revision, expiresAt: "2099-01-01T00:00:00Z" },
            });
        }
        const field = url.searchParams.get("choiceField"),
            n = Number(url.searchParams.get("page"));
        const q = url.searchParams.get("q");
        if (field === "bindings") {
            owners.add(url.pathname);
            calls.push(n);
            bindingSearches.push(q);
            if (n === 2 && !expired) {
                expired = true;
                return route.fulfill({ status: 410, json: { code: "TABLE_QUERY_EXPIRED", message: "expired" } });
            }
        }
        const size = Number(url.searchParams.get("size"));
        const items = field === "bindings" ? declarations.filter((k) => !q || k.includes(q)) : [];
        return route.fulfill({
            json: {
                items: items.slice((n - 1) * size, n * size).map((k) => ({ id: k, value: "{{vars." + k + "}}" })),
                total: items.length,
                totalPages: Math.ceil(items.length / size),
                page: n,
                size,
                revision,
            },
        });
    });
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?binding-race&editor-choices");
    const bindings = page.getByRole("table", { name: "Fixture input bindings", exact: true });
    const binding = bindings.getByText("destination", { exact: true });
    await expect(binding).toBeVisible({ timeout: 30000 });
    await binding.focus();
    await expect(binding).toBeFocused();
    await expect(binding).toBeInViewport();
    await expect(page.getByRole("tooltip")).toHaveText("destination");
    const select = bindings.getByRole("combobox", { name: "Fixture input bindings.destination", exact: true });
    await expect(select).toBeEditable();
    await select.click();
    await expect(page.getByRole("option", { name: "{{vars.key0}}", exact: true })).toBeVisible();
    expect(owners.size).toBe(1);
    const more = page.getByRole("button", { name: "Load more", exact: true });
    await more.click();
    await expect.poll(() => owners.size).toBe(2);
    await expect(page.getByRole("option", { name: "{{vars.key100}}", exact: true })).toBeVisible();
    await more.click();
    await page.getByRole("option", { name: "{{vars.key200}}", exact: true }).click();
    await expect(select).toHaveValue("{{vars.key200}}");
    const literalId = "12222222-2222-4222-8222-222222222222";
    await select.fill(literalId);
    await expect(select).toBeFocused();
    await expect(select).toHaveValue(literalId);
    await select.fill("literal draft value");
    await expect(select).toBeFocused();
    await expect(page.getByRole("option", { name: "{{vars.key0}}", exact: true })).toBeVisible();
    await more.click();
    await expect(page.getByRole("option", { name: "{{vars.key100}}", exact: true })).toBeVisible();
    await select.press("Escape");
    await expect(select).toHaveValue("literal draft value");
    expect(bindingSearches.every((query) => !query)).toBe(true);
    expect(new Set(calls)).toEqual(new Set([1, 2, 3]));
});

test("step selectors retain an off-page value and scope late edits to the latest revision", async ({ page }) => {
    const base = "/api/v1/workspaces/bindings/table-queries";
    const calls: URL[] = [];
    const edits: string[] = [];
    const release = Promise.withResolvers<void>();
    let revision = 1;
    await page.route("**" + base + "**", async (route) => {
        const req = route.request(),
            url = new URL(req.url());
        if (req.method() === "DELETE") return route.fulfill({ status: 204 });
        if (req.method() === "POST" || req.method() === "PUT") {
            if (req.method() === "PUT") {
                edits.push(req.postDataJSON().rows[0].value.steps[1].id);
                if (edits.length === 1) await release.promise;
                revision++;
            }
            return route.fulfill({
                json: { id: "step-editor", revision, expiresAt: "2099-01-01T00:00:00Z" },
            });
        }
        calls.push(url);
        const field = url.searchParams.get("choiceField");
        const index = url.searchParams.get("stepIndex");
        let choices =
            field === "pages" && index === "1"
                ? Array.from({ length: 27 }, (_, i) => "tab" + i)
                : field === "requests"
                  ? ["request:api"]
                  : field === "responses"
                    ? ["response:api"]
                    : field === "sources"
                      ? ["request:api", "response:api"]
                      : [];
        const exact = url.searchParams.get("exactChoice");
        if (exact) choices = choices.filter((v) => v === exact);
        const size = Number(url.searchParams.get("size"));
        const number = Number(url.searchParams.get("page"));
        const term = url.searchParams.get("q");
        if (term) choices = choices.filter((v) => v.includes(term));
        return route.fulfill({
            json: {
                items: choices.slice((number - 1) * size, number * size).map((v) => ({ id: v, value: v })),
                total: choices.length,
                totalPages: Math.ceil(choices.length / size),
                page: number,
                size,
                revision,
            },
        });
    });
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?binding-race&scope");
    // After searching only the current editing step renders, but tab26 produced by the previous step and not
    // on the option's first page must still be found by exact value, retaining its current binding.
    await page.getByRole("searchbox", { name: "Steps", exact: true }).fill("2");
    await expect(page.getByRole("textbox", { name: "Step ID", exact: true })).toHaveCount(1);
    const active = page.getByRole("combobox", { name: /Action page/ }).last();
    await expect(active).toHaveText(/tab26/, { timeout: 30000 });
    await active.click();
    await expect
        .poll(() =>
            calls.some(
                (u) =>
                    u.searchParams.get("exactChoice") === "tab26" &&
                    u.searchParams.get("choiceField") === "pages" &&
                    u.searchParams.get("stepIndex") === "1",
            ),
        )
        .toBe(true);
    await expect(page.getByRole("option", { name: "tab26", exact: true })).toBeEnabled();
    await page.keyboard.press("Escape");
    for (const select of await page.getByRole("combobox", { name: /Network source/ }).all()) {
        await select.click();
        await expect(page.getByRole("option").first()).toBeEnabled();
        await page.keyboard.press("Escape");
    }
    expect(
        calls.some((u) => u.searchParams.get("choiceField") === "responses" && u.searchParams.get("stepIndex") === "1"),
    ).toBe(true);
    expect(
        calls.some((u) => u.searchParams.get("choiceField") === "sources" && u.searchParams.get("stepIndex") === "1"),
    ).toBe(true);
    const id = page.getByRole("textbox", { name: "Step ID", exact: true });
    const prefix = "abcdefghijkl";
    const suffix = "mnopqrstuvwx";
    const finalEdit = prefix + suffix;
    try {
        await id.fill("first-change");
        await expect.poll(() => edits.length).toBe(1);
        await id.press("ControlOrMeta+A");
        await id.pressSequentially(prefix);
        await expect(id).toHaveValue(prefix);
        await expect(id).toBeFocused();
        expect(edits).toEqual(["first-change"]);
        await id.pressSequentially(suffix);
        await expect(id).toHaveValue(finalEdit);
        expect(edits).toEqual(["first-change"]);
    } finally {
        release.resolve();
    }
    await expect.poll(() => edits).toEqual(["first-change", finalEdit]);
    await active.click();
    await expect.poll(() => calls.some((u) => u.searchParams.get("revision") === "3")).toBe(true);
    expect(calls.some((u) => u.searchParams.get("revision") === "2")).toBe(false);
});

test("committed creates are closed after StrictMode, workspace A to B to A, and unmount", async ({ page }) => {
    const release = Promise.withResolvers<void>();
    let inFlight = 0,
        peak = 0;
    const pending: string[] = [],
        closed: string[] = [],
        queries: string[] = [],
        warnings: string[] = [];
    page.on("console", (message) => {
        if (message.text().includes("cleanup failed")) warnings.push(message.text());
    });
    await page.route("**/api/v1/workspaces/*/table-queries**", async (route) => {
        const req = route.request(),
            path = new URL(req.url()).pathname;
        if (req.method() === "POST") {
            const id = req.postDataJSON().kind + "-" + pending.length;
            const owner = path + "/" + id;
            pending.push(owner);
            peak = Math.max(peak, ++inFlight);
            await release.promise;
            inFlight--;
            return route.fulfill({ json: { id, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } });
        }
        if (req.method() === "DELETE") {
            closed.push(path);
            return route.fulfill({ status: 204 });
        }
        queries.push(path);
        return route.fulfill({
            json: { items: [], page: 1, size: 25, total: 0, totalPages: 0, revision: 1 },
        });
    });
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?binding-race&receipt");
    // StrictMode's first mount cancels before authorization resolves. Only the two editor requests still
    // alive will actually commit.
    await expect.poll(() => pending.length).toBe(2);
    await page.getByRole("button", { name: "Workspace B" }).click();
    await expect.poll(() => pending.length).toBe(4);
    await page.getByRole("button", { name: "Workspace A" }).click();
    // The previous mounts own all four write slots until their receipts arrive.
    // A second pair for A must drain from the queue once those slots are released.
    const obsolete = pending.slice(0, 4);
    release.resolve();
    await expect.poll(() => pending.length).toBe(6);
    expect(peak).toBe(4);
    expect(pending.map((path) => path.split("/")[4])).toEqual([
        "bindings",
        "bindings",
        "alternate",
        "alternate",
        "bindings",
        "bindings",
    ]);
    await expect.poll(() => [...closed].sort()).toEqual([...obsolete].sort());
    await expect.poll(() => queries.length).toBeGreaterThan(0);
    expect(queries.every((path) => !obsolete.includes(path))).toBe(true);
    await page.getByRole("button", { name: "Unmount editors" }).click();
    await expect.poll(() => [...closed].sort()).toEqual([...pending].sort());
    expect(warnings).toEqual([]);
});

test("sixty untouched steps issue no choice reads and a slow network default leaves URL editable", async ({ page }) => {
    test.setTimeout(90_000);
    page.setDefaultTimeout(20_000);
    const reads: URL[] = [];
    const network = Promise.withResolvers<void>();
    let tabs: string[] = [];
    let revision = 0,
        calls = 0;
    await page.route("**/api/v1/workspaces/bindings/table-queries**", async (route) => {
        const req = route.request(),
            url = new URL(req.url());
        if (req.method() === "DELETE") return route.fulfill({ status: 204 });
        if (req.method() !== "GET") {
            const steps = req.postDataJSON().rows[0].value.steps;
            expect(steps).toHaveLength(60);
            tabs = steps[0].observers.map((o: { pageKey: string }) => o.pageKey);
            return route.fulfill({
                json: { id: "choice", revision: ++revision, expiresAt: "2099-01-01T00:00:00Z" },
            });
        }
        reads.push(url);
        if (url.searchParams.get("choiceField") === "network") {
            calls++;
            expect(url.searchParams.get("size")).toBe("1");
            if (calls === 1) await network.promise;
            if (calls <= 2)
                return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "network unavailable" } });
            return route.fulfill({
                json: {
                    items: [{ id: "first", value: "from-backend" }],
                    page: 1,
                    size: 1,
                    total: 1,
                    totalPages: 1,
                    revision,
                },
            });
        }
        if (url.searchParams.get("choiceField") === "pages" && url.searchParams.get("stepIndex") === "1") {
            const n = Number(url.searchParams.get("page")),
                size = Number(url.searchParams.get("size"));
            const exact = url.searchParams.get("exactChoice");
            const available = exact ? tabs.filter((k) => k === exact) : tabs;
            return route.fulfill({
                json: {
                    items: available.slice((n - 1) * size, n * size).map((k) => ({ id: k, value: k })),
                    page: n,
                    size,
                    total: available.length,
                    totalPages: Math.ceil(available.length / size),
                    revision,
                },
            });
        }
        return route.fulfill({ json: { items: [], page: 1, size: 25, total: 0, totalPages: 0, revision } });
    });
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?binding-race&scope&large");
    const steps = page.getByRole("region", { name: "Steps", exact: true });
    const stepIds = steps.getByRole("textbox", { name: "Step ID", exact: true });
    await expect(stepIds).toHaveCount(10, { timeout: 20_000 });
    await expect.poll(() => revision).toBeGreaterThan(0);
    expect(reads).toEqual([]);
    await steps.getByRole("searchbox", { name: "Steps", exact: true }).fill("scoped-");
    await expect(stepIds).toHaveCount(2);
    const path = page.locator('input[name="content.document.steps.0.path"]');
    const first = revision;
    await path.fill("/only-related-to-action");
    await expect.poll(() => revision).toBeGreaterThan(first);
    const type = page.getByRole("combobox", { name: /Assertion type/ }).first();
    expect(reads.map((u) => u.searchParams.get("choiceField"))).toEqual([]);
    await type.click();
    await page.getByRole("option", { name: "httpStatus", exact: true }).click();
    await expect.poll(() => reads.filter((u) => u.searchParams.get("choiceField") === "network").length).toBe(1);
    await type.click();
    await page.getByRole("option", { name: "url", exact: true }).click();
    await expect(type).toHaveText(/url/);
    network.resolve();
    await type.click();
    await page.getByRole("option", { name: "httpStatus", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "network unavailable" })).toBeVisible();
    await type.click();
    await page.getByRole("option", { name: "ui", exact: true }).click();
    await expect(type).toHaveText(/ui/);
    await page
        .getByRole("button", { name: /Add .*Extractions/ })
        .nth(1)
        .click();
    await expect(
        page.getByRole("combobox", { name: /Network source/ }).filter({ hasText: "response:from-backend" }),
    ).toBeVisible();
    expect(calls).toBe(3);
    const pages = page.getByRole("combobox", { name: /Action page/ }).nth(1);
    await pages.click();
    await expect(page.getByRole("option", { name: "tab26", exact: true })).toBeEnabled();
    await page.keyboard.press("Escape");
    await page
        .getByRole("navigation", { name: /Action page/ })
        .getByRole("button", { name: "Last page", exact: true })
        .click();
    await pages.click();
    await expect(page.getByRole("option", { name: "tab59", exact: true })).toBeVisible();
    const pagesRead = reads.filter((u) => u.searchParams.get("choiceField") === "pages");
    expect(pagesRead.some((u) => u.searchParams.get("exactChoice") === "tab26")).toBe(true);
    expect(new Set(pagesRead.map((u) => u.searchParams.get("page")))).toEqual(new Set(["1", "6"]));
    await page.keyboard.press("Escape");
    await steps.getByRole("searchbox", { name: "Steps", exact: true }).fill("extra56");
    await expect(steps.locator('input[name="content.document.steps.58.id"]')).toHaveValue("extra56");
    await expect(steps.locator('input[name="content.document.steps.0.id"]')).toHaveCount(0);
});

// The element directory's list/edit drawer is covered by the catalog element table case; inline input
// identity applies only to legacy data rows.
test("paged form keeps input identity and existing row order for legacy", async ({ page }) => {
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?review-form=legacy");
    const section = page
        .locator("section")
        .filter({
            has: page.getByRole("heading", {
                name: /Dataset rows|数据行/,
            }),
        })
        .last();
    const keys = section.locator('input[name$=".key"]');
    await expect(keys).toHaveCount(10);
    const secondPage = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return (
            request.method() === "GET" &&
            url.pathname.includes("/table-queries/") &&
            url.searchParams.get("page") === "2"
        );
    });
    await section.getByRole("button", { name: /Move row 10 down|第 10 行下移/ }).click();
    await secondPage;
    const firstKey = "row_9";
    await expect(keys).toHaveCount(10);
    await expect(keys.first()).toHaveValue(firstKey);
    await keys.first().press("Home");
    await keys.first().pressSequentially("_xyz");
    await expect(keys.first()).toHaveValue("_xyz" + firstKey);
    await expect(keys.first()).toBeFocused();
    const search = section.getByRole("searchbox").first();
    await search.fill("row_29");
    await expect(keys).toHaveCount(1);
    await expect(keys.first()).toHaveValue("row_29");
    await section
        .getByRole("button", { name: /Remove|删除/ })
        .first()
        .click();
    await expect(keys).toHaveCount(0);
    await search.fill("");
    await expect(keys.first()).toHaveValue("row_0");
    await section
        .getByRole("button", { name: /Add |添加/ })
        .last()
        .click();
    await expect(keys).toHaveCount(10);
    await expect(keys.first()).toHaveValue("row_20");
    await expect(keys.last()).toHaveValue(/^row_[0-9a-f]{8}$/);
    await expect(keys.last()).toBeEnabled();
    await search.fill("_xyz" + firstKey);
    await expect(keys).toHaveCount(1);
    await expect(keys.first()).toHaveValue("_xyz" + firstKey);
});
test("audit retains focus and report refresh loads only the selected case page", async ({ page }) => {
    const queries: string[] = [],
        pages: number[] = [];
    const periods: string[] = [];
    let full = 0;
    const report = {
        run: { id: "sample", workspaceId: "bindings", state: "RUNNING", source: "MANUAL", createdAt: "2026" },
        finishedCaseCount: 0,
        statistics: { caseCount: 61, firstPassCount: 0, retryPassCount: 0, infrastructureErrorCount: 0 },
        gateNow: { passed: false, reasons: [] },
        gateAtExecution: { passed: false, reasons: [] },
    };
    await page.route("**/api/v1/workspaces/bindings/**", async (route) => {
        const req = route.request(),
            u = new URL(req.url());
        if (u.pathname.endsWith("/report")) {
            full++;
            return route.abort();
        }
        if (u.pathname.endsWith("/report/header")) return route.fulfill({ json: report });
        if (u.pathname.endsWith("/events/stream")) {
            expect(req.postDataJSON()).toEqual({ projection: "header" });
            return route.fulfill({
                contentType: "text/event-stream",
                body: "event: header\ndata: " + JSON.stringify(report) + "\n\n",
            });
        }
        const n = Number(u.searchParams.get("page") ?? 1),
            size = Number(u.searchParams.get("size") ?? 25);
        if (u.pathname.endsWith("/audit")) {
            const period = u.searchParams.get("period");
            if (period) periods.push(period);
            queries.push(u.searchParams.get("q") ?? "");
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        if (u.pathname.endsWith("/report/cases")) pages.push(n);
        return route.fulfill({ json: { items: [], page: n, size, total: 61, totalPages: 3 } });
    });
    await page.goto("/tests/interaction-fixture.html?review-report&audit");
    const search = page.locator("details input[type=search]");
    await search.pressSequentially("sam", { delay: 40 });
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("sam");
    await expect.poll(() => queries.includes("sam")).toBe(true);
    const nav = page
        .getByRole("navigation")
        .filter({ has: page.getByRole("button", { name: "3", exact: true }) })
        .last();
    await nav.getByRole("button", { name: "3", exact: true }).click();
    await expect.poll(() => pages.filter((n) => n === 3).length).toBeGreaterThan(1);
    const nested = page.locator("details > details");
    const summary = nested.locator("summary");
    await expect(summary).toHaveText("Open operation audit");
    expect(periods).toEqual([]);
    await summary.press("Enter");
    await expect(nested.getByRole("columnheader")).toHaveCount(8);
    await expect.poll(() => periods).toContain("ALL");
    await summary.press("Space");
    await expect(nested.getByRole("table")).toHaveCount(0);
    await expect(summary).toBeFocused();
    await expect(search).toHaveValue("sam");
    expect(full).toBe(0);
});

test("choice blur aborts its outstanding GET after the last shared observer leaves", async ({ page }) => {
    const pending = Promise.withResolvers<void>();
    let creates = 0;
    await page.route("**/api/v1/workspaces/bindings/table-queries**", async (route) => {
        if (route.request().method() === "DELETE") return route.fulfill({ status: 204 });
        if (route.request().method() === "POST")
            return route.fulfill({
                json: { id: "choice-" + ++creates, revision: 1, expiresAt: "2099-01-01T00:00:00Z" },
            });
        await pending.promise;
        return route
            .fulfill({ json: { items: [], page: 1, size: 25, total: 0, totalPages: 0, revision: 1 } })
            .catch(() => {});
    });
    await page.addInitScript(() => {
        const reads: AbortSignal[] = [];
        Object.assign(window, { choiceReads: reads });
        const original = window.fetch;
        window.fetch = (input, init) => {
            if (String(input).includes("choiceField=") && init?.signal) reads.push(init.signal);
            return original(input, init);
        };
    });
    await page.goto("/tests/interaction-fixture.html?blur-choice");
    const statuses = () =>
        page.evaluate(() => Reflect.get(window, "choiceReads").map((signal: AbortSignal) => signal.aborted));
    const choice = page.getByRole("combobox", { name: "Parameter" });
    await choice.focus();
    await expect.poll(statuses).toEqual([false]);
    await page.getByRole("button", { name: "Outside" }).focus();
    await expect.poll(statuses).toEqual([true]);
    await choice.focus();
    await expect.poll(statuses).toEqual([true, false]);
    await page.evaluate(() => Reflect.get(window, "choicePeer")(true));
    await page.getByRole("button", { name: "Outside" }).focus();
    await expect(choice).not.toBeFocused();
    expect(await statuses()).toEqual([true, false]);
    await page.evaluate(() => Reflect.get(window, "choicePeer")(false));
    await expect.poll(statuses).toEqual([true, true]);
    pending.resolve();
});

test("Agent Markdown shows sanitized link titles on hover and keyboard focus", async ({ page }) => {
    const requests: string[] = [];
    await page.route(/https:\/\/example\.invalid\/|\/api\/v1\//, (route) => {
        requests.push(route.request().url());
        return route.abort();
    });
    await page.goto("/tests/interaction-fixture.html?markdown-links");
    const message = page.locator(".vq-agent-md");
    const plain = message.getByRole("link", { name: "Plain", exact: true });
    const guide = message.getByRole("link", { name: "Guide", exact: true });
    const tableGuide = message.getByRole("table").getByRole("link", { name: "Table guide" });
    await expect(guide).toHaveAttribute("href", "https://example.invalid/docs");
    await expect(plain).toHaveAttribute("href", "/help");
    await expect(tableGuide).toHaveAttribute("href", "/table");
    await expect(message).toContainText("Unsupported");
    await expect(message.getByRole("link")).toHaveCount(3);
    await expect(message.locator("img")).toHaveCount(0);
    await expect(message.locator("[title]")).toHaveCount(0);
    const tooltip = page.getByRole("tooltip");
    await guide.hover();
    await expect(tooltip).toHaveText("Read <b>carefully</b>");
    await expect(tooltip.locator("b")).toHaveCount(0);
    await page.mouse.move(0, 0);
    await expect(tooltip).toHaveCount(0);
    await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    await plain.focus();
    await expect(tooltip).toHaveCount(0);
    await page.keyboard.press("Tab");
    await expect(guide).toBeFocused();
    await expect(tooltip).toHaveText("Read <b>carefully</b>");
    await expect(guide).toHaveAccessibleDescription("Read <b>carefully</b>");
    await page.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);
    await expect(guide).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(tableGuide).toBeFocused();
    await expect(tooltip).toHaveText("Table details");
    expect(requests).toEqual([]);
});

test("seventeen messages keep all thirty-four tables readable under the shared quota", async ({ page }) => {
    test.setTimeout(60_000);
    const stored = new Map<string, unknown[]>();
    let denied = 0,
        peak = 0,
        issued = 0;
    await page.route("**/workspaces/bindings/table-queries**", async (route) => {
        const req = route.request(),
            url = new URL(req.url()),
            id = requirePresent(url.pathname.split("/").at(-1));
        if (req.method() === "POST") {
            if (stored.size >= 32) {
                denied++;
                return route.fulfill({ status: 429, json: { code: "TABLE_QUERY_LIMIT" } });
            }
            const key = randomUUID();
            stored.set(key, req.postDataJSON().rows);
            issued++;
            peak = Math.max(peak, stored.size);
            return route.fulfill({ json: { id: key, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } });
        }
        if (req.method() === "DELETE") {
            stored.delete(id);
            return route.fulfill({ status: 204 });
        }
        const items = stored.get(id);
        if (!items) return route.fulfill({ status: 404, json: { code: "TABLE_QUERY_NOT_FOUND" } });
        return route.fulfill({ json: { items, page: 1, size: 25, total: 1, totalPages: 1, revision: 1 } });
    });
    await page.goto("/tests/interaction-fixture.html?many-tables");
    await expect(page.getByRole("cell", { name: /^(first|second)-/ })).toHaveCount(34, { timeout: 25_000 });
    // Markdown is a document. Only the temporary data controls consume query leases.
    expect(issued).toBe(0);
    await page.getByRole("button", { name: "Open temporary queries" }).click();
    await expect(page.locator("output").filter({ hasText: /^1$/ })).toHaveCount(34, { timeout: 25_000 });
    await expect(page.getByRole("cell", { name: /^(first|second)-/ })).toHaveCount(34);
    expect(denied).toBe(0);
    expect(peak).toBeLessThanOrEqual(12);
    expect(issued).toBeGreaterThanOrEqual(34);
    await page.getByRole("button", { name: "Close conversation" }).click();
    await expect.poll(() => stored.size).toBe(0);
});

test("table loading messages use the shared centered status style", async ({ page }) => {
    test.setTimeout(120_000);
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    let holdRead = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        expect(request.method()).toBe("GET");
        expect(new URL(request.url()).pathname).toBe(
            "/api/v1/workspaces/00000000-0000-4000-8000-000000000001/resources",
        );
        if (holdRead) await held;
        await route.fulfill({ json: { items: [], page: 1, size: 25, total: 0, totalPages: 0 } });
    });
    const loading = page.locator(".vq-data-table").getByRole("status");
    try {
        await page.goto("/tests/interaction-fixture.html?resource-directory");
        await expect(page.getByText("No data", { exact: true })).toBeVisible({
            timeout: 60_000,
        });
        // Complete dynamic module loading first, then observe the suspended directory request in the new page
        // lifecycle.
        holdRead = true;
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(loading).toBeVisible({ timeout: 30_000 });
        await expect(loading).toHaveCSS("text-align", "center");
    } finally {
        release();
    }
    await expect(loading).toHaveCount(0);
});

test("dataset copy comboboxes query 100 rows and load more or less without pagination", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const workspace = (n: number) => ({
        workspaceId: id(1000 + n),
        revision: 1,
        name: `Source ${n}`,
        key: `source-${n}`,
        role: "OWNER",
        archived: false,
        createdAt: "2026-01-01T00:00:00Z",
    });
    const version = (n: number) => ({
        resourceId: id(3000 + n),
        versionId: id(2000 + n),
        name: `Dataset ${n}`,
        key: `DATASET-${n}`,
        versionNo: n,
    });
    const nextBatch = Promise.withResolvers<void>();
    const spaces = Array.from({ length: 101 }, (_, n) => workspace(n + 1));
    const versions = Array.from({ length: 101 }, (_, n) => version(n + 1));
    const reads: { type: string; page: number; size: number; q: string; source: string | null }[] = [];
    await page.route("**/api/v1/**", async (route) => {
        const u = new URL(route.request().url());
        const send = (data: unknown) => route.fulfill({ json: data });
        const list = <Row extends { name: string }>(rows: Row[], type: string) => {
            const page = Number(u.searchParams.get("page") ?? 1),
                size = Number(u.searchParams.get("size") ?? 25),
                q = u.searchParams.get("q") ?? "";
            reads.push({ type, page, size, q, source: u.searchParams.get("sourceWorkspaceId") });
            const matching = rows.filter((row) => row.name.includes(q));
            return send({
                items: matching.slice((page - 1) * size, page * size),
                page,
                size,
                total: matching.length,
                totalPages: Math.ceil(matching.length / size),
            });
        };
        if (u.pathname === "/api/v1/workspaces") {
            expect(u.searchParams.get("role")).toBe("OWNER,ADMIN,EDITOR,EXECUTOR");
            expect(u.searchParams.get("excludeId")).toBe(id(1));
            if (u.searchParams.get("page") === "2") await nextBatch.promise;
            return list(spaces, "spaces");
        }
        if (u.pathname.endsWith("/resources/dataset-copies")) {
            if (route.request().method() === "POST")
                return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Key in use" } });
            return list(versions, "versions");
        }
        const detail = spaces.find((row) => u.pathname === `/api/v1/workspaces/${row.workspaceId}`);
        if (detail) return send(detail);
        const selected = versions.find((row) => u.pathname.endsWith(`/resource-version-options/${row.versionId}`));
        if (selected)
            return send({
                id: selected.versionId,
                resourceId: selected.resourceId,
                resourceName: selected.name,
                resourceKey: selected.key,
                versionNo: selected.versionNo,
                kind: "DATASET",
                sha256: "a".repeat(64),
            });
        if (u.pathname.endsWith("/resources")) return send({ items: [], page: 1, size: 25, total: 0, totalPages: 0 });
        return route.abort();
    });
    await page.goto("/tests/interaction-fixture.html?resource-directory");
    await page.getByRole("button", { name: "Copy dataset", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Copy dataset", exact: true });
    const source = dialog.getByRole("combobox", { name: "Source workspace", exact: true });
    const published = dialog.getByRole("combobox", { name: "Published version", exact: true });
    await expect(published).toBeDisabled();
    await expect(dialog.getByRole("navigation")).toHaveCount(0);
    await expect(dialog.getByRole("searchbox")).toHaveCount(0);
    await source.click();
    await expect(page.getByRole("option", { name: "Source 100", exact: true })).toBeAttached();
    expect(reads.every((read) => read.page === 1)).toBe(true);
    const more = dialog.getByRole("button", { name: "Load more", exact: true });
    const previous = await more.boundingBox();
    await more.click();
    try {
        await expect(more).toHaveAttribute("aria-busy", "true");
        await expect(more).toBeDisabled();
        await expect(more.locator("svg")).toHaveCount(1);
        expect(await more.boundingBox()).toEqual(previous);
        await expect(dialog.getByRole("button", { name: "Load less" })).toHaveCount(0);
    } finally {
        nextBatch.resolve();
    }
    await expect(page.getByRole("option", { name: "Source 101", exact: true })).toBeAttached();
    await dialog.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(page.getByRole("option", { name: "Source 101", exact: true })).toHaveCount(0);
    await source.fill("Source 101");
    await expect(page.getByRole("option")).toHaveCount(1);
    await expect(dialog.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
    await page.getByRole("option", { name: "Source 101", exact: true }).click();
    await expect(source).toHaveValue("Source 101");
    await expect(source).toHaveAccessibleDescription(/workspace where.*published/i);
    await published.click();
    await expect(
        page.getByRole("option", { name: "Dataset 100 DATASET-100 v100", exact: true }).locator(":scope > span"),
    ).toHaveText(["Dataset 100", "DATASET-100", "v100"]);
    await dialog.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(page.getByRole("option", { name: "Dataset 101 DATASET-101 v101", exact: true })).toBeAttached();
    await dialog.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(page.getByRole("option", { name: "Dataset 101 DATASET-101 v101", exact: true })).toHaveCount(0);
    await published.fill("Dataset 101");
    await expect(page.getByRole("option")).toHaveCount(1);
    await page.getByRole("option", { name: "Dataset 101 DATASET-101 v101", exact: true }).click();
    await expect(published).toHaveValue("Dataset 101 DATASET-101 v101");
    await expect(published.locator("..").locator(".vq-option-summary")).toHaveText("Dataset 101 (DATASET-101) · V101");
    await published.click();
    await published.press("Escape");
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Key", { exact: true }).fill("ALREADY_TAKEN");
    const name = dialog.getByLabel("Name", { exact: true });
    await name.fill("Retained copy");
    const submit = dialog.getByRole("button", { name: "Create draft", exact: true });
    await submit.press("Enter");
    const failure = page.getByRole("dialog", { name: "Operation failed", exact: true });
    await expect(failure).toContainText("Key in use");
    await failure.getByRole("button", { name: "OK" }).click();
    await expect(submit).toBeFocused();
    await expect(name).toHaveValue("Retained copy");
    await expect(published).toHaveValue("Dataset 101 DATASET-101 v101");
    await source.click();
    await page.getByRole("option", { name: "Source 1", exact: true }).click();
    await expect(published).toHaveValue("Select");
    expect(reads.every((read) => read.size === 100)).toBe(true);
    expect(reads.some((read) => read.type === "spaces" && read.q === "Source 101" && read.page === 1)).toBe(true);
    expect(
        reads.some(
            (read) =>
                read.type === "versions" &&
                read.q === "Dataset 101" &&
                read.page === 1 &&
                read.source === workspace(101).workspaceId,
        ),
    ).toBe(true);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
});

test("version comparison reads only selected bodies and the selected version file page", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const versionIds = Array.from({ length: 4 }, (_, i) => `00000000-0000-4000-8000-00000000000${i + 1}`);
    const generated = "export const validationOnly = true;\n";
    const generatedSha = createHash("sha256").update(generated).digest("hex");
    const sourceReads = new Set<string>();
    const fileSearches: string[] = [];
    const bodies = new Set<string>(),
        summaries: string[] = [],
        filePages: number[] = [];
    let full = 0;
    await page.route("**/workspaces/bindings/**", async (route) => {
        const u = new URL(route.request().url()),
            send = (data: unknown) => route.fulfill({ json: data });
        const headers = Array.from({ length: 4 }, (_, i) => ({
            id: requirePresent(versionIds[i]),
            versionNo: i + 1,
            resourceId: "dataset",
            resourceName: "Dataset",
            resourceKey: "dataset",
            kind: "DATASET",
            sha256: String(i + 1).repeat(64),
        }));
        const body = u.pathname.match(/\/versions\/([^/]+)$/);
        if (body) {
            const entry = requirePresent(headers.find((h) => h.id === body[1]));
            bodies.add(entry.id);
            return send({
                ...entry,
                content: {
                    kind: "DATASET",
                    document: {
                        schemaVersion: "1.0",
                        columns: { label: "string" },
                        rows: [{ key: "row", values: { label: entry.id } }],
                    },
                },
            });
        }
        if (u.pathname.endsWith("/resource-version-options")) {
            summaries.push(u.searchParams.get("resourceId") ?? "");
            return send({ items: headers, page: 1, size: 25, total: 4, totalPages: 1 });
        }
        if (u.pathname.endsWith("/compiled-source/files")) {
            const n = Number(u.searchParams.get("page") ?? 1);
            const q = u.searchParams.get("q") ?? "";
            filePages.push(n);
            fileSearches.push(q);
            return send({
                descriptorSha256: "f".repeat(64),
                page: n,
                size: 25,
                total: q === "missing" ? 0 : 56,
                totalPages: q === "missing" ? 0 : 3,
                items:
                    q === "missing"
                        ? []
                        : [{ path: "case" + n + ".ts", sha256: generatedSha, sizeBytes: Buffer.byteLength(generated) }],
            });
        }
        if (u.pathname.endsWith("/compiled-source")) {
            sourceReads.add(u.searchParams.get("path") ?? "");
            return route.fulfill({ contentType: "text/plain", body: generated });
        }
        full++;
        return route.abort();
    });
    await page.goto("/tests/interaction-fixture.html?review-versions");
    await expect(page.getByRole("combobox", { name: "Base version", exact: true })).toHaveValue(
        `v4 ${requirePresent(versionIds[3]).slice(-12)}`,
    );
    const sourceTab = page.getByRole("tab", { name: "Actual generated JavaScript (read only)", exact: true });
    await sourceTab.click();
    const filesTable = page.getByRole("table", { name: "Retained file", exact: true });
    await expect(filesTable.getByRole("cell", { name: "case1.ts", exact: true })).toBeVisible();
    await filesTable.getByText("case1.ts", { exact: true }).focus();
    await expect(page.getByRole("tooltip")).toHaveText("case1.ts");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("tooltip")).toHaveText(generatedSha);
    await page.keyboard.press("Tab");
    await expect(filesTable.getByRole("button", { name: "View source" })).toBeFocused();
    const basePicker = page.locator(".vq-resource-source-panel .vq-workspace-picker");
    for (const width of [1600, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        await expect
            .poll(async () => {
                const tab = requirePresent(await sourceTab.boundingBox());
                const picker = requirePresent(await basePicker.boundingBox());
                return Math.abs(picker.x + picker.width - (tab.x + tab.width));
            })
            .toBeLessThan(1);
        expect(requirePresent(await filesTable.boundingBox()).width).toBeGreaterThan(
            requirePresent(await basePicker.boundingBox()).width,
        );
    }
    await expect(page.getByRole("combobox", { name: "Retained file", exact: true })).toHaveCount(0);
    expect([...sourceReads]).toEqual([]);
    await expect(page.getByText("descriptor SHA-256:", { exact: false })).toHaveCount(0);
    await expect(page.getByLabel("Generated JavaScript read only", { exact: true })).toHaveCount(0);
    const viewSource = filesTable.getByRole("button", { name: "View source", exact: true });
    await viewSource.click();
    const sourceSheet = page.getByRole("dialog", { name: "View source", exact: true });
    await expect(sourceSheet).toBeVisible();
    await expect(sourceSheet.getByText("case1.ts", { exact: true })).toHaveCount(0);
    await expect.poll(() => [...sourceReads]).toEqual(["case1.ts"]);
    await expect(sourceSheet.getByLabel("Generated JavaScript read only", { exact: true })).toBeVisible();
    const expectSourceToFillDrawer = async () => {
        await expect
            .poll(() =>
                sourceSheet.locator(".vq-sheet-body").evaluate((body) => {
                    const frame = body.querySelector(".vq-monaco");
                    if (!frame) return Infinity;
                    const style = getComputedStyle(body);
                    const available =
                        body.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
                    return Math.abs(available - frame.getBoundingClientRect().height);
                }),
            )
            .toBeLessThan(1);
    };
    await expectSourceToFillDrawer();
    await page.setViewportSize({ width: 1280, height: 1024 });
    await expectSourceToFillDrawer();
    await page.setViewportSize({ width: 1280, height: 800 });
    const sheetBounds = await sourceSheet.boundingBox();
    expect(requirePresent(sheetBounds).width).toBe(425);
    expect(Math.abs(requirePresent(sheetBounds).x + requirePresent(sheetBounds).width - 1280)).toBeLessThan(1);
    await resizeDrawer(sourceSheet, "wide");
    await expect.poll(async () => (await sourceSheet.boundingBox())?.width).toBe(1280);
    await expectSourceToFillDrawer();
    await sourceSheet.getByRole("button", { name: "Close", exact: true }).click();
    await expect(sourceSheet).toHaveCount(0);
    await expect(viewSource).toBeFocused();
    await expect(page.getByRole("searchbox", { name: "More versions", exact: true })).toHaveCount(0);
    await page.getByRole("tab", { name: "Immutable versions and diff", exact: true }).click();
    const selectors = page.locator(".vq-version-comparison").getByRole("combobox");
    const bounds = await selectors.evaluateAll((elements) =>
        elements.map((element) => element.getBoundingClientRect().y),
    );
    expect(Math.abs(requirePresent(bounds[0]) - requirePresent(bounds[1]))).toBeLessThan(1);
    const comparison = page.locator(".vq-version-comparison");
    await comparison.evaluate((element) => ((element as HTMLElement).style.width = "560px"));
    const widths = await comparison
        .locator(":scope > .vq-field")
        .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().width));
    expect(Math.abs(requirePresent(widths[0]) - requirePresent(widths[1]))).toBeLessThan(1);
    await selectors.first().hover();
    await expect(page.getByRole("tooltip")).toContainText(requirePresent(versionIds[3]));
    await page.getByRole("combobox", { name: "Compare with" }).click();
    const compareOption = page.getByRole("option", {
        name: `v2 ${requirePresent(versionIds[1])}`,
        exact: true,
    });
    await compareOption.hover();
    await expect(page.getByRole("tooltip")).toContainText(requirePresent(versionIds[1]));
    const cells = compareOption.locator(":scope > span");
    await expect(cells).toHaveText(["v2", requirePresent(versionIds[1]).slice(-12)]);
    const clipped = await cells.last().evaluate((element) => ({
        overflow: getComputedStyle(element).textOverflow,
        clipped: element.scrollWidth > element.clientWidth,
    }));
    expect(clipped).toEqual({ overflow: "ellipsis", clipped: false });
    await compareOption.click();
    await expect
        .poll(() => [...bodies].sort())
        .toEqual([requirePresent(versionIds[1]), requirePresent(versionIds[3])].sort());
    await sourceTab.click();
    await page
        .getByRole("navigation", { name: "Retained file" })
        .getByRole("button", { name: "3", exact: true })
        .click();
    await expect.poll(() => filePages.includes(3)).toBe(true);
    await expect(filesTable.getByRole("cell", { name: "case3.ts", exact: true })).toBeVisible();
    expect([...sourceReads]).toEqual(["case1.ts"]);
    await filesTable.getByRole("button", { name: "View source", exact: true }).click();
    await expect.poll(() => [...sourceReads]).toEqual(["case1.ts", "case3.ts"]);
    await sourceSheet.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("searchbox", { name: "Search files", exact: true }).fill("missing");
    await expect.poll(() => fileSearches.includes("missing")).toBe(true);
    await expect(filesTable).toContainText("No data");
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(filesTable.getByRole("cell", { name: "case1.ts", exact: true })).toBeVisible();
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries.every((id) => id === "dataset")).toBe(true);
    expect(full).toBe(0);
});

test("paging and searching a stable input do not serialize every source row again", async ({ page }) => {
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?memo-table");
    const visible = page.getByLabel("Visible rows"),
        count = page.getByLabel("Serialized terms");
    await expect(visible).toContainText("row9");
    const first = await count.textContent();
    expect(Number(first)).toBeGreaterThanOrEqual(75);
    await page.getByRole("navigation", { name: "Memo rows" }).getByRole("button", { name: "3", exact: true }).click();
    await expect(visible).toContainText("row29");
    await page.getByRole("searchbox", { name: "Memo rows" }).fill("row71");
    await expect(visible).toHaveText("row71");
    await expect(count).toHaveText(requirePresent(first));
});

async function expectRequestStack(lists: Locator) {
    const sections = lists.locator(":scope > section");
    await expect(sections).toHaveCount(3);
    const width = requirePresent(await lists.boundingBox()).width;
    let previousBottom = -Infinity;
    for (const section of await sections.all()) {
        const box = requirePresent(await section.boundingBox());
        expect(box.width).toBeCloseTo(width, 0);
        expect(box.y).toBeGreaterThan(previousBottom);
        previousBottom = box.y + box.height;
        await expect(section.getByRole("table")).toBeVisible();
        await expect(section.locator(".vq-data-table-toolbar")).toBeVisible();
        await expect(section.locator(".vq-data-table-footer")).toBeVisible();
    }
}

for (const zh of [true, false]) {
    test(
        "HTTP tree detail keeps request, mapping and preview controls aligned · " + (zh ? "zh" : "en"),
        async ({ page }) => {
            // This journey exercises all authentication, pagination and body modes at three viewport sizes.
            test.setTimeout(120_000);
            await consoleFixture(page, zh ? "zh" : "en");
            await page.addInitScript((dark) => localStorage.setItem("veriq.theme", dark ? "dark" : "light"), !zh);
            const id = randomUUID();
            const path = `/api/v1/workspaces/${workspace.id}/resources/${id}`;
            const resource = {
                id,
                workspaceId: workspace.id,
                kind: "DATASET",
                key: "TEST_TREE",
                name: "Sample tree",
                status: "DRAFT",
            };
            const document = {
                schemaVersion: "2.0",
                shape: "TREE",
                fields: { name: { type: "string", required: true, nullable: false } },
                source: {
                    kind: "HTTP",
                    connectionRef: null,
                    environmentVersionId: null,
                    method: "GET",
                    path: "/items",
                    query: [],
                    headers: {},
                    parameters: {},
                    body: null,
                    auth: { kind: "NONE" },
                    mapping: {
                        rows: "/items",
                        key: "/id",
                        parentKey: "/parentId",
                        order: "/order",
                        values: { name: "/name" },
                    },
                },
            };
            await page.route("**" + path, (route) => route.fulfill({ json: resource }));
            await page.route("**" + path + "/draft", (route) =>
                route.fulfill({
                    json: {
                        resourceId: id,
                        revision: 1,
                        documentHash: "a".repeat(64),
                        content: { kind: "DATASET", document },
                    },
                }),
            );
            await page.route("**" + path + "/versions**", (route) => route.fulfill({ json: pageData([]) }));
            await page.route("**" + path + "/dependents**", (route) => route.fulfill({ json: pageData([]) }));
            await serveFormPages(page);
            await page.goto(`/resources/datasets/${id}?workspaceId=${workspace.id}`);
            const form = page.locator(".vq-http-dataset-configuration");
            await expect(form).toBeVisible();
            await page.setViewportSize({ width: 1280, height: 800 });
            await page.evaluate(() => window.document.fonts.ready);
            const sameRow = async (controls: Locator, count: number) => {
                await expect(controls).toHaveCount(count);
                const tops = await controls.evaluateAll((items) =>
                    items.map((item) => item.getBoundingClientRect().top),
                );
                expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
            };
            const versions = form.locator(".vq-http-versions");
            await expect(versions.getByRole("combobox")).toHaveCount(2);
            await sameRow(versions.locator(".vq-workspace-picker"), 2);
            await sameRow(form.locator('.vq-http-endpoint :is(input, [role="combobox"])'), 4);
            const lists = form.locator(".vq-http-request-lists");
            await expectRequestStack(lists);
            await expect(lists.getByRole("cell", { name: zh ? "暂无数据" : "No data", exact: true })).toHaveCount(3);
            await expect(lists.getByRole("columnheader", { name: zh ? "名称" : "Name", exact: true })).toHaveCount(3);
            await expect(lists.getByRole("columnheader", { name: zh ? "类型" : "Type", exact: true })).toHaveCount(1);
            await expect(lists.getByRole("columnheader", { name: zh ? "值" : "Value", exact: true })).toHaveCount(2);
            await sameRow(form.locator('[data-shape="TREE"] input'), 4);
            await expect(
                form.getByRole("textbox", { name: zh ? "HTTP 路径" : "HTTP path" }),
            ).toHaveAccessibleDescription(/\//);
            const preview = page.getByRole("button", {
                name: zh ? "预览映射结果" : "Preview mapped rows",
                exact: true,
            });
            await expect(preview).toBeEnabled();
            await page.setViewportSize({ width: 1280, height: 1550 });
            const panel = page.locator('.vq-dataset-panels [role="tabpanel"]:visible').first();
            await panel.screenshot({ path: test.info().outputPath("http-tree.png") });
            const select = async (label: string, option: string) => {
                await form.getByRole("combobox", { name: label, exact: true }).click();
                await page.getByRole("option", { name: option, exact: true }).click();
            };
            const credentials = form.locator(".vq-http-credentials");
            const authMode = zh ? "认证方式" : "Authentication mode";
            const checkCredentials = async (count: number) => {
                const controls = credentials.locator(
                    ":scope > .vq-field .vq-workspace-picker, " +
                        ":scope > .vq-resource-draft-field:not([data-resource-field-group])" +
                        ' :is(input, [role="combobox"])',
                );
                await sameRow(controls, count);
                expect(await form.evaluate(inspectFieldFrames)).toEqual([]);
                const row = requirePresent(await credentials.boundingBox());
                const boxes = await controls.evaluateAll((items) => items.map((item) => item.getBoundingClientRect()));
                for (const box of boxes) {
                    expect(Math.abs(box.width - boxes[0].width)).toBeLessThanOrEqual(1);
                }
                expect(Math.abs(boxes[count - 1].right - row.x - row.width)).toBeLessThanOrEqual(1);
            };
            await expect(lists.locator(".vq-user-search")).toHaveCount(3);
            const expectOptions = async (label: string, options: string[]) => {
                const trigger = form.getByRole("combobox", { name: label, exact: true });
                await trigger.click();
                await expect(page.getByRole("option")).toHaveText(options);
                await page.keyboard.press("Escape");
            };
            await expectOptions(authMode, [
                zh ? "无认证" : "None",
                "Basic",
                "Bearer",
                "API Key",
                zh ? "签名认证" : "Signed",
            ]);
            await expectOptions(
                zh ? "分页方式" : "Pagination",
                zh ? ["不分页", "页码", "游标"] : ["No pagination", "Page number", "Cursor"],
            );
            await expectOptions(zh ? "HTTP 方法" : "HTTP method", ["GET", "POST"]);
            await select(authMode, "Basic");
            await checkCredentials(2);
            await form.locator(".vq-http-endpoint").screenshot({ path: test.info().outputPath("http-basic.png") });
            await select(authMode, "Bearer");
            await checkCredentials(2);
            await select(authMode, "API Key");
            await checkCredentials(3);
            await select(zh ? "分页方式" : "Pagination", zh ? "页码" : "Page number");
            await sameRow(form.locator(".vq-http-pagination input"), 3);
            await select(zh ? "分页方式" : "Pagination", zh ? "游标" : "Cursor");
            await sameRow(form.locator(".vq-http-pagination input"), 3);
            await select(zh ? "HTTP 方法" : "HTTP method", "POST");
            const format = zh ? "请求体格式" : "Body format";
            const formats = zh
                ? ["无请求体", "JSON", "JSON 参数", "表单", "原始文本"]
                : ["No body", "JSON", "JSON parameter", "Form", "Raw text"];
            await expectOptions(format, formats);
            await select(zh ? "请求体格式" : "Body format", zh ? "原始文本" : "Raw text");
            await expect(
                form.getByRole("textbox", { name: zh ? "原始 UTF-8 请求体" : "Raw UTF-8 body" }),
            ).toHaveAccessibleDescription(/UTF-8/);
            await expect
                .poll(() => form.evaluate((element) => element.scrollWidth - element.clientWidth))
                .toBeLessThanOrEqual(1);
            expect(await form.evaluate(inspectFieldFrames)).toEqual([]);
            await panel.screenshot({ path: test.info().outputPath("http-expanded.png") });
            await select(authMode, zh ? "签名认证" : "Signed");
            for (const width of [1280, 1440, 1920]) {
                await page.setViewportSize({ width, height: 900 });
                await credentials.screenshot({ path: test.info().outputPath(`credentials-${width}.png`) });
                expect(await form.evaluate(inspectFieldFrames)).toEqual([]);
                await checkCredentials(4);
                const summary = credentials.locator(".vq-signature-summary");
                await expect(summary).toContainText(zh ? "查询字符串" : "Query string");
                await expect(summary.locator("input, [role=combobox]")).toHaveCount(0);
                const box = requirePresent(await summary.getByRole("button").boundingBox());
                expect(box.height).toBe(36);
                const row = requirePresent(await credentials.boundingBox());
                expect(Math.abs(box.width - (row.width - 12) / 2)).toBeLessThanOrEqual(1);
                expect(Math.abs(box.x - row.x)).toBeLessThanOrEqual(1);
            }
            await page.setViewportSize({ width: 1280, height: 800 });
            const centers = async (controls: Locator, count: number) => {
                await expect(controls).toHaveCount(count);
                const positions = await controls.evaluateAll((items) =>
                    items.map((item) => {
                        const box = item.getBoundingClientRect();
                        return box.top + box.height / 2;
                    }),
                );
                expect(Math.max(...positions) - Math.min(...positions)).toBeLessThanOrEqual(1);
            };
            const edit = zh ? "编辑签名输入表达式" : "Edit signature input";
            const open = credentials.getByRole("button", { name: edit });
            const sheet = page.getByRole("dialog", { name: edit });
            const apply = sheet.getByRole("button", { name: zh ? "应用" : "Apply" });
            const steps = sheet.locator(".vq-signature-step");
            const choose = async (index: number, name: string) => {
                if (await steps.count()) await steps.nth(index).click();
                if (!index) {
                    await sheet.getByRole("radio", { name, exact: true }).check();
                } else {
                    await sheet.getByRole("combobox").first().click();
                    await page.getByRole("option", { name, exact: true }).click();
                }
                await expect(sheet.locator(".vq-signature-operand")).toHaveCount(1);
                await expect(page.getByText(/SCHEMA_VIOLATION/).first()).toHaveCount(0);
            };
            await credentials.locator(".vq-signature-value").click();
            await expect(sheet).toBeVisible();
            const source = sheet.getByRole("radio", { name: zh ? "查询字符串" : "Query string", exact: true });
            await expect(sheet.getByRole("radio")).toHaveCount(12);
            await expect(source).toBeChecked();
            await expect(apply).toBeDisabled();
            await expect(apply).toBeInViewport({ ratio: 1 });
            await sheet.screenshot({ path: test.info().outputPath("signature-start.png") });
            await source.press("ArrowRight");
            await expect(sheet.getByRole("radio", { name: zh ? "HTTP 路径" : "HTTP path", exact: true })).toBeChecked();
            for (const option of zh
                ? ["HTTP 路径", "HTTP 方法", "请求体", "请求时间戳", "查询字符串"]
                : ["HTTP path", "HTTP method", "Request body", "Request timestamp", "Query string"]) {
                await choose(0, option);
                await expect(sheet.getByRole("combobox")).toHaveCount(0);
                if (option === (zh ? "查询字符串" : "Query string")) await expect(apply).toBeDisabled();
                else await expect(apply).toBeEnabled();
            }
            await choose(0, zh ? "已声明的参数" : "Declared parameter");
            await expect(apply).toBeDisabled();
            await choose(0, zh ? "排序后的查询字符串" : "Sorted query string");
            await sheet.getByRole("combobox").click();
            await page.getByRole("option", { name: zh ? "指定查询参数" : "Specified query parameters" }).click();
            const names = sheet.getByRole("textbox");
            await names.fill("limit\n\noffset");
            await expect(apply).toBeDisabled();
            await names.fill("limit\noffset");
            await expect(sheet.locator(".vq-signature-preview")).toContainText("limit, offset");
            await sheet.getByRole("button", { name: zh ? "取消" : "Cancel" }).click();
            await expect(sheet).toBeHidden();
            await expect(open).toBeFocused();
            await open.click();
            await expect(source).toBeChecked();
            const join = zh ? "按顺序拼接" : "Join in order";
            await choose(0, join);
            await sheet.getByRole("textbox").fill("|");
            await choose(1, zh ? "排序后的查询字符串" : "Sorted query string");
            await sheet.getByRole("combobox").last().click();
            await page.getByRole("option", { name: zh ? "指定查询参数" : "Specified query parameters" }).click();
            await names.fill("limit\noffset\ncategory\nstatus");
            const addPart = sheet.getByRole("button", { name: zh ? "添加拼接项" : "Add part" });
            for (let part = 2; part <= 5; part++) {
                await steps.first().click();
                await addPart.click();
                await expect(steps).toHaveCount(part + 1);
                await expect(steps.last()).toBeFocused();
            }
            await steps.nth(1).click();
            await expect(names).toHaveCount(1);
            await expect(names).toHaveValue("limit\noffset\ncategory\nstatus");
            expect(await sheet.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
            await sheet.screenshot({ path: test.info().outputPath("signature-parameters.png") });
            for (let part = 5; part >= 2; part--) {
                await sheet
                    .getByRole("button", { name: /删除配置项|Remove entry/ })
                    .last()
                    .click();
                await expect(steps.last()).toBeFocused();
            }
            await choose(1, "SHA-256");
            await choose(2, "Base64");
            await choose(3, zh ? "百分号编码" : "Percent encoding");
            await steps.first().click();
            await addPart.click();
            await choose(5, zh ? "固定文本" : "Literal text");
            await sheet.getByRole("textbox").last().fill("demo");
            expect(await sheet.evaluate(inspectFieldFrames)).toEqual([]);
            const signaturePreview = sheet.locator(".vq-signature-preview span");
            await expect(signaturePreview).toContainText("SHA-256 (Base64");
            await expect(signaturePreview).toContainText(zh ? "固定文本" : "Literal text");
            await expect(signaturePreview).not.toContainText("demo");
            const expression = requirePresent(await signaturePreview.textContent());
            await expect(apply).toBeInViewport({ ratio: 1 });
            const moveUp = sheet.getByRole("button", { name: /^(上移|Move up)/ }).last();
            await moveUp.click();
            await expect(signaturePreview).toContainText(
                zh ? "固定文本，共 4 个字符 + SHA-256" : "Literal text · Length 4 + SHA-256",
            );
            await sheet
                .getByRole("button", { name: /^(下移|Move down)/ })
                .first()
                .click();
            await expect(signaturePreview).toHaveText(expression);
            await choose(0, zh ? "HTTP 路径" : "HTTP path");
            await choose(0, join);
            await expect(signaturePreview).toHaveText(expression);
            await steps.last().click();
            await expect(sheet.getByRole("textbox").last()).toHaveValue("demo");
            await steps.first().click();
            await addPart.scrollIntoViewIfNeeded();
            await expect(addPart).toBeInViewport({ ratio: 1 });
            await expect(signaturePreview).toBeInViewport({ ratio: 1 });
            await expect(apply).toBeInViewport({ ratio: 1 });
            await page.setViewportSize({ width: 1920, height: 1220 });
            await expect(sheet.getByRole("radio").first()).toBeInViewport({ ratio: 1 });
            await sheet.screenshot({ path: test.info().outputPath("signature-sheet.png") });
            await apply.click();
            await expect(sheet).toBeHidden();
            await expect(credentials).toContainText(join + " (2)");
            const summaryValue = credentials.locator(".vq-signature-value");
            await expect(summaryValue).toHaveText(expression);
            await expect(credentials.getByRole("status")).toHaveText(zh ? "已应用到表单" : "Applied to form");
            await expect(open).toBeFocused();
            await expect(open).toHaveAccessibleDescription(expression);
            await expect(page.getByRole("tooltip")).toHaveCount(0);
            await credentials.screenshot({ path: test.info().outputPath("signature-applied.png") });
            await expect(page.getByText(/SCHEMA_VIOLATION/).first()).toHaveCount(0);
            await open.click();
            await steps.last().click();
            await expect(sheet.getByRole("textbox").last()).toHaveValue("demo");
            await sheet
                .getByRole("button", { name: /删除配置项|Remove entry/ })
                .last()
                .click();
            await expect(steps).toHaveCount(5);
            await page.keyboard.press("Escape");
            await expect(sheet).toBeHidden();
            await page.setViewportSize({ width: 1280, height: 1550 });
            await expect(summaryValue).toHaveText(expression);
            await expect(page.locator('ul[role="alert"]')).toHaveCount(0);
            await panel.screenshot({ path: test.info().outputPath("signed-summary.png") });
            await expect(
                panel.getByRole("button", { name: zh ? "验证签名" : "Verify signature", exact: true }),
            ).toBeDisabled();
            const add = form.getByRole("button", { name: zh ? "添加查询参数" : "Add query parameter", exact: true });
            await add.click();
            const dialog = page.getByRole("dialog");
            await dialog.getByRole("textbox").first().fill("limit");
            await dialog.getByRole("textbox").last().fill("20");
            await dialog.getByRole("button", { name: zh ? "应用" : "Apply", exact: true }).click();
            await expect(form.getByRole("cell", { name: "limit", exact: true })).toBeVisible();
            await expect(add).toBeVisible();
            await expectRequestStack(lists);
            const previewPanel = panel.locator(".vq-http-dataset-preview");
            const signature = previewPanel.locator(".vq-http-dataset-signature");
            const region = requirePresent(await previewPanel.boundingBox());
            const inputs = requirePresent(await signature.boundingBox());
            expect(region.y + region.height - inputs.y - inputs.height).toBeGreaterThanOrEqual(16);
            await previewPanel.screenshot({ path: test.info().outputPath("http-signed.png") });
            const typeLabel = zh ? "类型" : "Type";
            const typePicker = dialog.getByRole("combobox", { name: typeLabel, exact: true });
            await form.getByRole("button", { name: zh ? "添加参数" : "Add parameter", exact: true }).click();
            await expect(typePicker).toBeVisible();
            expect(await dialog.evaluate(inspectFieldFrames)).toEqual([]);
            await dialog.getByRole("textbox").fill("pageSize");
            await dialog.getByRole("button", { name: zh ? "应用" : "Apply", exact: true }).click();
            const declarations = form.getByRole("table", {
                name: zh ? "参数声明" : "Declared parameters",
                exact: true,
            });
            await expect(declarations.getByRole("columnheader", { name: typeLabel, exact: true })).toBeVisible();
            await declarations.getByRole("button", { name: zh ? "编辑配置项" : "Edit entry", exact: true }).click();
            await expect(typePicker).toBeVisible();
            await dialog.getByRole("button", { name: zh ? "取消" : "Cancel", exact: true }).click();
            const body = form.locator(".vq-http-body");
            await select(zh ? "原始文本来源" : "Raw input", zh ? "参数引用" : "Parameter");
            await sameRow(body.getByRole("combobox"), 3);
            await select(format, zh ? "JSON 参数" : "JSON parameter");
            await sameRow(body.getByRole("combobox"), 2);
            await select(format, zh ? "表单" : "Form");
            await expect(body.getByRole("table", { name: zh ? "表单字段" : "Form parameters" })).toBeVisible();
            await expect(body.getByRole("cell", { name: zh ? "暂无数据" : "No data" })).toBeVisible();
            await body.getByRole("button", { name: zh ? "添加表单字段" : "Add form parameter" }).click();
            await dialog.getByRole("combobox", { name: zh ? "字段输入方式" : "Form input" }).click();
            await page.getByRole("option", { name: zh ? "参数引用" : "Parameter", exact: true }).click();
            await expect(dialog.getByRole("button", { name: zh ? "应用" : "Apply", exact: true })).toBeDisabled();
            await dialog.getByRole("button", { name: zh ? "取消" : "Cancel", exact: true }).click();
            await body.screenshot({ path: test.info().outputPath("http-form.png") });
            await select(format, "JSON");
            const json = body.locator(".vq-compact-json").first();
            await json.locator(".vq-json-add input").fill("items");
            await json.locator(".vq-json-add button").click();
            const items = json.locator(".vq-json-member").first();
            await items.getByRole("combobox").click();
            await page.getByRole("option", { name: "Array", exact: true }).click();
            await items.getByRole("button", { name: zh ? "添加值" : "Add value" }).click();
            const item = items.locator(".vq-json-member");
            await item.getByRole("combobox").click();
            await page.getByRole("option", { name: "Boolean", exact: true }).click();
            await item.getByRole("combobox").last().click();
            await page.getByRole("option", { name: "True", exact: true }).click();
            await centers(item.locator('[role="combobox"], .vq-icon-button'), 3);
            expect(await body.evaluate(inspectFieldFrames)).toEqual([]);
            await body.screenshot({ path: test.info().outputPath("http-json.png") });
            await item.locator(".vq-icon-button").click();
            await expect(item).toHaveCount(0);
            const args = previewPanel.locator(".vq-http-preview-parameters");
            await sameRow(args.locator('.vq-compact-json :is(input, [role="combobox"])'), 2);
            expect(await args.evaluate(inspectFieldFrames)).toEqual([]);
            await previewPanel.screenshot({ path: test.info().outputPath("http-args.png") });
            await select(zh ? "HTTP 方法" : "HTTP method", "GET");
            await expect(body).toHaveCount(0);
            await expect(credentials).toContainText(join + " (2)");
            await expect(form.locator(".vq-http-pagination input").first()).toHaveValue("cursor");
            await expect(page.locator('ul[role="alert"]')).toHaveCount(0);
            await form
                .locator(".vq-section")
                .first()
                .screenshot({ path: test.info().outputPath("signature-get.png") });
        },
    );
}

for (const lang of ["zh", "en"]) {
    test(
        "HTTP request tables distinguish an exhausted quota from an empty result and recover together · " + lang,
        async ({ page }) => {
            const zh = lang === "zh";
            await page.addInitScript((language) => localStorage.setItem("veriq.language", language), lang);
            await serveFormPages(page);
            let denied = true;
            await page.route("**/table-queries/choices", (route) => route.fulfill({ status: 204 }));
            await page.route("**/table-queries", (route) => {
                const request = route.request();
                if (request.method() !== "POST") return route.fallback();
                if (request.postDataJSON().kind === "EDITOR_CHOICES")
                    return route.fulfill({ json: { id: "choices", revision: 1, expiresAt: "2099-01-01T00:00:00Z" } });
                if (!denied) return route.fallback();
                return route.fulfill({
                    status: 429,
                    json: { code: "TABLE_QUERY_LIMIT", message: "TABLE_QUERY_LIMIT" },
                });
            });
            await page.goto("/tests/interaction-fixture.html?sample&httpShape=TREE");
            const lists = page.locator(".vq-http-request-lists");
            await expect(lists.getByRole("table")).toHaveCount(3);
            await expect(lists.getByRole("alert").first()).toContainText(
                zh ? "请关闭不用的编辑器" : "Close unused editors",
            );
            await expect(lists).not.toContainText(/TABLE_QUERY_LIMIT|No data|暂无数据/);
            denied = false;
            await lists
                .getByRole("button", { name: zh ? "重试" : "Retry" })
                .first()
                .click();
            await expect(lists.getByRole("cell", { name: zh ? "暂无数据" : "No data" })).toHaveCount(3);
            await expect(lists.getByRole("alert")).toHaveCount(0);
        },
    );
}

test("HTTP request sections stay stacked while adding, editing and removing entries", async ({ page }) => {
    let revision = 0;
    let parameters: string[] = [];
    let registrations = 0;
    page.on("request", (request) => {
        if (request.method() !== "POST" || !request.url().endsWith("/table-queries")) return;
        const { kind, rows } = request.postDataJSON();
        // The independent preview argument list registers its own source once a parameter is declared.
        if (kind === "FORM_ROWS" && (!rows.length || rows[0].value.type)) registrations++;
    });
    await page.route("**/workspaces/bindings/table-queries**", async (route) => {
        const request = route.request();
        if (request.method() === "DELETE") return route.fulfill({ status: 204 });
        if (request.method() === "GET") {
            const items = parameters.map((value) => ({ id: value, value }));
            return route.fulfill({ json: { ...pageData(items), revision } });
        }
        parameters = Object.keys(request.postDataJSON().rows[0].value.parameters);
        return route.fulfill({
            json: { id: "request-choices", revision: ++revision, expiresAt: "2099-01-01T00:00:00Z" },
        });
    });
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?sample&httpShape=TREE");
    const lists = page.locator(".vq-http-request-lists");
    const emptyRows = lists.getByRole("cell", { name: "No data", exact: true });
    await expect(emptyRows).toHaveCount(3);
    expect(registrations).toBe(1);
    const emptyHeight = requirePresent(await emptyRows.first().boundingBox()).height;
    const dialog = page.getByRole("dialog");
    const apply = dialog.getByRole("button", { name: "Apply", exact: true });
    const choose = async (label: string, value: string) => {
        await dialog.getByRole("combobox", { name: label, exact: true }).click();
        await page.getByRole("option", { name: value, exact: true }).click();
    };
    for (const [action, name, value] of [
        ["Add parameter", "limit", "Number"],
        ["Add query parameter", "pageSize", "Parameter: limit"],
        ["Add header", "X-Trace-Id", "example"],
    ] as const) {
        const add = lists.getByRole("button", { name: action, exact: true });
        await expect(add).toHaveText("");
        await expect(add.locator("svg")).toBeVisible();
        if (action === "Add parameter") await add.focus();
        else await add.hover();
        // The previous cell can keep its focus while the pointer enters a different trigger.
        await expect(page.getByRole("tooltip")).toHaveText([action]);
        await add.click();
        await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name);
        if (action === "Add parameter") await choose("Type", "Number");
        else if (action === "Add query parameter") {
            await choose("Query input", "Parameter");
            await expect(apply).toBeDisabled();
            await choose("Parameter name", "limit");
            await expect(apply).toBeEnabled();
            await dialog.screenshot({ path: test.info().outputPath("parameter-dialog.png") });
        } else await dialog.getByRole("textbox", { name: "Value", exact: true }).fill("example");
        await apply.click();
        const cell = lists.getByRole("cell", { name, exact: true });
        await expect(cell).toBeVisible();
        await expect(dialog).toHaveCount(0);
        const edit = cell.locator("..").getByRole("button", { name: "Edit entry" });
        await edit.focus();
        await expect(edit).toBeInViewport();
        await page.keyboard.press("Shift+Tab");
        await expect(page.getByRole("tooltip")).toHaveText(value);
        await page.keyboard.press("Shift+Tab");
        await expect(cell).toBeFocused();
        await expect(page.getByRole("tooltip")).toHaveText(name);
        expect(requirePresent(await cell.boundingBox()).height).toBeCloseTo(emptyHeight, 0);
        await expect(add).toHaveText("");
        await expect(add.locator("svg")).toBeVisible();
        await expectRequestStack(lists);
    }
    expect(registrations).toBe(1);
    await expect(lists.getByRole("table")).toHaveCount(3);
    for (const table of await lists.getByRole("table").all()) await expect(table.locator("tbody tr")).toHaveCount(1);
    const search = lists.getByRole("searchbox").nth(1);
    await search.fill("missing");
    await expect(emptyRows).toHaveCount(1);
    await expect(lists.getByRole("cell", { name: "X-Trace-Id" })).toBeVisible();
    await search.clear();
    await expect(emptyRows).toHaveCount(0);
    await expect(lists.getByRole("cell", { name: "pageSize", exact: true })).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 1300 });
    await lists.screenshot({ path: test.info().outputPath("request-tables.png") });
    for (const title of ["Query parameters", "Request headers", "Declared parameters"]) {
        const table = lists.getByRole("table", { name: title, exact: true });
        await table.getByRole("button", { name: "Edit entry", exact: true }).click();
        if (title === "Query parameters") {
            await choose("Query input", "Literal");
            await dialog.getByRole("textbox", { name: "Value", exact: true }).fill("25");
            await apply.click();
            await expect(table.getByRole("cell", { name: "25", exact: true })).toBeVisible();
            await expect(table.getByRole("button", { name: "Edit entry", exact: true })).toBeFocused();
            await page.keyboard.press("Enter");
            await dialog.getByRole("textbox", { name: "Name", exact: true }).clear();
            await dialog.getByRole("textbox", { name: "Value", exact: true }).clear();
            await apply.click();
            await expect(table.getByRole("button", { name: "Edit entry", exact: true })).toBeFocused();
            await expect(table.locator("tbody td[tabindex='0']")).toHaveCount(0);
            await page.keyboard.press("Shift+Tab");
            await expect(table.locator("tbody td:focus")).toHaveCount(0);
        } else await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await table.getByRole("button", { name: "Remove entry", exact: true }).click();
        await dialog.getByRole("button", { name: "Remove entry", exact: true }).click();
        await expect(table.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
        await expectRequestStack(lists);
    }
    await expect(emptyRows).toHaveCount(3);
    await expect(lists.getByText("Showing 0 to 0 of 0 entries", { exact: true })).toHaveCount(3);
});

test("HTTP request entries use dialogs, preserve duplicate query names and confirm removal", async ({ page }) => {
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?sample");
    const add = page.getByRole("button", { name: "Add query parameter", exact: true });
    for (const value of ["first", "second"]) {
        await add.click();
        const dialog = page.getByRole("dialog", { name: "Add query parameter", exact: true });
        await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("tag");
        await dialog.getByRole("textbox", { name: "Value", exact: true }).fill(value);
        await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    }
    const query = page.getByRole("table", { name: "Query parameters", exact: true });
    await expect(query.getByRole("cell", { name: "tag", exact: true })).toHaveCount(2);
    await query.getByRole("button", { name: "Move up", exact: true }).nth(1).click();
    const document = page.getByLabel("HTTP dataset document");
    await expect
        .poll(async () => JSON.parse(requirePresent(await document.textContent())).source.query)
        .toEqual([
            { name: "tag", value: "second" },
            { name: "tag", value: "first" },
        ]);
    await expect(query).toHaveAttribute("aria-busy", "false");
    await expect(query.getByRole("row", { name: /second/u }).getByRole("button", { name: "Edit entry" })).toBeFocused();
    await query.getByRole("button", { name: "Remove entry", exact: true }).first().click();
    const confirmation = page.getByRole("dialog", { name: "Remove entry", exact: true });
    await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(query.getByRole("button", { name: "Remove entry", exact: true }).first()).toBeFocused();
    await expect(query.getByRole("cell", { name: "tag", exact: true })).toHaveCount(2);
    await query.getByRole("button", { name: "Remove entry", exact: true }).first().click();
    await confirmation.getByRole("button", { name: "Remove entry", exact: true }).click();
    await expect(query.getByRole("cell", { name: "tag", exact: true })).toHaveCount(1);
    await expect(add).toBeFocused();
    expect(JSON.parse(requirePresent(await document.textContent())).source.query).toEqual([
        { name: "tag", value: "first" },
    ]);
});

test("HTTP parameter, header and POST form dialogs write their original source structures", async ({ page }) => {
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?sample");
    await page.getByRole("button", { name: "Add parameter", exact: true }).click();
    let dialog = page.getByRole("dialog", { name: "Add parameter", exact: true });
    const parameter = dialog.getByRole("textbox", { name: "Name", exact: true });
    await parameter.fill("not a parameter");
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(parameter).toHaveAttribute("aria-invalid", "true");
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await parameter.fill("limit");
    await expect(parameter).not.toHaveAttribute("aria-invalid", "true");
    await dialog.getByRole("combobox", { name: "Type", exact: true }).click();
    await page.getByRole("option", { name: "Number", exact: true }).click();
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await page.getByRole("button", { name: "Add header", exact: true }).click();
    dialog = page.getByRole("dialog", { name: "Add header", exact: true });
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("X.Trace-Id");
    await dialog.getByRole("textbox", { name: "Value", exact: true }).fill("{{arg.limit}}");
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await page.getByRole("combobox", { name: "HTTP method", exact: true }).click();
    await page.getByRole("option", { name: "POST", exact: true }).click();
    await page.getByRole("combobox", { name: "Body format", exact: true }).click();
    await page.getByRole("option", { name: "Form", exact: true }).click();
    await page.getByRole("button", { name: "Add form parameter", exact: true }).click();
    dialog = page.getByRole("dialog", { name: "Add form parameter", exact: true });
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("label");
    await dialog.getByRole("textbox", { name: "Value", exact: true }).fill("Demo");
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    const source = JSON.parse(requirePresent(await page.getByLabel("HTTP dataset document").textContent())).source;
    expect(source.parameters).toEqual({ limit: "number" });
    expect(source.headers).toEqual({ "X.Trace-Id": "{{arg.limit}}" });
    expect(source.method).toBe("POST");
    expect(source.body).toEqual({ form: [{ name: "label", value: "Demo" }] });
});

for (const shape of ["TABLE", "TREE"]) {
    test(`HTTP ${shape} fields use the dataset dialogs and keep response pointers in sync`, async ({ page }) => {
        await serveFormPages(page);
        await page.goto(`/tests/interaction-fixture.html?sample&httpShape=${shape}`);
        const fields = page.getByRole("group", { name: "Dataset fields", exact: true });
        await expect(fields.getByText("name", { exact: true })).toBeVisible();
        await page
            .getByRole("heading", { name: "Dataset fields", exact: true })
            .locator("..")
            .getByRole("button", { name: "Add field", exact: true })
            .click();
        const adding = page.getByRole("dialog", { name: "Add field", exact: true });
        await adding.getByRole("textbox", { name: "Field name", exact: true }).fill("title");
        await expect(adding.getByRole("combobox", { name: "Field type", exact: true })).toHaveAccessibleDescription(
            /String/,
        );
        await expect(adding.getByRole("textbox", { name: "Field pointer", exact: true })).toHaveAccessibleDescription(
            /JSON Pointer/,
        );
        const required = adding.getByRole("checkbox", { name: "Required", exact: true });
        const nullable = adding.getByRole("checkbox", { name: "Nullable", exact: true });
        await expect(required).toHaveAccessibleDescription(/present/);
        await expect(nullable).toHaveAccessibleDescription(/null/);
        await expect(required).toBeChecked();
        await expect(nullable).not.toBeChecked();
        for (const present of [false, true]) {
            await required.setChecked(present);
            for (const allowNull of [true, false]) {
                await nullable.setChecked(allowNull);
                await expect(required).toBeChecked({ checked: present });
                await expect(nullable).toBeChecked({ checked: allowNull });
            }
        }
        await adding.getByRole("textbox", { name: "Field pointer", exact: true }).fill("/display_name");
        await adding.getByRole("button", { name: "Apply", exact: true }).click();
        const card = fields.locator(".vq-dataset-field-card").filter({ has: page.getByText("title", { exact: true }) });
        await card.getByText("/display_name", { exact: true }).focus();
        await expect(page.getByRole("tooltip")).toHaveText("/display_name");
        await card.getByRole("button", { name: "Edit field", exact: true }).click();
        const editing = page.getByRole("dialog", { name: "Edit field", exact: true });
        await expect(editing.getByRole("textbox", { name: "Field pointer", exact: true })).toHaveValue("/display_name");
        await editing.getByRole("textbox", { name: "Field name", exact: true }).fill("label");
        await editing.getByRole("button", { name: "Apply", exact: true }).click();
        const document = page.getByLabel("HTTP dataset document");
        const current = JSON.parse(requirePresent(await document.textContent()));
        expect(current.source.kind).toBe("HTTP");
        expect(current.source.mapping.values).toEqual({ name: "/name", label: "/display_name" });
        expect(current.fields.title).toBeUndefined();
        expect(current.fields.label.type).toBe("string");
        expect(current.source.rows).toBeUndefined();
        const renamed = fields
            .locator(".vq-dataset-field-card")
            .filter({ has: page.getByText("label", { exact: true }) });
        await renamed.getByRole("button", { name: "Remove field", exact: true }).click();
        const confirmation = page.getByRole("dialog", { name: "Remove field", exact: true });
        await expect(confirmation).toHaveAccessibleDescription(
            "Remove this field and its response mapping from the draft?",
        );
        await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(renamed).toBeVisible();
        await renamed.getByRole("button", { name: "Remove field", exact: true }).click();
        await confirmation.getByRole("button", { name: "Remove field", exact: true }).click();
        expect(JSON.parse(requirePresent(await document.textContent())).source.mapping.values).toEqual({
            name: "/name",
        });
        await expect(page.getByRole("button", { name: "Add row", exact: true })).toHaveCount(0);
        await expect(page.getByRole("textbox", { name: "Parent key pointer", exact: true })).toHaveCount(
            shape === "TREE" ? 1 : 0,
        );
    });
}

test("HTTP version pickers page, search and persist only compatible IDs", async ({ page }) => {
    await serveFormPages(page);
    const first = randomUUID(),
        second = randomUUID(),
        env = randomUUID(),
        other = randomUUID();
    const version = (id: string) => ({
        id,
        resourceName: id === env ? "Staging" : "QA",
        versionNo: 7,
        kind: "ENVIRONMENT",
    });
    const row = (id: string) => ({ id, environmentVersionId: env });
    let fail = true;
    const searches: string[] = [];
    await page.route("**/resources/http-connections?*", async (route) => {
        const params = new URL(route.request().url()).searchParams;
        const q = params.get("q");
        if (fail) return route.fulfill({ status: 503, json: { code: "DATASET_BUSY", message: "Busy" } });
        if (q) {
            searches.push(q);
            return route.fulfill({ json: pageData(q === second ? [row(second)] : []) });
        }
        const current = Number(params.get("page"));
        const size = Number(params.get("size"));
        const items =
            current === 1 ? [row(first), ...Array.from({ length: size - 1 }, () => row(randomUUID()))] : [row(second)];
        return route.fulfill({ json: { items, page: current, size, total: size + 1, totalPages: 2 } });
    });
    await page.route("**/resource-version-options/**", (route) => route.fulfill({ json: version(env) }));
    await page.route("**/resource-version-options?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        expect(params.get("kind")).toBe("ENVIRONMENT");
        expect(params.get("excludeArchived")).toBe("true");
        return route.fulfill({ json: pageData([version(other)]) });
    });
    await page.goto("/tests/interaction-fixture.html?sample&httpShape=TREE");
    const versions = page.locator(".vq-http-versions");
    const connection = versions.getByRole("combobox", { name: "Connection version", exact: true });
    const environment = versions.getByRole("combobox", { name: "Environment version", exact: true });
    const source = async () =>
        JSON.parse(requirePresent(await page.getByLabel("HTTP dataset document").textContent())).source;
    const option = (id: string) => page.getByRole("option").filter({ hasText: id.slice(-12) });
    await connection.click();
    const retry = page.locator(".vq-workspace-combobox-popup").getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();
    fail = false;
    await retry.click();
    await expect(option(first)).toBeVisible();
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(option(second)).toHaveCount(1);
    await page.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(option(second)).toHaveCount(0);
    await connection.fill("missing");
    await expect(page.getByText("No matching authorized connections")).toBeVisible();
    await connection.fill(second);
    await expect(option(second)).toBeVisible();
    expect(searches).toContain(second);
    await connection.press("ArrowDown");
    await connection.press("Enter");
    await expect.poll(source).toMatchObject({ connectionRef: second, environmentVersionId: env });
    await expect(connection).toHaveValue(second.slice(-12));
    await expect(versions).toContainText("Staging");
    await versions.screenshot({ path: test.info().outputPath("versions.png") });
    await environment.click();
    await option(other).click();
    await expect.poll(source).toMatchObject({ connectionRef: null, environmentVersionId: other });
    await environment.click();
    await page.getByRole("option", { name: "Clear", exact: true }).click();
    await expect.poll(source).toMatchObject({ connectionRef: null, environmentVersionId: null });
});

test("HTTP request credential pickers scope versions, preserve full IDs and reset dependent values", async ({
    page,
}) => {
    await serveFormPages(page);
    const first = randomUUID(),
        second = randomUUID();
    let busy = true;
    const searches: string[] = [];
    await page.route("**/credentials?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        expect(params.get("revoked")).toBe("false");
        const q = params.get("q");
        if (q) searches.push(q);
        if (busy) return route.fulfill({ status: 503, json: { code: "BUSY", message: "Busy" } });
        const ref = params.get("secretRef");
        const row = (secretRef: string, versionId: string) => ({
            secretRef,
            versionId,
            revoked: false,
            allowedIdentityIds: [],
        });
        if (params.get("distinctRef") === "true") {
            const items = [row("catalog", first), row("reports", second)].filter(
                (item) => (!ref || item.secretRef === ref) && (!q || item.secretRef.includes(q)),
            );
            return route.fulfill({ json: pageData(items) });
        }
        expect(ref).toBe("catalog");
        const version = params.get("versionId");
        if (version || q) return route.fulfill({ json: pageData([row("catalog", version || second)]) });
        const current = Number(params.get("page"));
        const size = Number(params.get("size"));
        const items =
            current === 1
                ? [row("catalog", first), ...Array.from({ length: size - 1 }, () => row("catalog", randomUUID()))]
                : [row("catalog", second)];
        return route.fulfill({ json: { items, page: current, size, total: size + 1, totalPages: 2 } });
    });
    await page.goto("/tests/interaction-fixture.html?sample&httpShape=TREE");
    await page.getByRole("combobox", { name: "Authentication mode", exact: true }).click();
    await page.getByRole("option", { name: "Signed", exact: true }).click();
    const ref = page.getByRole("combobox", { name: "Credential reference", exact: true });
    const version = page.getByRole("combobox", { name: "Credential version", exact: true });
    const auth = async () =>
        JSON.parse(requirePresent(await page.getByLabel("HTTP dataset document").textContent())).source.auth;
    await expect(version).toBeDisabled();
    await ref.click();
    const retry = page.locator(".vq-workspace-combobox-popup").getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();
    busy = false;
    await retry.click();
    await expect(page.getByRole("option", { name: "catalog", exact: true })).toBeVisible();
    await ref.fill("missing");
    await expect(page.getByText("No matching credential references.")).toBeVisible();
    await ref.fill("cat");
    await expect(page.getByRole("option")).toHaveCount(1);
    await ref.press("ArrowDown");
    await ref.press("Enter");
    await expect(ref).toHaveValue("catalog");
    await version.click();
    const option = page.getByRole("option").filter({ hasText: second.slice(-12) });
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(option).toHaveCount(1);
    await page.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(option).toHaveCount(0);
    await version.fill(second);
    await option.click();
    expect(searches).toEqual(expect.arrayContaining(["cat", second]));
    await expect(version).toHaveValue(second.slice(-12));
    await expect(version).toHaveAttribute("data-vq-identifier", "true");
    await version.hover();
    await expect(page.getByRole("tooltip").filter({ hasText: second })).toBeVisible();
    await expect.poll(auth).toMatchObject({ secretRef: "catalog", secretVersionId: second });
    await ref.click();
    await page.getByRole("option", { name: "catalog", exact: true }).click();
    await expect(version).toHaveValue(second.slice(-12));
    await version.click();
    await page.getByRole("option", { name: "Clear", exact: true }).click();
    await expect.poll(auth).toMatchObject({ secretRef: "catalog", secretVersionId: null });
    await version.click();
    await page
        .getByRole("option")
        .filter({ hasText: first.slice(-12) })
        .click();
    await expect.poll(auth).toMatchObject({ secretVersionId: first });
    await ref.click();
    await page.getByRole("option", { name: "reports", exact: true }).click();
    await expect.poll(auth).toMatchObject({ secretRef: "reports", secretVersionId: null, input: { op: "QUERY" } });
    await expect(version).toHaveValue("");
    await ref.click();
    await page.getByRole("option", { name: "Clear", exact: true }).click();
    await expect.poll(auth).toMatchObject({ secretRef: null, secretVersionId: null });
    await expect(version).toBeDisabled();
});

test("read-only static dataset locks values and row mutations while preserving table navigation", async ({ page }) => {
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?readOnly");
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    await expect(drawer.getByRole("textbox", { name: "name", exact: true })).toBeDisabled();
    for (const name of ["Remove row", "Mark missing", "Apply import"]) {
        await expect(drawer.getByRole("button", { name, exact: true })).toBeDisabled();
    }
    await expect(drawer.getByRole("combobox", { name: "Dataset rows per page" })).toBeEnabled();
});

test("HTTP dataset read-only fields and request configuration cannot be changed", async ({ page }) => {
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?sample&httpShape=TREE&readOnly");
    const fields = page.getByRole("group", { name: "Dataset fields", exact: true });
    await expect(fields.getByRole("button", { name: "Edit field", exact: true })).toBeDisabled();
    await expect(fields.getByRole("button", { name: "Remove field", exact: true })).toBeDisabled();
    for (const name of ["Connection version", "Environment version"])
        await expect(page.getByRole("combobox", { name, exact: true })).toBeDisabled();
    await expect(page.getByRole("textbox", { name: "HTTP path", exact: true })).toBeDisabled();
    await expect(page.getByRole("combobox", { name: "HTTP method", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Preview mapped rows", exact: true })).toBeDisabled();
});

test("masked sample pages reuse one preview receipt and release it when closed", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    let starts = 0,
        closes = 0;
    const reads: { q: string; page: number; size: number }[] = [];
    const id = randomUUID(),
        expiresAt = "2099-01-01T00:00:00Z";
    await page.route("**/workspaces/bindings/**", async (route) => {
        const req = route.request(),
            url = new URL(req.url()),
            send = (data: unknown) => route.fulfill({ json: data });
        if (url.pathname.endsWith("/http-preview")) {
            const body = req.postDataJSON(),
                query = body.samplePage;
            if (!query.id) {
                starts++;
                return send({ rowCount: 12, context: { id, revision: 1, expiresAt } });
            }
            expect(query.id).toBe(id);
            expect(query.revision).toBe(1);
            reads.push({ q: query.q ?? "", page: query.page, size: query.size });
            const source = Array.from({ length: 10 }, (_, i) => ({ id: String(i), value: { fields: ["label"] } }));
            return send({
                page: query.page,
                size: query.size,
                total: 10,
                totalPages: Math.ceil(10 / query.size),
                revision: 1,
                items: source.slice((query.page - 1) * query.size, query.page * query.size),
            });
        }
        if (req.method() === "DELETE") {
            if (url.pathname.endsWith("/" + id)) closes++;
            return route.fulfill({ status: 204 });
        }
        if (req.method() === "POST") return send({ id: randomUUID(), revision: 1, expiresAt });
        return send({ page: 1, size: 25, total: 0, totalPages: 0, items: [], revision: 1 });
    });
    await page.goto("/tests/interaction-fixture.html?sample");
    for (const json of [{}, { signatureMatches: true }, { rowCount: 0, context: null }]) {
        await page.route("**/http-preview", (route) => route.fulfill({ json }), { times: 1 });
        await page.getByRole("button", { name: "Preview mapped rows" }).click();
        const failed = page.getByRole("dialog", { name: "Operation failed" });
        await expect(failed).toContainText("The result was incomplete");
        await failed.getByRole("button", { name: "OK", exact: true }).click();
        await expect(page.getByRole("button", { name: "Close preview" })).toHaveCount(0);
    }
    await page.getByRole("button", { name: "Preview mapped rows" }).click();
    const dialog = page.getByRole("dialog", { name: "Operation succeeded" });
    await expect(dialog).toContainText("Mapped rows · 12");
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    const sample = page.getByRole("table", { name: "Masked preview", exact: true });
    await expect(sample.getByRole("cell", { name: "label", exact: true })).toHaveCount(10);
    await expect(sample.getByRole("columnheader")).toHaveText(["#", "Sample row", "Mapped fields"]);
    const mapped = sample.getByRole("cell", { name: "label", exact: true });
    await sample.scrollIntoViewIfNeeded();
    await expect(sample).toBeInViewport({ ratio: 1 });
    await mapped.first().focus();
    await page.keyboard.press("Tab");
    await expect(mapped.nth(1)).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveText("label");
    await expect(sample.getByRole("columnheader", { name: "Sample row" })).toHaveCSS("text-align", "center");
    await expect(sample.locator("tbody tr").first().getByRole("cell").nth(1)).toHaveCSS("text-align", "center");
    await page.getByRole("combobox", { name: "Dataset rows per page", exact: true }).click();
    await page.getByRole("option", { name: "5", exact: true }).click();
    await expect(sample.getByRole("cell", { name: "label", exact: true })).toHaveCount(5);
    await page
        .getByRole("navigation", { name: "Dataset row pagination", exact: true })
        .getByRole("button", { name: "Next", exact: true })
        .click();
    await expect(sample.getByRole("cell", { name: "6", exact: true })).toBeVisible();
    expect(reads).toContainEqual({ q: "", page: 2, size: 5 });
    await expect(page.getByRole("spinbutton", { name: "Page", exact: true })).toHaveCount(0);
    await page.getByRole("searchbox", { name: "Masked preview" }).fill("lab");
    await expect
        .poll(() => reads.some((query) => query.q === "lab" && query.page === 1 && query.size === 5))
        .toBe(true);
    await page.getByRole("button", { name: "Close preview", exact: true }).click();
    await expect(page.getByRole("button", { name: "Preview mapped rows", exact: true })).toBeFocused();
    await expect.poll(() => closes).toBe(1);
    await expect(page.getByRole("searchbox", { name: "Masked preview" })).toHaveCount(0);
    expect(starts).toBe(1);
});

test("wide V1 rows share the declared field page and repair one original row", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const { sources, activeRepairs } = await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?review-form=wide");
    const keys = page.locator('input[name$=".key"]'),
        heading = page.getByRole("heading", { name: "col_30 (string)", exact: true });
    await expect(keys).toHaveCount(10);
    await expect(page.getByRole("heading", { name: "col_0 (string)", exact: true })).toHaveCount(10);
    await expect(heading).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Odd.字段", exact: true })).toHaveCount(0);
    expect(sources).toHaveLength(0);
    const lastPage = (label: string) =>
        page
            .getByRole("navigation", { name: label, exact: true })
            .getByRole("button", { name: "4", exact: true })
            .click();
    await lastPage("Column types");
    await expect(heading).toHaveCount(10);
    await page
        .getByRole("navigation", { name: "Dataset rows", exact: true })
        .getByRole("button", { name: "2", exact: true })
        .click();
    await expect(keys).toHaveCount(10);
    await expect(keys.first()).toHaveValue("row_10");
    await page.getByRole("searchbox", { name: "Column types", exact: true }).fill("col_30");
    await expect(page.getByRole("heading", { name: "col_29 (string)", exact: true })).toHaveCount(0);
    const cell = heading.first().locator(".."),
        input = cell.getByRole("textbox", { name: "col_30", exact: true });
    await input.fill("edited declared");
    async function inspect() {
        await page.getByRole("button", { name: "Inspect saved paths" }).click();
        return JSON.parse((await page.getByRole("status", { name: "Saved paths" }).textContent()) ?? "") as {
            key: string;
            values: Record<string, unknown>;
        }[];
    }
    let [row, neighbor] = await inspect();
    expect(row?.values.col_30).toBe("edited declared");
    expect(neighbor?.values.col_30).toBe("row-value-11");
    await cell.getByRole("button", { name: "Mark missing" }).click();
    await expect(cell.getByRole("button", { name: /Set.*col_30/ })).toBeFocused();
    expect((await inspect())[0]?.values).not.toHaveProperty("col_30");
    await cell.getByRole("button", { name: /Set.*col_30/ }).click();
    await expect(cell.getByRole("button", { name: "Mark missing" })).toBeFocused();
    await cell.getByRole("combobox").click();
    await page.getByRole("option", { name: "null", exact: true }).click();
    expect((await inspect())[0]?.values.col_30).toBeNull();
    await page.getByRole("button", { name: "Undeclared fields", exact: true }).first().click();
    const repair = page.getByRole("searchbox", { name: "Undeclared fields" });
    await expect(page.getByRole("textbox", { name: "extra_0", exact: true })).toHaveCount(1);
    await expect(page.getByRole("textbox", { name: "Odd.字段", exact: true })).toHaveCount(0);
    await expect.poll(activeRepairs).toBe(1);
    const initialRequests = sources.length;
    expect(sources[0]?.declared).toHaveLength(31);
    await lastPage("Undeclared fields");
    const odd = page.getByRole("textbox", { name: "Odd.字段", exact: true });
    await expect(odd).toHaveValue("private-10");
    await repair.fill("Odd.");
    await expect(page.getByRole("textbox", { name: "extra_31", exact: true })).toHaveCount(0);
    await odd.fill("edited private");
    [row, neighbor] = await inspect();
    expect(row?.values["Odd.字段"]).toBe("edited private");
    expect(row?.values).not.toHaveProperty("Odd");
    expect(neighbor?.values["Odd.字段"]).toBe("private-11");
    expect(sources).toHaveLength(initialRequests);
    await odd.locator("xpath=ancestor::section[1]").getByRole("button", { name: "Remove", exact: true }).click();
    await expect(odd).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Undeclared fields", exact: true }).first()).toBeFocused();
    expect(Object.hasOwn(requirePresent((await inspect())[0]).values, "Odd.字段")).toBe(false);
});

for (const [status, code] of [
    [403, "DATASET_CONNECTION_FORBIDDEN"],
    [422, "DATASET_CONNECTION_UNAVAILABLE"],
    [410, "TABLE_QUERY_EXPIRED"],
    [404, "TABLE_QUERY_NOT_FOUND"],
    [409, "STALE_TABLE_QUERY"],
] as const) {
    test("masked sample discards cached rows and count after " + status, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        let revoked = false,
            starts = 0,
            closes = 0,
            reads = 0;
        const first = randomUUID(),
            second = randomUUID(),
            expiresAt = "2099-01-01T00:00:00Z";
        await page.route("**/workspaces/bindings/**", async (route) => {
            const req = route.request(),
                url = new URL(req.url()),
                send = (data: unknown) => route.fulfill({ json: data });
            if (url.pathname.endsWith("/http-preview")) {
                const { id } = req.postDataJSON().samplePage;
                if (!id)
                    return send({
                        rowCount: ++starts === 1 ? 12 : 2,
                        context: { id: starts === 1 ? first : second, revision: 1, expiresAt },
                    });
                if (id === first) {
                    reads++;
                    if (revoked) return route.fulfill({ status, json: { code, message: "prior sample unavailable" } });
                }
                return send({
                    items: [{ id: "0", value: { fields: [id === first ? "old masked field" : "fresh field"] } }],
                    size: 25,
                    page: 1,
                    total: 1,
                    totalPages: 1,
                    revision: 1,
                });
            }
            if (req.method() === "DELETE") {
                if (url.pathname.endsWith("/" + first)) closes++;
                return route.fulfill({ status: 204 });
            }
            if (req.method() === "POST") return send({ id: randomUUID(), revision: 1, expiresAt });
            return send({ page: 1, size: 25, total: 0, totalPages: 0, items: [], revision: 1 });
        });
        await page.goto("/tests/interaction-fixture.html?sample");
        const preview = page.getByRole("button", { name: "Preview mapped rows" });
        const dismiss = () =>
            page
                .getByRole("dialog", { name: "Operation succeeded" })
                .getByRole("button", { name: "Close", exact: true })
                .click();
        await preview.click();
        if (status !== 403) await dismiss();
        else await expect(page.getByRole("dialog", { name: "Operation succeeded" })).toContainText("Mapped rows · 12");
        await expect(page.getByText("old masked field", { exact: true })).toBeAttached();
        await expect(page.getByText("Mapped rows · 12", { exact: true }).last()).toBeVisible();
        const previousReads = reads;
        if (status === 410) await page.getByRole("searchbox", { name: "Masked preview" }).focus();
        revoked = true;
        await page.evaluate(() => Reflect.get(window, "refocusSample")());
        await expect(page.getByRole("alert").filter({ hasText: "prior sample unavailable" })).toBeVisible();
        await expect(page.getByText("old masked field", { exact: true })).toHaveCount(0);
        await expect(page.getByText("Mapped rows · 12", { exact: true })).toHaveCount(0);
        await expect(page.getByText("Select Preview mapped rows to see the results")).toHaveCount(0);
        if (status === 410) await expect(preview).toBeFocused();
        await expect.poll(() => closes).toBe(1);
        expect([starts, reads]).toEqual([1, previousReads + 1]);
        await preview.click();
        await dismiss();
        await expect(page.getByText("fresh field", { exact: true })).toBeVisible();
        expect([starts, closes]).toEqual([2, 1]);
    });
}
test("environment roles expose each allowed identity and retain full editable IDs", async ({ page }) => {
    await consoleFixture(page);
    await serveFormPages(page);
    const id = randomUUID();
    const identity = randomUUID();
    const path = `**/workspaces/${workspace.id}/resources/${id}`;
    const resource = { id, workspaceId: workspace.id, kind: "ENVIRONMENT", key: "ENV", name: "QA", status: "DRAFT" };
    const role = {
        roleKey: "reader",
        authAdapterVersionId: randomUUID(),
        secretRef: "login_ref",
        secretVersionId: randomUUID(),
        allowedIdentityIds: ["editor", identity],
    };
    const document = {
        schemaVersion: "1.0",
        baseURL: "https://example.test",
        allowedOrigins: ["https://example.test"],
        roles: [role],
        locale: "en-US",
        timezone: "UTC",
    };
    const draft = {
        resourceId: id,
        revision: 1,
        documentHash: "a".repeat(64),
        content: { kind: resource.kind, document },
    };
    await page.route(path, (route) => route.fulfill({ json: resource }));
    await page.route(path + "/draft", (route) => route.fulfill({ json: draft }));
    await page.goto(`/resources/environments/${id}?workspaceId=${workspace.id}`);
    const table = page.getByRole("table", { name: "Business role identities" });
    const identities = table.getByRole("cell", { name: /editor/ });
    await expect(identities).toHaveText("editor, " + identity.slice(-12));
    await expect(identities).toHaveCSS("font-family", /monospace/);
    const shortId = identities.getByText(identity.slice(-12), { exact: true });
    await shortId.hover();
    await expect(page.getByRole("tooltip")).toHaveText(identity);
    await page.keyboard.press("Escape");
    await page.mouse.move(0, 0);
    await expect(page.getByRole("tooltip")).toBeHidden();
    await shortId.focus();
    await expect(page.getByRole("tooltip")).toHaveText(identity);
    await table.getByRole("button", { name: /Edit.*reader/i }).click();
    const dialog = page.getByRole("dialog", { name: "Edit business role" });
    await expect(dialog.getByRole("textbox", { name: "Allowed identity IDs 2" })).toHaveValue(identity);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
});

test("long pinned resource names leave space to read the next column and open the full name", async ({ page }) => {
    await consoleFixture(page);
    const name = "Workflow " + "W".repeat(140);
    const item = { workspaceId: workspace.id, id: randomUUID(), kind: "FLOW", name, key: "ORDERS", status: "DRAFT" };
    await page.route("**/resources?*", (route) => route.fulfill({ json: pageData([item]) }));
    await page.goto("/resources/flows");
    const viewport = page.locator(".vq-resource-table-scroll");
    const row = viewport.locator("tbody tr").first();
    const opener = row.getByRole("button", { name, exact: true });
    await expect(opener).toBeVisible();
    await viewport.evaluate((element) => (element.style.maxInlineSize = "448px"));
    await viewport.evaluate((element) => (element.scrollLeft = element.scrollWidth));
    const pinned = requirePresent(await row.getByRole("cell", { name, exact: true }).boundingBox());
    const action = requirePresent(await row.getByRole("link").boundingBox());
    expect(action.x - pinned.x - pinned.width).toBeGreaterThanOrEqual(100);
    const textStart = (node: Element) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect().left;
    };
    const heading = viewport.getByRole("columnheader", { name: "Name", exact: true });
    expect(Math.abs((await heading.evaluate(textStart)) - (await opener.evaluate(textStart)))).toBeLessThanOrEqual(1);
    await viewport.screenshot({ path: test.info().outputPath("pinned-flow.png") });
    await opener.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Name", exact: true });
    await expect(dialog).toContainText(name);
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
});

for (const [kind, route] of [
    ["DATASET", "datasets"],
    ["ASSERTION", "assertion"],
    ["FIXTURE", "fixtures"],
    ["ELEMENT_CATALOG", "element-catalogs"],
    ["CASE", "cases"],
    ["SUITE", "suites"],
    ["ENVIRONMENT", "environments"],
    ["FLOW", "flows"],
] as const) {
    test(`resource directory keeps sparse badge alignment and readable identifiers · ${kind}`, async ({ page }) => {
        await consoleFixture(page);
        const summary = {
            referenceCount: 0,
            lastModifiedBy: { id: randomUUID(), displayName: "Editor" },
            lastSavedAt: "2026-12-01T02:30:00Z",
            hasUnpublishedChanges: false,
        };
        const row = {
            workspaceId: workspace.id,
            id: randomUUID(),
            kind,
            key: "SAMPLE",
            name: "Sample",
            status: "DRAFT",
            datasetSummary: { ...summary, format: "STATIC_TABLE", fieldCount: 1, entryCount: 0 },
            fixtureSummary: { ...summary, ttlSeconds: 60, inputParameterCount: 1, outputParameterCount: 0 },
            assertionSummary: {
                ...summary,
                assertionCount: 1,
                parameterCount: 0,
                assertionTypes: ["ui"],
                severities: ["WARN"],
            },
        };
        await page.route("**/resources?*", async (route) => {
            const params = new URL(route.request().url()).searchParams;
            expect(params.get("kind")).toBe(kind);
            const items = params.get("q") === "absent" ? [] : [row];
            await route.fulfill({ json: { ...pageData(items), size: Number(params.get("size")) } });
        });
        await page.goto("/resources/" + route);
        const table = page.locator(".vq-resource-table-scroll table");
        const first = table.locator("tbody tr").first();
        await expect(first.locator("[data-column-id=status] .vq-state")).toHaveText("Draft");
        const grouped = ["ASSERTION", "FIXTURE", "DATASET"].includes(kind);
        const columns = kind === "ASSERTION" ? ["status", "assertionTypes", "assertionSeverities"] : ["status"];
        for (const id of columns) {
            const cells = table.locator(`[data-column-id="${id}"]`);
            await expect(cells).toHaveCount(2);
            for (const cell of await cells.all()) {
                await expect(cell).toHaveCSS("text-align", grouped ? /^(start|left)$/ : "center");
            }
        }
        const key = first.getByText(row.key, { exact: true });
        await expect(key).toHaveCSS("font-family", /monospace/);
        const name = first.getByText(row.name, { exact: true });
        await expect(name).toHaveCSS("color", await key.evaluate((element) => getComputedStyle(element).color));
        if (grouped) {
            const editor = first.getByRole("cell", { name: "Editor", exact: true });
            const timestamp = first.locator("time").locator("..");
            const editorWidth = requirePresent(await editor.boundingBox()).width;
            const timeWidth = requirePresent(await timestamp.boundingBox()).width;
            await page.setViewportSize({ width: 1920, height: 1080 });
            expect(requirePresent(await editor.boundingBox()).width).toBeGreaterThan(editorWidth);
            expect(requirePresent(await timestamp.boundingBox()).width).toBeCloseTo(timeWidth, 0);
        }
        const alignment = () =>
            table.locator("thead th").evaluateAll((cells) => cells.map((cell) => getComputedStyle(cell).textAlign));
        const initial = await alignment();
        await page.getByRole("main").getByRole("searchbox").fill("absent");
        await expect(table.locator("td.vq-table-empty:not(.vq-table-spinner-cell)")).toBeVisible();
        expect(await alignment()).toEqual(initial);
    });
}

for (const zh of [false, true]) {
    test("dataset directory filters formats and exports selected rows · " + (zh ? "zh" : "en"), async ({ page }) => {
        await consoleFixture(page, zh ? "zh" : "en");
        await page.addInitScript((dark) => localStorage.setItem("veriq.theme", dark ? "dark" : "light"), zh);
        const formats = ["STATIC_TABLE", "STATIC_TREE", "HTTP_TABLE", "HTTP_TREE"];
        const rows = formats.map((format, i) => ({
            workspaceId: workspace.id,
            id: randomUUID(),
            kind: "DATASET",
            key: "DEMO_" + i,
            name: zh ? "测试数据 " + i : "Sample data " + i,
            status: i ? "DRAFT" : "PUBLISHED",
            datasetSummary: {
                format,
                fieldCount: 5,
                ...(i < 2 && { entryCount: i ? 0 : 100 }),
                referenceCount: i ? 0 : 2,
                ...(!i && { latestVersionNo: 3 }),
                hasUnpublishedChanges: !i,
                lastSavedAt: "2026-12-01T02:30:00Z",
                lastModifiedBy: { id: randomUUID(), displayName: "Editor" },
            },
        }));
        const reads: URLSearchParams[] = [];
        await page.route("**/resources?*", async (route) => {
            const params = new URL(route.request().url()).searchParams;
            reads.push(params);
            const selected = params.get("datasetFormats")?.split(",");
            const items = selected ? rows.filter((row) => selected.includes(row.datasetSummary.format)) : rows;
            await route.fulfill({ json: { ...pageData(items), size: Number(params.get("size")) } });
        });
        await page.goto("/resources/datasets");
        const table = page.locator(".vq-resource-table-scroll table");
        await expect(table.locator("tbody tr")).toHaveCount(4);
        await table.locator("..").screenshot({ path: test.info().outputPath("datasets.png") });
        const labels = zh
            ? [
                  "标识",
                  "名称",
                  "格式",
                  "字段数量",
                  "数据量",
                  "被引用数",
                  "最新版本",
                  "状态",
                  "最近修改人",
                  "最近保存时间",
              ]
            : [
                  "Key",
                  "Name",
                  "Format",
                  "Fields",
                  "Data size",
                  "References",
                  "Latest version",
                  "Status",
                  "Last modified by",
                  "Last saved",
              ];
        await expect(table.locator("th[data-column-id]")).toHaveText(labels);
        const first = table.locator("tbody tr").first();
        await expect(first.locator("[data-column-id=datasetFormat] .vq-state")).toHaveText(
            zh ? "静态表格" : "Static table",
        );
        await expect(first.locator("[data-column-id=status] .vq-state")).toHaveCount(2);
        await expect(first.locator("[data-column-id=datasetVersion]")).toHaveText("V3");
        await expect(table.locator("[data-column-id=datasetSize]").nth(2)).toHaveText(zh ? "0 个节点" : "0 nodes");
        await page.getByRole("button", { name: zh ? "筛选" : "Filter", exact: true }).click();
        const category = page.getByRole("menuitem", { name: labels[2], exact: true });
        await category.press("ArrowRight");
        for (const name of zh ? ["静态表格", "HTTP 树"] : ["Static table", "HTTP tree"]) {
            const item = page.getByRole("menuitemcheckbox", { name, exact: true });
            await item.click();
            await expect(item).toBeChecked();
        }
        await expect(category.locator(".vq-table-filter-count")).toHaveText("2");
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await expect(table.locator("tbody tr")).toHaveCount(2);
        await page.reload();
        await expect(table.locator("tbody tr")).toHaveCount(2);
        const before = reads.length;
        const downloaded = page.waitForEvent("download");
        await page.getByRole("button", { name: zh ? "下载" : "Download", exact: true }).click();
        const sheet = await tableDownload(page, await downloaded);
        expect(reads.length).toBeGreaterThan(before);
        expect(reads.at(-1)?.get("datasetFormats")).toBe("STATIC_TABLE,HTTP_TREE");
        expect(sheet[0]).toEqual(labels);
        expect(sheet.slice(1).map((row) => row[0])).toEqual(["DEMO_0", "DEMO_3"]);
        expect(sheet[2][4]).toBe(zh ? "动态" : "Dynamic");
        await page.getByRole("button", { name: zh ? "查看全部" : "All", exact: true }).click();
        await expect(table.locator("tbody tr")).toHaveCount(4);
        expect(reads.at(-1)?.has("datasetFormats")).toBe(false);

        // Moving diagonally from the first category to the second radio option can briefly focus the parent.
        const sort = page.getByRole("button", { name: zh ? "排序" : "Sort", exact: true });
        const created = page.getByRole("menuitem", { name: zh ? "创建时间" : "Created", exact: true });
        const status = page.getByRole("menuitem", { name: zh ? "状态" : "Status", exact: true });
        await sort.click();
        await created.hover();
        const ascending = page.getByRole("menuitemradio", { name: zh ? "正序" : "Ascending", exact: true });
        await ascending.click();
        await expect(ascending).toBeChecked();
        await page.keyboard.press("Escape");
        await expect(created).toBeFocused();
        await status.hover();
        const descending = page.getByRole("menuitemradio", { name: zh ? "倒序" : "Descending", exact: true });
        await descending.click();
        await expect.poll(() => reads.at(-1)?.get("sort")).toBe("createdAt:asc,status:desc");
        await expect(descending).toBeChecked();
        await expect(created).toContainText("1.");
        await expect(status).toContainText("2.");
        await page.keyboard.press("Escape");
        await expect(status).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(sort).toBeFocused();
    });
}

test("assertion directory combines multi-select filters before paging and downloading", async ({ page }) => {
    await consoleFixture(page, "en");
    const row = {
        workspaceId: workspace.id,
        id: randomUUID(),
        kind: "ASSERTION",
        key: "VERIFY",
        name: "Check order",
        status: "DRAFT",
        assertionSummary: {
            assertionTypes: ["ui", "url"],
            severities: ["BLOCK", "WARN"],
            assertionCount: 2,
            parameterCount: 0,
            referenceCount: 0,
            hasUnpublishedChanges: false,
            lastSavedAt: "2026-12-01T02:30:00Z",
            lastModifiedBy: { id: randomUUID(), displayName: "Editor" },
        },
    };
    const reads: URLSearchParams[] = [];
    await page.route("**/resources?*", async (route) => {
        const params = new URL(route.request().url()).searchParams;
        reads.push(params);
        const total = params.has("assertionTypes") ? 1 : 11;
        const size = Number(params.get("size"));
        await route.fulfill({
            json: {
                ...pageData([row]),
                page: Number(params.get("page")),
                size,
                total,
                totalPages: Math.ceil(total / size),
            },
        });
    });
    await page.goto("/resources/assertion");
    await page.getByRole("button", { name: "2", exact: true }).click();
    await expect.poll(() => reads.at(-1)?.get("page")).toBe("2");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    for (const [group, options] of [
        ["Assertion types", ["Page element", "Page URL"]],
        ["Severity", ["Block", "Warning"]],
    ] as const) {
        const category = page.getByRole("menuitem", { name: new RegExp(group) });
        await category.press("ArrowRight");
        for (const name of options) {
            const item = page.getByRole("menuitemcheckbox", { name, exact: true });
            await item.click();
            await expect(item).toBeChecked();
        }
        await expect(category).toContainText("2");
        await page.keyboard.press("Escape");
    }
    await page.keyboard.press("Escape");
    const filters = () => ["page", "assertionTypes", "severities"].map((key) => reads.at(-1)?.get(key));
    await expect.poll(filters).toEqual(["1", "ui,url", "BLOCK,WARN"]);
    await page.reload();
    await expect(page.getByRole("cell", { name: "VERIFY", exact: true })).toBeVisible();
    expect(filters()).toEqual(["1", "ui,url", "BLOCK,WARN"]);
    const before = reads.length;
    const downloaded = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    await downloaded;
    expect(reads.length).toBeGreaterThan(before);
    expect(filters()).toEqual(["1", "ui,url", "BLOCK,WARN"]);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect.poll(filters).toEqual(["1", null, null]);
});

for (const zh of [false, true]) {
    test(
        "assertion directory shows all types and severities in the table and export · " + (zh ? "zh" : "en"),
        async ({ page }) => {
            await consoleFixture(page, zh ? "zh" : "en");
            await page.addInitScript((dark) => localStorage.setItem("veriq.theme", dark ? "dark" : "light"), zh);
            const saved = "2026-12-01T02:30:00Z";
            const summary = {
                assertionCount: 4,
                parameterCount: 0,
                assertionTypes: ["ui", "httpStatus"],
                severities: ["BLOCK", "CONTINUE_FAIL", "WARN"],
                referenceCount: 2,
                lastModifiedBy: { id: randomUUID(), displayName: "Editor" },
                lastSavedAt: saved,
            };
            const base = { workspaceId: workspace.id, kind: "ASSERTION", key: "VERIFY", name: "Check order" };
            const rows = pageData([
                {
                    ...base,
                    id: randomUUID(),
                    status: "PUBLISHED",
                    assertionSummary: { ...summary, latestVersionNo: 3, hasUnpublishedChanges: true },
                },
                {
                    ...base,
                    id: randomUUID(),
                    key: "NEW",
                    name: "New check",
                    status: "DRAFT",
                    assertionSummary: {
                        ...summary,
                        assertionCount: 1,
                        assertionTypes: ["url"],
                        severities: ["WARN"],
                        referenceCount: 0,
                        hasUnpublishedChanges: false,
                    },
                },
            ]);
            await page.route("**/resources?*", async (route) => {
                const params = new URL(route.request().url()).searchParams;
                expect(params.get("kind")).toBe("ASSERTION");
                await route.fulfill({ json: { ...rows, size: Number(params.get("size")) } });
            });
            await page.goto("/resources/assertion");
            const table = page.locator(".vq-resource-table-scroll table");
            const labels = zh
                ? [
                      "标识",
                      "名称",
                      "断言数量",
                      "参数数量",
                      "断言类型",
                      "严重性",
                      "被引用数",
                      "最新版本",
                      "状态",
                      "最近修改人",
                      "最近保存时间",
                  ]
                : [
                      "Key",
                      "Name",
                      "Assertions",
                      "Parameters",
                      "Assertion types",
                      "Severity",
                      "References",
                      "Latest version",
                      "Status",
                      "Last modified by",
                      "Last saved",
                  ];
            await expect(table.locator("th[data-column-id]")).toHaveText(labels);
            const first = table.locator("tbody tr").first();
            const types = zh ? ["页面元素", "HTTP 状态码"] : ["Page element", "HTTP status"];
            const levels = zh ? ["阻断", "失败后继续", "警告"] : ["Block", "Continue on failure", "Warning"];
            await expect(first.locator("[data-column-id=assertionTypes] .vq-state")).toHaveText(types);
            await expect(first.locator("[data-column-id=assertionSeverities] .vq-state")).toHaveText(levels);
            const badge = first.locator("[data-column-id=assertionSeverities] .vq-state").first();
            await expect(badge).toHaveCSS("font-weight", "400");
            await expect(badge).toHaveCSS("text-shadow", "none");
            await expect(badge).toHaveCSS("filter", "none");
            await expect(badge).toHaveCSS("-webkit-text-stroke-width", "0px");
            await expect(first.locator("time")).toHaveAttribute("datetime", saved);
            const timestamp = await first.locator("time").textContent();
            const second = table.locator("tbody tr").nth(1);
            await expect(second.locator("[data-column-id=assertionVersion]")).toBeEmpty();
            await expect(second.locator("[data-column-id=assertionReferences]")).toHaveText("0");
            await expect(second.locator("[data-column-id=status] .vq-state")).toHaveCount(1);
            const status = await first.locator("[data-column-id=status] .vq-state").allTextContents();
            expect(status).toEqual(zh ? ["已发布", "有待发布变更"] : ["Published", "Unpublished changes"]);
            const viewport = page.locator(".vq-resource-table-scroll");
            const edges = () =>
                first
                    .locator('[data-column-id="key"], [data-column-id="actions"]')
                    .evaluateAll((cells) => cells.map((cell) => Math.round(cell.getBoundingClientRect().left)));
            const before = await edges();
            expect(before).toHaveLength(2);
            await viewport.evaluate((node) => {
                node.scrollLeft = node.scrollWidth;
            });
            expect(await viewport.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
            expect(await edges()).toEqual(before);
            await expect(first.locator("time")).toBeInViewport();
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
            await page.setViewportSize({ width: 1680, height: 900 });
            await viewport.evaluate((node) => {
                node.scrollLeft = 0;
            });
            await viewport.screenshot({ path: test.info().outputPath("assertions.png") });
            const downloaded = page.waitForEvent("download");
            await page.getByRole("button", { name: zh ? "下载" : "Download", exact: true }).click();
            const sheet = await tableDownload(page, await downloaded);
            expect(sheet[0]).toEqual(labels);
            expect(sheet[1]).toEqual([
                "VERIFY",
                "Check order",
                "4",
                "0",
                types.join(" · "),
                levels.join(" · "),
                "2",
                "V3",
                status.join(" · "),
                "Editor",
                timestamp,
            ]);
        },
    );
}

test("fixture directory shares draft counts, published versions and timestamps with its export", async ({ page }) => {
    await consoleFixture(page);
    const saved = "2026-12-01T02:30:00Z";
    const base = {
        workspaceId: workspace.id,
        kind: "FIXTURE",
        key: "SETUP",
        name: "Order setup",
        status: "PUBLISHED",
    };
    const summary = {
        ttlSeconds: 3600,
        inputParameterCount: 2,
        outputParameterCount: 0,
        referenceCount: 3,
        lastModifiedBy: { id: randomUUID(), displayName: "Editor" },
        lastSavedAt: saved,
    };
    const fixtures = pageData([
        {
            ...base,
            id: randomUUID(),
            fixtureSummary: { ...summary, latestVersionNo: 3, hasUnpublishedChanges: true },
        },
        {
            ...base,
            id: randomUUID(),
            key: "NEW",
            name: "New setup",
            status: "DRAFT",
            fixtureSummary: { ...summary, ttlSeconds: 90, referenceCount: 0, hasUnpublishedChanges: false },
        },
    ]);
    await page.route("**/resources?*", async (route) => {
        const params = new URL(route.request().url()).searchParams;
        expect(params.get("kind")).toBe("FIXTURE");
        await route.fulfill({ json: { ...fixtures, size: Number(params.get("size")) } });
    });
    await page.goto("/resources/fixtures");
    const table = page.locator(".vq-resource-table-scroll table");
    const labels = [
        "Key",
        "Name",
        "Lifetime",
        "Input parameters",
        "Output parameters",
        "References",
        "Latest version",
        "Status",
        "Last modified by",
        "Last saved",
    ];
    await expect(table.locator("th[data-column-id]")).toHaveText(labels);
    const first = table.locator("tbody tr").first();
    const time = first.locator("time");
    await expect(time).toBeVisible();
    await expect(time).toHaveAttribute("datetime", saved);
    const timestamp = requirePresent(await time.textContent());
    const values = [
        "SETUP",
        "Order setup",
        "1 hour",
        "2",
        "0",
        "3",
        "V3",
        "PublishedUnpublished changes",
        "Editor",
        timestamp,
    ];
    await expect(first.locator("td[data-column-id]:not([data-column-id=actions])")).toHaveText(values);
    const second = table.locator("tbody tr").nth(1);
    await expect(second.locator("[data-column-id=fixtureLifetime]")).toHaveText("90 seconds");
    await expect(second.locator("[data-column-id=fixtureVersion]")).toBeEmpty();
    await expect(second.locator("[data-column-id=status]")).toHaveText("Draft");
    const downloaded = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    const sheet = await tableDownload(page, await downloaded);
    expect(sheet[0]).toEqual(labels);
    expect(sheet[1]).toEqual([...values.slice(0, 7), "Published · Unpublished changes", "Editor", timestamp]);
    await chooseLanguage(page, "zh");
    const counts = table.locator("[data-column-id=fixtureInputs], [data-column-id=fixtureOutputs]");
    await expect(counts).toHaveText(["输入参数数量", "输出参数数量", "2", "0", "2", "0"]);
    for (const cell of await counts.all()) {
        await expect(cell).toHaveCSS("text-align", "center");
        expect(await cell.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
});

test("catalog creation matches the dataset button position and appearance", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    await page.route("**/api/v1/**", (route) => {
        const kind = new URL(route.request().url()).searchParams.get("kind") || "ELEMENT_CATALOG";
        return route.fulfill({
            json: {
                items: [{ id: "resource", key: "sample", name: "Sample resource", kind, status: "DRAFT" }],
                page: 1,
                size: 25,
                total: 1,
                totalPages: 1,
            },
        });
    });
    let datasetAppearance: Record<string, string> | undefined;
    for (const catalog of [false, true]) {
        await page.goto("/tests/interaction-fixture.html?resource-directory" + (catalog ? "&element-catalog" : ""));
        const create = page.getByRole("button", { name: catalog ? "New element catalog" : "New dataset", exact: true });
        await expect(create).toBeVisible();
        const heading = page.locator(".vq-page-heading");
        const [headingBox, buttonBox] = await Promise.all([heading.boundingBox(), create.boundingBox()]);
        if (!headingBox || !buttonBox) throw new Error("Directory heading and create button must be visible");
        expect(buttonBox.x + buttonBox.width).toBeCloseTo(headingBox.x + headingBox.width, 1);
        const appearance = await create.evaluate((element) => {
            const style = getComputedStyle(element);
            return {
                height: style.height,
                padding: style.padding,
                radius: style.borderRadius,
                font: style.font,
                background: style.backgroundColor,
                color: style.color,
            };
        });
        if (!catalog) datasetAppearance = appearance;
        else {
            expect(appearance).toEqual(datasetAppearance);
            await expect(create).toContainText("New element catalog");
            const actionHeading = page.getByRole("columnheader", { name: "Actions", exact: true });
            await expect(actionHeading).toHaveText("");
            const details = page.getByRole("button", { name: /Details for Sample resource/ });
            const [detailsBox, tableBox] = await Promise.all([
                details.boundingBox(),
                page.getByRole("table").boundingBox(),
            ]);
            if (!detailsBox || !tableBox) throw new Error("The table and row action must be visible");
            expect(tableBox.x + tableBox.width - detailsBox.x - detailsBox.width).toBeLessThanOrEqual(24);

            await create.click();
            const dialog = page.getByRole("dialog", { name: "New element catalog", exact: true });
            const field = dialog.getByRole("textbox", { name: "Name", exact: true });
            const [outer, inner] = await Promise.all([dialog.boundingBox(), field.boundingBox()]);
            if (!outer || !inner) throw new Error("Catalog dialog and input must be visible");
            expect(inner.x - outer.x).toBeCloseTo(outer.x + outer.width - inner.x - inner.width, 1);
        }
    }
});

test("plan dialog fills full-width fields and both columns symmetrically", async ({ page }) => {
    const id = "00000000-0000-4000-8000-000000000001";
    const user = {
        id: "owner",
        displayName: "Synthetic owner",
        email: "owner@example.test",
        systemAdmin: false,
        createdAt: "2026-01-01T00:00:00Z",
    };
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    await page.route("**/api/v1/**", async (route) => {
        expect(route.request().method()).toBe("GET");
        const path = new URL(route.request().url()).pathname;
        if (path === "/api/v1/notifications/stream")
            return route.fulfill({
                contentType: "text/event-stream",
                body: 'event: inbox\ndata: {"revision":"1"}\n\n',
            });
        const responses: Record<string, unknown> = {
            "/api/v1/setup": { initialized: true },
            "/api/v1/me": identityFixture(user),
            "/api/v1/workspaces": {
                items: [
                    {
                        workspaceId: id,
                        revision: 1,
                        key: "layout",
                        name: "Layout workspace",
                        role: "OWNER",
                        archived: false,
                        createdAt: user.createdAt,
                    },
                ],
                page: 1,
                size: 100,
                total: 1,
                totalPages: 1,
            },
        };
        return route.fulfill({
            json: responses[path] ?? { items: [], page: 1, size: 25, total: 0, totalPages: 0 },
        });
    });
    await page.goto("/execution-plans");
    await page.getByRole("button", { name: "Create plan", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Create plan", exact: true });
    const controls = [
        dialog,
        dialog.getByRole("textbox", { name: "Plan name", exact: true }),
        dialog.getByRole("textbox", { name: "Plan roles", exact: true }),
        dialog
            .locator(".vq-monaco")
            .filter({ has: page.getByRole("textbox", { name: "Plan variables", exact: true }) }),
    ];
    const [outer, name, roles, variables] = await Promise.all(controls.map((control) => control.boundingBox()));
    if (!outer || !name || !roles || !variables) throw new Error("Plan dialog fields must be visible");
    expect(Math.abs(name.x - outer.x - (outer.x + outer.width - name.x - name.width))).toBeLessThanOrEqual(1);
    expect(roles.x).toBeCloseTo(name.x, 1);
    expect(variables.x + variables.width).toBeCloseTo(name.x + name.width, 1);
    expect(roles.width).toBeCloseTo(variables.width, 1);
});

test.describe("element catalog upgrade", () => {
    test.use({ actionTimeout: 15000 });
    test.describe.configure({ timeout: 90000 });
    test("catalog revocation removes cached rows and closes creation", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        let status = 200;
        let reads = 0;
        await page.route("**/api/v1/**", async (route) => {
            reads++;
            await route.fulfill({
                status,
                json:
                    status === 200
                        ? {
                              items: [
                                  {
                                      id: "catalog",
                                      key: "secret",
                                      name: "Private catalog",
                                      kind: "ELEMENT_CATALOG",
                                      status: "DRAFT",
                                  },
                              ],
                              total: 1,
                              totalPages: 1,
                              page: 1,
                              size: 10,
                          }
                        : { code: status === 403 ? "FORBIDDEN" : "UNAVAILABLE", message: "Read rejected" },
            });
        });
        const firstResponse = page.waitForResponse((response) => response.url().includes("/resources?"));
        await page.goto("/tests/interaction-fixture.html?resource-directory&element-catalog");
        await firstResponse;
        await expect(page.getByText("Private catalog", { exact: true })).toBeVisible();
        status = 503;
        const previousReads = reads;
        await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        await expect.poll(() => reads).toBeGreaterThan(previousReads);
        await expect(page.getByRole("alert")).toContainText("UNAVAILABLE");
        await expect(page.getByText("Private catalog", { exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
        await page.getByRole("button", { name: "New element catalog" }).click();
        await expect(page.getByRole("dialog", { name: "New element catalog" })).toBeVisible();
        status = 403;
        await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        await expect(page.getByRole("alert", { includeHidden: true })).toContainText("FORBIDDEN");
        await expect(page.getByText("Private catalog", { exact: true })).toHaveCount(0);
        await expect(page.getByText("Showing 0 to 0 of 0 entries", { exact: true })).toBeVisible();
        await expect(page.getByRole("dialog", { name: "New element catalog" })).toHaveCount(0);
        await expect(page.getByRole("button", { name: "New element catalog" })).toBeDisabled();
        await expect(page.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
    });

    test("known catalog denial cannot revive a previously cached detail", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        const ws = "00000000-0000-4000-8000-000000000001";
        const id = "00000000-0000-4000-8000-000000000002";
        const base = `/api/v1/workspaces/${ws}`;
        const user = { id: "owner", email: "owner@example.test", displayName: "Owner", systemAdmin: false };
        const workspace = { id: ws, key: "catalog", name: "Catalog workspace", role: "OWNER", archived: false };
        const resource = {
            id,
            workspaceId: ws,
            key: "secret",
            name: "Private catalog",
            kind: "ELEMENT_CATALOG",
            status: "DRAFT",
            latestVersionId: null,
        };
        const content = {
            kind: "ELEMENT_CATALOG",
            document: {
                schemaVersion: "1.0",
                elements: [{ key: "submit", locator: { by: "css", value: "button.private" } }],
            },
        };
        const responses: Record<string, unknown> = {
            "/api/v1/setup": { initialized: true },
            "/api/v1/me": identityFixture(user),
            "/api/v1/workspaces": {
                items: [{ ...workspace, workspaceId: workspace.id }],
                page: 1,
                size: 25,
                total: 1,
                totalPages: 1,
            },
            "/api/v1/notifications": { items: [], unreadCount: 0 },
            [base]: { ...workspace, workspaceId: workspace.id },
        };
        let denied = false;
        let holdHeader = false;
        let heldHeaders = 0;
        let draftReads = 0;
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        await page.route("**/api/v1/**", async (route) => {
            const path = new URL(route.request().url()).pathname;
            const reply = (data: unknown) => route.fulfill({ json: data });
            const forbidden = () =>
                route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Read rejected" } });
            if (path in responses) return reply(responses[path]);
            if (path === base + "/resources")
                return denied
                    ? forbidden()
                    : reply({
                          items: [resource],
                          page: 1,
                          size: 25,
                          total: 1,
                          totalPages: 1,
                      });
            if (path === `${base}/resources/${id}`) {
                if (holdHeader) {
                    heldHeaders++;
                    await held;
                }
                return denied ? forbidden() : reply(resource);
            }
            if (path.endsWith("/draft")) {
                draftReads++;
                return denied ? forbidden() : reply({ revision: 1, documentHash: "a".repeat(64), content });
            }
            if (path.endsWith("/versions") || path.endsWith("/dependents"))
                return reply({ items: [], page: 1, size: 25, total: 0, totalPages: 0 });
            return route.abort();
        });
        const detail = `/resources/element-catalogs/${id}?workspaceId=${ws}`;
        await serveFormPages(page);
        await page.goto(detail);
        await expect(page.getByRole("cell", { name: "button.private", exact: true })).toBeVisible();
        await page
            .getByRole("navigation", { name: "Breadcrumb" })
            .getByRole("link", { name: "Element catalogs", exact: true })
            .click();
        await expect(page.getByRole("cell", { name: "Private catalog", exact: true })).toBeVisible();
        denied = true;
        await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        await expect(page.getByRole("alert").filter({ hasText: "FORBIDDEN" })).toBeVisible();
        const previousDraftReads = draftReads;
        holdHeader = true;
        await page.evaluate((url) => {
            history.pushState({}, "", url);
            dispatchEvent(new PopStateEvent("popstate"));
        }, detail);
        try {
            await expect.poll(() => heldHeaders).toBeGreaterThan(0);
            await expect(page.getByRole("heading", { name: "Private catalog", exact: true })).toHaveCount(0);
            await expect(page.getByRole("textbox", { name: "CSS", exact: true })).toHaveCount(0);
            expect(draftReads).toBe(previousDraftReads);
        } finally {
            release();
        }
        await expect(page.getByRole("alert").filter({ hasText: "FORBIDDEN" })).toBeVisible();
        await expect(page.getByRole("button", { name: "Save draft", exact: true })).toHaveCount(0);
    });

    test("catalog falls back to the last available page after matching rows shrink", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        let total = 26;
        const requests: number[] = [];
        await page.route("**/api/v1/**", async (route) => {
            const number = Number(new URL(route.request().url()).searchParams.get("page"));
            requests.push(number);
            await route.fulfill({
                json: {
                    page: number,
                    size: 25,
                    total,
                    totalPages: Math.ceil(total / 25),
                    items:
                        number === 1 || total === 26
                            ? [
                                  {
                                      id: "catalog",
                                      key: "key",
                                      name: `Page ${number} catalog`,
                                      kind: "ELEMENT_CATALOG",
                                      status: "DRAFT",
                                  },
                              ]
                            : [],
                },
            });
        });
        await page.goto("/tests/interaction-fixture.html?resource-directory&element-catalog");
        await page.getByRole("button", { name: "2", exact: true }).click();
        await expect(page.getByText("Page 2 catalog", { exact: true })).toBeVisible();
        total = 1;
        await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        await expect(page.getByText("Page 1 catalog", { exact: true })).toBeVisible();
        expect(requests.slice(-2)).toEqual([2, 1]);
        await expect(page.getByRole("button", { name: "Previous", exact: true })).toBeDisabled();
        await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
    });

    for (const field of ["name", "search"] as const) {
        test(`catalog accepts 200 Unicode characters in ${field}`, async ({ page }) => {
            await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
            const value = "😀".repeat(200);
            let expectedName = value;
            let writes = 0;
            const queries: string[] = [];
            await page.route("**/api/v1/**", async (route) => {
                if (route.request().method() === "POST") {
                    writes++;
                    expect(route.request().postDataJSON().name).toBe(expectedName);
                    return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Existing key" } });
                }
                queries.push(new URL(route.request().url()).searchParams.get("q") ?? "");
                return route.fulfill({ json: { items: [], page: 1, size: 25, total: 0, totalPages: 0 } });
            });
            const firstResponse = page.waitForResponse((response) => response.url().includes("/resources?"));
            await page.goto("/tests/interaction-fixture.html?resource-directory&element-catalog");
            await firstResponse;
            if (field === "search") {
                await page.getByRole("searchbox").fill(value);
                await expect(page.getByRole("searchbox")).toHaveValue(value);
                await expect.poll(() => queries.at(-1)).toBe(value);
                for (const text of ["😀".repeat(255), "a".repeat(255)]) {
                    await page.getByRole("searchbox").fill(text);
                    const limited = Array.from(text).slice(0, 254).join("");
                    await expect(page.getByRole("searchbox")).toHaveValue(limited);
                    await expect.poll(() => queries.at(-1)).toBe(limited);
                }
            } else {
                await page.getByRole("button", { name: "New element catalog" }).click();
                const form = page.getByRole("dialog", { name: "New element catalog" });
                await form.getByRole("textbox", { name: "Name", exact: true }).fill(value);
                await form.getByRole("textbox", { name: "Key", exact: true }).fill("unicode");
                await form.getByRole("button", { name: "Create resource", exact: true }).click();
                await expect.poll(() => writes).toBe(1);
                await expect(page.getByRole("dialog").last()).toContainText("CONFLICT");
                await page.getByRole("dialog").last().getByRole("button", { name: "OK", exact: true }).click();
                expectedName = "a".repeat(200);
                await form.getByRole("textbox", { name: "Name", exact: true }).fill(expectedName);
                await form.getByRole("button", { name: "Create resource", exact: true }).click();
                await expect.poll(() => writes).toBe(2);
                await page.getByRole("dialog").last().getByRole("button", { name: "OK", exact: true }).click();
                for (const invalid of [value + "😀", "a".repeat(201)]) {
                    const name = form.getByRole("textbox", { name: "Name", exact: true });
                    await name.fill(invalid);
                    await form.getByRole("button", { name: "Create resource", exact: true }).click();
                    await expect(name).toHaveAttribute("aria-invalid", "true");
                    expect(writes).toBe(2);
                    await expect(name).toHaveValue(invalid);
                    await expect(name).toBeFocused();
                    await name.fill("Checkout");
                    await expect(name).not.toHaveAttribute("aria-invalid", "true");
                }
            }
        });
    }

    test("catalog cancels superseded searches and exports all matching catalog pages", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let slowReads = 0;
        const cancelled: string[] = [];
        page.on("requestfailed", (request) => cancelled.push(new URL(request.url()).searchParams.get("q") ?? ""));
        await page.route("**/api/v1/**", async (route) => {
            const params = new URL(route.request().url()).searchParams;
            const search = params.get("q");
            const number = Number(params.get("page"));
            if (search === "slow") {
                slowReads++;
                await held;
            }
            await route.fulfill({
                json: {
                    page: number,
                    size: Number(params.get("size")),
                    total: 11,
                    totalPages: Math.ceil(11 / Number(params.get("size"))),
                    items: Array.from({ length: 11 }, (_, index) => {
                        const number = index + 1;
                        return {
                            id: `catalog-${number}`,
                            key: `key-${number}`,
                            name: search === "slow" ? "Stale catalog" : `=Current, "page ${number}"`,
                            kind: "ELEMENT_CATALOG",
                            status: "DRAFT",
                            workspaceId: "hidden-workspace",
                            catalogSummary: {
                                elementCount: 12,
                                referenceCount: 0,
                                lastModifiedBy: { id: "editor", displayName: "Catalog editor" },
                                lastSavedAt: "2026-12-01T02:30:00Z",
                            },
                        };
                    }).slice((number - 1) * Number(params.get("size")), number * Number(params.get("size"))),
                },
            });
        });
        const firstResponse = page.waitForResponse((response) => response.url().includes("/resources?"));
        await page.goto("/tests/interaction-fixture.html?resource-directory&element-catalog");
        await firstResponse;
        const search = page.getByRole("searchbox");
        await search.fill("slow");
        await expect.poll(() => slowReads).toBe(1);
        await expect(page.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
        try {
            await search.fill("current");
            await expect(page.getByRole("cell", { name: '=Current, "page 1"', exact: true })).toBeVisible();
            await expect.poll(() => cancelled.includes("slow")).toBe(true);
        } finally {
            release();
        }
        await page.getByRole("button", { name: "2", exact: true }).click();
        await expect(page.getByRole("cell", { name: '=Current, "page 11"', exact: true })).toBeVisible();
        await expect(page.getByText("Stale catalog", { exact: true })).toHaveCount(0);
        await expect(page.getByRole("columnheader")).toHaveText([
            "#",
            "Name",
            "Key",
            "Elements",
            "References",
            "Status",
            "Last modified by",
            "Last saved",
            "",
        ]);
        await expect(page.getByRole("cell", { name: "12", exact: true })).toBeVisible();
        await expect(page.getByRole("cell", { name: "0", exact: true })).toBeVisible();
        await expect(page.getByRole("cell", { name: "Catalog editor", exact: true })).toBeVisible();
        const saved = (await page.locator("tbody time").textContent()) ?? "";
        await expect(page.locator("tbody time")).toHaveAttribute("dateTime", "2026-12-01T02:30:00Z");
        const downloaded = page.waitForEvent("download");
        await page.getByRole("button", { name: "Download", exact: true }).click();
        const sheet = await tableDownload(page, await downloaded);
        expect(sheet[0]).toEqual(["Name", "Key", "Elements", "References", "Status", "Last modified by", "Last saved"]);
        expect(sheet).toHaveLength(12);
        expect(sheet[1][1]).toBe("key-1");
        expect(sheet[11]).toEqual(['=Current, "page 11"', "key-11", "12", "0", "Draft", "Catalog editor", saved]);
    });

    test("element catalog supports seven locators without sequence controls", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        await serveFormPages(page);
        await page.goto("/tests/interaction-fixture.html?catalog-form");
        await expect(page.getByRole("cell", { name: "VeriQ-ID", exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Edit element", exact: true }).click();
        await expect(page.getByRole("textbox", { name: "VeriQ-ID", exact: true })).toHaveValue("name");
        const elementKey = page.getByRole("textbox", { name: "Element key", exact: true });
        const originalKey = await elementKey.inputValue();
        await elementKey.fill("not an element key");
        await page.getByRole("button", { name: "Apply", exact: true }).click();
        await expect(elementKey).toHaveAttribute("aria-invalid", "true");
        await elementKey.fill(originalKey);
        await expect(elementKey).not.toHaveAttribute("aria-invalid", "true");
        await expect(page.getByRole("button", { name: /Move row/ })).toHaveCount(0);
        const locator = page.getByRole("combobox", { name: "Locator" });
        await locator.click();
        await expect(page.getByRole("option")).toHaveCount(7);
        await expect(page.getByRole("option", { name: "VeriQ-ID", exact: true })).toBeVisible();
        const option = page.getByRole("option", { name: "VeriQ-ID", exact: true });
        expect(
            await option.evaluate((element) => {
                const box = element.getBoundingClientRect();
                return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
            }),
        ).toBe(true);
        await expect(page.getByRole("listbox")).toHaveCSS("z-index", "3000");
        await page.getByRole("option", { name: "Role", exact: true }).click();
        const exact = page.getByRole("checkbox", { name: "Exact", exact: true });
        await expect(exact).toBeDisabled();
        await expect(exact).toHaveAccessibleDescription("Exact matching applies when an accessible name is provided.");
        await page.getByRole("textbox", { name: "Accessible name", exact: true }).fill("Save");
        await expect(exact).toBeEnabled();
        await page.getByRole("combobox", { name: "ARIA role" }).click();
        await page.getByRole("option", { name: "Button", exact: true }).click();
        await locator.click();
        await page.getByRole("option", { name: "Text", exact: true }).click();
        await expect(page.getByRole("checkbox", { name: "Exact" })).toBeChecked();
        const actions = page.locator(".vq-catalog-element-form .vq-workspace-form-actions");
        const match = requirePresent(await actions.getByRole("checkbox", { name: "Exact" }).boundingBox());
        const submit = requirePresent(await actions.getByRole("button", { name: "Apply" }).boundingBox());
        expect(Math.abs(match.y + match.height / 2 - (submit.y + submit.height / 2))).toBeLessThan(1);
        const label = requirePresent(await actions.locator("label").boundingBox());
        expect(Math.abs(label.x - requirePresent(await actions.boundingBox()).x)).toBeLessThan(1);
        await page.getByRole("textbox", { name: "Text" }).fill("Save");
        await page.getByRole("button", { name: "Apply", exact: true }).click();
        await expect(page.getByLabel("Catalog JSON")).toContainText('"by":"text","value":"Save","exact":true');
    });

    for (const language of ["en", "zh"] as const) {
        test(`catalog exposes all roles and preserves invalid legacy values in ${language}`, async ({ page }) => {
            await page.addInitScript((language) => localStorage.setItem("veriq.language", language), language);
            await serveFormPages(page);
            await page.goto("/tests/interaction-fixture.html?catalog-form&legacy-role");
            await page
                .getByRole("button", { name: language === "en" ? "Edit element" : "编辑元素", exact: true })
                .click();
            const roles = page.getByRole("combobox", { name: "ARIA role", exact: true });
            await expect(roles).toHaveValue(/legacy-role/);
            const dialog = page.getByRole("dialog").last();
            for (const label of language === "en"
                ? ["Element key", "Locator", "Accessible name"]
                : ["元素 Key", "定位方式", "可访问名称"]) {
                await expect(
                    dialog.getByRole(label === "Locator" || label === "定位方式" ? "combobox" : "textbox", {
                        name: label,
                        exact: true,
                    }),
                ).toHaveAccessibleDescription(/\S/);
            }
            await expect(
                page.getByRole("textbox", {
                    name: language === "en" ? "Parent scope" : "父作用域 Key",
                    exact: true,
                }),
            ).not.toHaveAttribute("aria-required", "true");
            await expect(
                page.getByRole("textbox", {
                    name: language === "en" ? "Record key" : "记录 Key",
                    exact: true,
                }),
            ).not.toHaveAttribute("aria-required", "true");
            await roles.click();
            await expect(page.getByRole("option")).toHaveCount(83);
            await expect(page.getByRole("option", { name: /legacy-role/ })).toBeDisabled();
            await expect(
                page.getByRole("option", {
                    name: language === "en" ? "Button" : "Button — 按钮",
                    exact: true,
                }),
            ).toBeAttached();
            const term = language === "en" ? "Tree Item" : "树节点";
            const searched = page.waitForRequest((request) => {
                const query = new URL(request.url()).searchParams;
                return request.method() === "GET" && query.get("q") === term && query.get("size") === "100";
            });
            await roles.fill(term);
            await searched;
            await expect(page.getByRole("option")).toHaveCount(1);
            const match = page.getByRole("option", {
                name: language === "en" ? "Tree Item" : "Tree Item — 树节点",
                exact: true,
            });
            await roles.press("ArrowDown");
            await expect(roles).toHaveAttribute(
                "aria-activedescendant",
                requirePresent(await match.getAttribute("id")),
            );
            await roles.press("Enter");
            await expect(roles).toHaveValue(/Tree Item/);
            await expect(roles).toBeFocused();
            await expect(roles).toHaveAttribute("aria-expanded", "false");
            await roles.click();
            await roles.fill("no-matching-role");
            await expect(
                page.getByText(language === "en" ? "No matching ARIA roles." : "没有匹配的 ARIA 角色。", {
                    exact: true,
                }),
            ).toBeVisible();
            await roles.press("Escape");
            await expect(page.getByRole("dialog")).toBeVisible();
            await expect(roles).toHaveValue(/Tree Item/);
            await expect(roles).toHaveAttribute("aria-expanded", "false");
            await page.getByRole("button", { name: language === "en" ? "Apply" : "应用", exact: true }).click();
            await expect(page.getByLabel("Catalog JSON")).toContainText('"role":"treeitem"');
            await expect(page.getByLabel("Catalog JSON")).not.toContainText("legacy-role");
            await page
                .getByRole("button", { name: language === "en" ? "Add element" : "添加元素", exact: true })
                .click();
            await expect(
                page.getByRole("combobox", { name: language === "en" ? "Locator" : "定位方式", exact: true }),
            ).toHaveCount(1);
            await expect(page.getByRole("button", { name: /Move row|Drag to reorder|上移|下移|拖动排序/ })).toHaveCount(
                0,
            );
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        });
    }

    test("catalog element table edits the selected server row and preserves cancelled changes", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        await serveFormPages(page);
        await page.goto("/tests/interaction-fixture.html?catalog-form&many-elements");
        const table = page.getByRole("table", { name: "Elements", exact: true });
        await expect(table.getByRole("row")).toHaveCount(11);
        await expect(table.getByRole("columnheader")).toHaveText([
            "#",
            "Element key",
            "Locator",
            "Locator value",
            "Parent scope",
            "Record key",
            "Exact",
            "",
        ]);
        await page.getByRole("button", { name: "3", exact: true }).click();
        const row = table.getByRole("row").filter({ has: page.getByRole("cell", { name: "element_26", exact: true }) });
        const edit = row.getByRole("button", { name: "Edit element", exact: true });
        await edit.click();
        const editor = page.getByRole("dialog", { name: "Edit element", exact: true });
        await expect(editor).toHaveClass(/vq-sheet/);
        await expect(editor).toHaveCSS("width", "425px");
        await page.getByRole("textbox", { name: "CSS", exact: true }).fill("#cancelled");
        await page.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(edit).toBeFocused();
        await expect(row.getByRole("cell", { name: "#element-26", exact: true })).toBeVisible();
        await row.getByRole("button", { name: "Edit element", exact: true }).click();
        await page.getByRole("textbox", { name: "Element key", exact: true }).fill("element_1");
        await page.getByRole("button", { name: "Apply", exact: true }).click();
        await expect(page.getByRole("alert")).toHaveText("Element key already exists.");
        const keyInput = editor.getByRole("textbox", { name: "Element key", exact: true });
        await expect(keyInput).toBeFocused();
        await expect(keyInput).toHaveAttribute("aria-invalid", "true");
        await keyInput.fill("element_26");
        await expect(editor.getByRole("alert")).toHaveCount(0);
        await expect(keyInput).not.toHaveAttribute("aria-invalid", "true");
        await page.getByRole("textbox", { name: "CSS", exact: true }).fill("#updated-26");
        await page.getByRole("button", { name: "Apply", exact: true }).click();
        await expect(row.getByRole("cell", { name: "#updated-26", exact: true })).toBeVisible();
        await expect(table.getByRole("cell", { name: "#element-27", exact: true })).toBeVisible();
        const nextQuery = page.waitForRequest(
            (request) => request.method() === "GET" && new URL(request.url()).searchParams.get("q") === "updated-26",
        );
        await page.getByRole("searchbox", { name: "Search elements" }).fill("updated-26");
        await nextQuery;
        await expect(table.getByRole("row")).toHaveCount(2);
        await expect(row.getByRole("cell", { name: "#updated-26", exact: true })).toBeVisible();
        await row.getByRole("button", { name: "Remove element", exact: true }).click();
        const confirmation = page.getByRole("dialog", { name: "Remove element", exact: true });
        await expect(confirmation).toHaveClass(/vq-workspace-dialog/);
        await expect(confirmation.getByRole("button", { name: "Close", exact: true })).toBeVisible();
        await expect(confirmation.locator(".vq-workspace-form-actions").getByRole("button")).toHaveText([
            "Cancel",
            "Remove element",
        ]);
        await expect(confirmation).toContainText("Remove this element from the draft?");
        await expect(confirmation.locator("code")).toHaveText("element_26");
        await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(row.getByRole("cell", { name: "#updated-26", exact: true })).toBeVisible();
        await row.getByRole("button", { name: "Remove element", exact: true }).click();
        await confirmation.getByRole("button", { name: "Remove element", exact: true }).click();
        await expect(table.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
        const add = page.getByRole("button", { name: "Add element", exact: true });
        await add.click();
        const creation = page.getByRole("dialog", { name: "Add element", exact: true });
        await expect(creation).toHaveClass(/vq-sheet/);
        await expect(creation).toHaveCSS("width", "425px");
        await creation.getByRole("textbox", { name: "Element key", exact: true }).fill("cancelled_element");
        await page.keyboard.press("Escape");
        await expect(add).toBeFocused();
        await add.click();
        await expect(creation.getByRole("textbox", { name: "Element key", exact: true })).not.toHaveValue(
            "cancelled_element",
        );
        await page.getByRole("textbox", { name: "Element key", exact: true }).fill("new_element");
        await page.getByRole("textbox", { name: "VeriQ-ID", exact: true }).fill("search");
        await page.getByRole("button", { name: "Apply", exact: true }).click();
        await expect(table.getByRole("cell", { name: "new_element", exact: true })).toBeVisible();
        await expect(table.getByRole("columnheader", { name: "Actions", exact: true })).toHaveText("");
        await expect(table.locator(".vq-table-row-actions").first()).toHaveCSS(
            "justify-content",
            /^(?:flex|flow)-end$/u,
        );
    });

    test("catalog locator filters share the dataset toolbar and reset with see all", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        await serveFormPages(page);
        await page.goto("/tests/interaction-fixture.html?catalog-form&many-elements");
        const section = page.locator(".vq-catalog-elements");
        await expect(section).toHaveCSS("border-top-width", "0px");
        await expect(page.getByRole("button", { name: "Add element", exact: true })).toHaveText("Elements");
        await expect(page.getByRole("button", { name: "Add element", exact: true })).toHaveClass(/vq-btn-primary/);
        await expect(page.locator(".vq-data-table-controls > button")).toHaveText([
            "Filter",
            "All",
            "Sort",
            "Download",
            "Elements",
        ]);
        await page.getByRole("searchbox", { name: "Search elements" }).fill("element_2");
        await expect(page.getByRole("cell", { name: "element_27", exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Filter", exact: true }).click();
        await page.getByRole("menuitem", { name: "Locator", exact: true }).click();
        const query = page.waitForRequest((request) => new URL(request.url()).searchParams.get("rowType") === "xpath");
        await page.getByRole("menuitemradio", { name: "XPath", exact: true }).click();
        await query;
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await expect(page.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
        await page.getByRole("button", { name: "All", exact: true }).click();
        await expect(page.getByRole("searchbox", { name: "Search elements" })).toHaveValue("");
        await expect(page.getByRole("cell", { name: "element_1", exact: true })).toBeVisible();
    });

    test("readonly catalog elements retain backend browsing with disabled mutations", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        await serveFormPages(page);
        await page.goto("/tests/interaction-fixture.html?catalog-form&many-elements&readonly");
        await expect(page.getByRole("button", { name: "Add element", exact: true })).toBeDisabled();
        await page.getByRole("button", { name: "3", exact: true }).click();
        await expect(page.getByRole("cell", { name: "element_26", exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "Edit element", exact: true }).first()).toBeDisabled();
        await expect(page.getByRole("button", { name: "Remove element", exact: true }).first()).toBeDisabled();
        await expect(page.getByRole("searchbox", { name: "Search elements" })).toBeEnabled();
    });

    test("element catalog queries pages on the server and highlights invalid creation fields", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        const queries: URLSearchParams[] = [];
        await page.route("**/api/v1/**", async (route) => {
            const url = new URL(route.request().url());
            queries.push(url.searchParams);
            await route.fulfill({
                json: {
                    items: [
                        {
                            id: "catalog",
                            key: "checkout",
                            name: "Checkout catalog",
                            kind: "ELEMENT_CATALOG",
                            status: "DRAFT",
                        },
                    ],
                    total: 26,
                    totalPages: Math.ceil(26 / Number(url.searchParams.get("size"))),
                    page: Number(url.searchParams.get("page")),
                    size: Number(url.searchParams.get("size")),
                },
            });
        });
        await page.goto("/tests/interaction-fixture.html?resource-directory&element-catalog");
        await page.getByRole("searchbox").fill("checkout");
        await expect.poll(() => queries.at(-1)?.get("q")).toBe("checkout");
        expect(queries.at(-1)?.get("page")).toBe("1");
        expect(queries.at(-1)?.get("size")).toBe("10");
        expect(queries.at(-1)?.get("kind")).toBe("ELEMENT_CATALOG");
        await page.getByRole("button", { name: "2", exact: true }).click();
        await expect.poll(() => queries.at(-1)?.get("page")).toBe("2");
        await page.getByRole("button", { name: "Filter", exact: true }).press("Enter");
        await page.getByRole("menuitem", { name: "Status", exact: true }).press("ArrowRight");
        await page.getByRole("menuitemradio", { name: "Published", exact: true }).click();
        await expect.poll(() => queries.at(-1)?.get("status")).toBe("PUBLISHED");
        expect(queries.at(-1)?.get("page")).toBe("1");
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await page.getByRole("combobox", { name: "Rows per page" }).click();
        await page.getByRole("option", { name: "20", exact: true }).click();
        await expect.poll(() => queries.at(-1)?.get("size")).toBe("20");
        await page.getByRole("button", { name: "All", exact: true }).click();
        await expect.poll(() => queries.at(-1)?.get("q")).toBeNull();
        expect(queries.at(-1)?.get("status")).toBeNull();
        expect(queries.at(-1)?.get("size")).toBe("20");
        expect(queries.every((query) => !query.has("cursor") && !query.has("limit"))).toBe(true);
        await page.getByRole("button", { name: "New element catalog" }).click();
        const dialog = page.getByRole("dialog", { name: "New element catalog" });
        await expect(dialog.getByRole("textbox")).toHaveCount(2);
        const create = dialog.getByRole("button", { name: "Create resource", exact: true });
        const name = dialog.getByRole("textbox", { name: "Name", exact: true });
        await create.click();
        await expect(name).toBeFocused();
        await expect(name).toHaveAttribute("aria-invalid", "true");
        await name.fill("Checkout");
        await expect(name).not.toHaveAttribute("aria-invalid", "true");
        await create.click();
        const key = dialog.getByRole("textbox", { name: "Key", exact: true });
        await expect(key).toHaveAttribute("aria-invalid", "true");
        await expect(page.getByRole("dialog")).toHaveCount(1);
        await expect(key).toBeFocused();
        await key.fill("cart");
        await expect(key).not.toHaveAttribute("aria-invalid", "true");
        await expect(dialog.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Checkout");
    });

    for (const kind of ["ELEMENT_CATALOG", "DATASET", "FIXTURE"] as const)
        test(`standalone ${kind} retains edits and uses one dialog for save compile and publish`, async ({ page }) => {
            const dataset = kind === "DATASET";
            const fixture = kind === "FIXTURE";
            await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
            const ws = "00000000-0000-4000-8000-000000000001";
            const id = "00000000-0000-4000-8000-000000000002";
            const base = `/api/v1/workspaces/${ws}`;
            const resourcePath = `${base}/resources/${id}`;
            const user = { id: "owner", email: "owner@example.test", displayName: "Owner", systemAdmin: false };
            const workspace = { id: ws, key: "catalog", name: "Catalog workspace", role: "OWNER", archived: false };
            const resource = {
                id,
                workspaceId: ws,
                key: "catalog",
                name: dataset ? "Report data" : "Reports·Export 20",
                kind,
                status: "DRAFT",
                latestVersionId: null,
            };
            const content = {
                kind,
                document: fixture
                    ? {
                          schemaVersion: "1.0",
                          prepare: { method: "POST", path: "/prepare" },
                          query: { method: "GET", path: "/query" },
                          cleanup: { method: "DELETE", path: "/cleanup" },
                          ttlSeconds: 600,
                          inputSchema: { type: "object" },
                          outputSchema: { type: "object" },
                      }
                    : dataset
                      ? {
                            schemaVersion: "2.0",
                            shape: "TABLE",
                            fields: { name: { type: "string", required: true, nullable: false } },
                            source: { kind: "STATIC", rows: [{ key: "row_1", values: { name: "button.submit" } }] },
                        }
                      : {
                            schemaVersion: "1.0",
                            elements: [{ key: "submit", locator: { by: "css", value: "button.submit" } }],
                        },
            };
            const revision = { resourceId: id, revision: 1, documentHash: "a".repeat(64), content };
            const proof = {
                id: "receipt",
                workspaceId: ws,
                resourceId: id,
                jobId: "job",
                revision: 1,
                sourceHash: "b".repeat(64),
                engineVersion: "engine",
            };
            const responses: Record<string, unknown> = {
                "/api/v1/setup": { initialized: true },
                "/api/v1/me": identityFixture(user),
                "/api/v1/account/preferences": { language: "en", sorts: {} },
                "/api/v1/workspaces": {
                    items: [{ ...workspace, workspaceId: workspace.id }],
                    page: 1,
                    size: 25,
                    total: 1,
                    totalPages: 1,
                },
                "/api/v1/notifications": { items: [], unreadCount: 0 },
                [base]: { ...workspace, workspaceId: workspace.id },
                [resourcePath]: resource,
                [resourcePath + "/draft"]: revision,
                [base + "/jobs/failed-job"]: {
                    id: "failed-job",
                    state: "FINISHED",
                    outcome: "ERROR",
                    diagnostics: [
                        {
                            code: "DUPLICATE_KEY",
                            path: "/rows/1",
                            pathStatus: "EXACT",
                            message: "Use a unique key.",
                        },
                    ],
                },
            };
            const releases: (() => void)[] = [];
            const holds = Array.from({ length: 4 }, () => new Promise<void>((resolve) => releases.push(resolve)));
            const calls = [0, 0, 0];
            let validationRequests = 0;
            let receiptReads = 0;
            const errors: string[] = [];
            page.on("pageerror", (error) => errors.push(error.message));
            await page.route("**/api/v1/**", async (route) => {
                const path = new URL(route.request().url()).pathname;
                const method = route.request().method();
                const reply = (data: unknown) => route.fulfill({ json: data });
                if (path === resourcePath + "/draft" && method === "PUT") {
                    calls[0]++;
                    const document = route.request().postDataJSON().content.document;
                    expect(
                        fixture
                            ? document.prepare.path
                            : dataset
                              ? document.source.rows[0].values.name
                              : document.elements[0].locator.value,
                    ).toBe(fixture ? "/edited" : "button.edited");
                    await holds[0];
                    return route.fulfill({ status: 503, json: { code: "SAVE_REJECTED", message: "Save failed" } });
                }
                if (path === resourcePath + "/validation-preview") {
                    calls[1]++;
                    await holds[1];
                    return reply({
                        revision: 1,
                        resourceId: id,
                        candidateVersionId: "version",
                        documentHash: revision.documentHash,
                        sourceHash: proof.sourceHash,
                        engineVersion: proof.engineVersion,
                    });
                }
                if (path === resourcePath + "/validate") {
                    validationRequests++;
                    const failed = validationRequests === 3;
                    if (failed) return reply({ id: "failed-job", state: "QUEUED" });
                    const jobId = "job-" + validationRequests;
                    const jobPath = base + "/jobs/" + jobId;
                    responses[jobPath] = { id: jobId, state: "FINISHED", outcome: "PASSED" };
                    responses[jobPath + "/validation-receipt"] = {
                        ...proof,
                        jobId,
                        id: "receipt-" + validationRequests,
                    };
                    return reply({ id: jobId, state: "QUEUED" });
                }
                if (path.endsWith("/validation-receipt") && ++receiptReads === 1) {
                    await holds[3];
                    return route.abort("failed");
                }
                if (path === resourcePath + "/publish") {
                    calls[2]++;
                    expect(route.request().postDataJSON()).toEqual({
                        revision: 1,
                        validationReceiptId: "receipt-" + validationRequests,
                    });
                    await holds[2];
                    if (calls[2] === 2)
                        return reply({ id: "version", workspaceId: ws, resourceId: id, sha256: revision.documentHash });
                    return route.fulfill({
                        status: 503,
                        json: { code: "PUBLISH_REJECTED", message: "Publish failed" },
                    });
                }
                if (path in responses) return reply(responses[path]);
                if (path.endsWith("/versions") || path.endsWith("/dependents"))
                    return reply({ items: [], page: 1, size: 25, total: 0, totalPages: 0 });
                return route.abort();
            });
            await serveFormPages(page);
            const folder = fixture ? "fixtures" : dataset ? "datasets" : "element-catalogs";
            await page.goto(`/resources/${folder}/${id}?workspaceId=${ws}`);
            const heading = page.getByRole("heading", {
                name: resource.name,
                level: 1,
                exact: true,
            });
            await expect(heading).toHaveClass(/vq-visually-hidden/);
            await expect(heading).not.toBeFocused();
            await expect(page.locator(".vq-resource-editor > [role=tablist]:first-child")).toBeVisible();
            await expect(page.getByText("Draft revision 1", { exact: true })).toHaveCount(0);
            await expect(page.getByRole("button", { name: "Compile and validate" })).toHaveCount(0);
            const panel = page.getByRole("tabpanel", {
                name: fixture ? "Content (Form)" : dataset ? "Data (Form)" : "Elements (Form)",
            });
            const table = panel.locator(fixture ? ".vq-case-settings-fields" : ".vq-data-table");
            const prepare = panel.getByRole("textbox", { name: "Prepare path", exact: true });
            const download = table.getByRole("button", { name: "Download", exact: true });
            const add = table.getByRole("button", { name: dataset ? "Add row" : "Add element", exact: true });
            const save = panel.getByRole("button", { name: "Save draft", exact: true });
            const publish = page.getByRole("button", { name: "Publish version", exact: true });
            if (!fixture) {
                await expect(add).toBeVisible();
                await expectAddIcon(add);
                if (dataset) await expectAddIcon(panel.getByRole("button", { name: "Add field", exact: true }));
                const [left, right] = await Promise.all([download.boundingBox(), add.boundingBox()]);
                if (!left || !right) throw new Error("Missing table actions");
                expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
                expect(Math.abs(left.y - right.y)).toBeLessThan(1);
            }
            const [tableBox, saveBox, publishBox] = await Promise.all(
                [table, save, publish].map((node) => node.boundingBox()),
            );
            if (!tableBox || !saveBox || !publishBox) throw new Error("Missing draft actions");
            expect(saveBox.y).toBeGreaterThanOrEqual(tableBox.y + tableBox.height);
            expect(Math.abs(saveBox.y - publishBox.y)).toBeLessThan(1);
            expect(publishBox.x).toBeGreaterThan(saveBox.x + saveBox.width);
            expect(Math.abs(tableBox.x + tableBox.width - publishBox.x - publishBox.width)).toBeLessThan(2);
            await page.locator(".vq-content-inner").screenshot({ path: test.info().outputPath(kind + ".png") });
            if (fixture) await prepare.fill("/edited");
            else if (dataset) {
                await page.getByRole("textbox", { name: "name", exact: true }).fill("button.edited");
            } else {
                await page.getByRole("button", { name: "Edit element", exact: true }).click();
                const css = page.getByRole("textbox", { name: "CSS", exact: true });
                await expect(css).toHaveValue("button.submit");
                await css.fill("");
                await page.getByRole("button", { name: "Apply", exact: true }).click();
                await expect(css).toHaveAttribute("aria-invalid", "true");
                expect(calls[0]).toBe(0);
                await expect(css).toHaveValue("");
                await css.fill("button.edited");
                await page.getByRole("button", { name: "Apply", exact: true }).click();
            }
            const feedback = page.getByRole("dialog");
            await page.getByRole("button", { name: "Save draft", exact: true }).click();
            await expect(feedback).toHaveAttribute("data-result", "pending");
            await expect(feedback).toContainText("Saving draft");
            const saveDialog = await feedback.elementHandle();
            await expect.poll(() => calls[0]).toBe(1);
            releases[0]();
            await expect(feedback).toHaveAttribute("data-result", "failure");
            await expect(feedback).toContainText("SAVE_REJECTED");
            expect(await saveDialog?.evaluate((node) => node.isConnected)).toBe(true);
            await feedback.getByRole("button", { name: "OK", exact: true }).click();
            await publish.click();
            await expect(feedback).toHaveAttribute("data-result", "failure");
            await expect(feedback).toContainText("Unsaved changes");
            expect(calls).toEqual([1, 0, 0]);
            await feedback.getByRole("button", { name: "OK", exact: true }).click();
            if (fixture) {
                await expect(prepare).toHaveValue("/edited");
                await prepare.fill("/prepare");
            } else if (dataset) {
                const value = page.getByRole("textbox", { name: "name", exact: true });
                await expect(value).toHaveValue("button.edited");
                await value.fill("button.submit");
            } else {
                await expect(page.getByRole("cell", { name: "button.edited", exact: true })).toBeVisible();
                await page.getByRole("button", { name: "Edit element", exact: true }).click();
                await page.getByRole("textbox", { name: "CSS", exact: true }).fill("button.submit");
                await page.getByRole("button", { name: "Apply", exact: true }).click();
            }
            await publish.click();
            await expect(feedback).toHaveAttribute("data-result", "pending");
            await expect(feedback).toContainText("Submitting compilation");
            const compileDialog = await feedback.elementHandle();
            await expect.poll(() => calls[1]).toBe(1);
            releases[1]();
            const message = feedback.locator(".vq-operation-message");
            await expect(message).toHaveText("Checking the compilation validation receipt…");
            await expect(message).toHaveCSS("text-align", "center");
            releases[3]();
            await expect(feedback).toHaveAttribute("data-result", "failure");
            expect(calls[2]).toBe(0);
            expect(await compileDialog?.evaluate((node) => node.isConnected)).toBe(true);
            await expect(feedback).not.toContainText(proof.sourceHash);
            await feedback.getByRole("button", { name: "OK", exact: true }).click();
            await publish.click();
            await expect(feedback).toHaveAttribute("data-result", "pending");
            await expect(feedback).toContainText("Publishing version");
            const publishDialog = await feedback.elementHandle();
            await expect.poll(() => calls[2]).toBe(1);
            releases[2]();
            await expect(feedback).toHaveAttribute("data-result", "failure");
            await expect(feedback).toContainText("PUBLISH_REJECTED");
            expect(await publishDialog?.evaluate((node) => node.isConnected)).toBe(true);
            await feedback.getByRole("button", { name: "OK", exact: true }).click();
            if (fixture) await expect(prepare).toHaveValue("/prepare");
            else if (dataset)
                await expect(page.getByRole("textbox", { name: "name", exact: true })).toHaveValue("button.submit");
            else await expect(page.getByRole("cell", { name: "button.submit", exact: true })).toBeVisible();
            expect(calls).toEqual([1, 3, 1]);
            await publish.click();
            await expect(feedback).toHaveAttribute("data-result", "failure");
            await expect(message).toHaveText("Compilation validation failed");
            await expect(message).toHaveCSS("text-align", "center");
            await expect(feedback.getByRole("list", { name: "Compiler diagnostics" })).toContainText("DUPLICATE_KEY");
            await expect(feedback).not.toContainText("No successful validation receipt");
            await feedback.getByRole("button", { name: "OK", exact: true }).click();
            expect(calls[2]).toBe(1);
            await page
                .getByRole("tab", { name: fixture ? "Content (JSON)" : dataset ? "Data (JSON)" : "Elements (JSON)" })
                .click();
            await expect(heading).toBeVisible();
            await expect(page.getByRole("button", { name: "Compile and validate" })).toHaveCount(0);
            await publish.click();
            await expect(feedback).toHaveAttribute("data-result", "success");
            await expect(feedback).toContainText("Version published");
            expect(validationRequests).toBe(4);
            expect(calls[2]).toBe(2);
            expect(errors).toEqual([]);
        });

    test("catalog breadcrumb restores search status size and page after a detail refresh", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        const ws = "00000000-0000-4000-8000-000000000001";
        const base = `/api/v1/workspaces/${ws}`;
        const user = { id: "owner", email: "owner@example.test", displayName: "Owner", systemAdmin: false };
        const workspace = { id: ws, key: "catalog", name: "Catalog workspace", role: "OWNER", archived: false };
        const resources = Array.from({ length: 12 }, (_, index) => ({
            id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, "0")}`,
            workspaceId: ws,
            key: `catalog-${String(index + 1).padStart(2, "0")}`,
            name: `Catalog ${index + 1}`,
            kind: "ELEMENT_CATALOG",
            status: "DRAFT",
            latestVersionId: null,
        }));
        const content = {
            kind: "ELEMENT_CATALOG",
            document: {
                schemaVersion: "1.0",
                elements: [{ key: "submit", locator: { by: "css", value: "button.submit" } }],
            },
        };
        const responses: Record<string, unknown> = {
            "/api/v1/setup": { initialized: true },
            "/api/v1/me": identityFixture(user),
            "/api/v1/workspaces": {
                items: [{ ...workspace, workspaceId: workspace.id }],
                page: 1,
                size: 25,
                total: 1,
                totalPages: 1,
            },
            "/api/v1/notifications": { items: [], unreadCount: 0 },
            [base]: { ...workspace, workspaceId: workspace.id },
        };
        const queries: URLSearchParams[] = [];
        await page.route("**/api/v1/**", async (route) => {
            const url = new URL(route.request().url());
            const path = url.pathname;
            const reply = (data: unknown) => route.fulfill({ json: data });
            if (path in responses) return reply(responses[path]);
            if (path === base + "/resources") {
                queries.push(url.searchParams);
                const number = Number(url.searchParams.get("page"));
                const size = Number(url.searchParams.get("size"));
                return reply({
                    page: number,
                    size,
                    total: resources.length,
                    totalPages: Math.ceil(resources.length / size),
                    items: resources.slice((number - 1) * size, number * size),
                });
            }
            const resource = resources.find((item) => path === `${base}/resources/${item.id}`);
            if (resource) return reply(resource);
            if (path.endsWith("/draft")) return reply({ revision: 1, documentHash: "a".repeat(64), content });
            if (path.endsWith("/versions") || path.endsWith("/dependents"))
                return reply({ items: [], page: 1, size: 25, total: 0, totalPages: 0 });
            return route.abort();
        });
        await serveFormPages(page);
        await page.goto("/resources/element-catalogs");
        const search = page.getByRole("searchbox", { name: "Search name or key", exact: true });
        await search.fill("Catalog");
        await page.getByRole("button", { name: "Filter", exact: true }).click();
        await page.getByRole("menuitem", { name: "Status", exact: true }).press("ArrowRight");
        await page.getByRole("menuitemradio", { name: "Draft", exact: true }).click();
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await page.getByRole("combobox", { name: "Rows per page" }).click();
        await page.getByRole("option", { name: "5", exact: true }).click();
        await page.getByRole("button", { name: "2", exact: true }).click();
        await page.getByRole("link", { name: "Manage Catalog 6 (catalog-06)", exact: true }).click();
        await expect(page.getByRole("heading", { name: "Catalog 6", exact: true })).toBeVisible();
        await page.reload();
        await expect(page.getByRole("cell", { name: "button.submit", exact: true })).toBeVisible();
        await page
            .getByRole("navigation", { name: "Breadcrumb" })
            .getByRole("link", { name: "Element catalogs", exact: true })
            .click();
        await expect(page).toHaveURL(/\/resources\/element-catalogs$/);
        await expect(page.getByRole("searchbox", { name: "Search name or key", exact: true })).toHaveValue("Catalog");
        await expect(page.getByRole("combobox", { name: "Rows per page" })).toHaveText("5▾");
        await expect(page.getByRole("button", { name: "2", exact: true })).toHaveAttribute("aria-current", "page");
        await expect(page.getByRole("cell", { name: "Catalog 6", exact: true })).toBeVisible();
        await expect(page.getByRole("cell", { name: "Catalog 1", exact: true })).toHaveCount(0);
        const restoredQuery = queries.at(-1);
        if (!restoredQuery) throw new Error("Expected a restored catalog page request");
        expect(Object.fromEntries(restoredQuery)).toMatchObject({
            page: "2",
            size: "5",
            q: "Catalog",
            status: "DRAFT",
        });
    });

    for (const language of ["en", "zh"] as const) {
        test(`element catalog creates a standalone page and refreshes in ${language}`, async ({ page }) => {
            await page.setViewportSize({ width: 1280, height: 800 });
            await page.addInitScript((language) => localStorage.setItem("veriq.language", language), language);
            const ws = "00000000-0000-4000-8000-000000000001";
            const id = "00000000-0000-4000-8000-000000000002";
            const base = `/api/v1/workspaces/${ws}`;
            const stamp = "2026-01-01T00:00:00Z";
            const user = {
                id: "00000000-0000-4000-8000-000000000003",
                username: "owner",
                email: "owner@example.test",
                displayName: "Owner",
                systemRole: "USER",
                status: "ACTIVE",
                createdAt: stamp,
            };
            const workspace = {
                workspaceId: ws,
                name: "Catalog workspace",
                key: "catalog-workspace",
                role: "OWNER",
                archived: false,
                createdAt: stamp,
            };
            const content = {
                kind: "ELEMENT_CATALOG",
                document: {
                    schemaVersion: "1.0",
                    elements: [{ key: "submit", locator: { by: "css", value: "button.submit" } }],
                },
            };
            const resource = {
                id,
                workspaceId: ws,
                key: "CHECKOUT.CATALOG",
                name: language === "zh" ? "报表 · 报表导出页面元素 20" : "Checkout catalog",
                kind: "ELEMENT_CATALOG",
                status: "DRAFT",
                createdAt: stamp,
                updatedAt: stamp,
                latestVersionId: null,
            };
            const responses: Record<string, unknown> = {
                "/api/v1/setup": { initialized: true },
                "/api/v1/me": identityFixture(user),
                "/api/v1/account/preferences": { language, sorts: {} },
                "/api/v1/workspaces": {
                    items: [workspace],
                    page: 1,
                    size: 25,
                    total: 1,
                    totalPages: 1,
                },
                [base]: workspace,
                "/api/v1/notifications": { items: [], unreadCount: 0 },
                [base + "/resources/" + id]: resource,
                [base + "/resources/" + id + "/draft"]: {
                    resourceId: id,
                    revision: 1,
                    documentHash: "a".repeat(64),
                    content,
                    updatedAt: stamp,
                },
            };
            const draftWrites: unknown[] = [];
            let created = false;
            let fail = true;
            let writes = 0;
            const draftReads: string[] = [];
            const referenceQueries: URLSearchParams[] = [];
            const resourceUpdates: unknown[] = [];
            await page.route("**/api/v1/**", async (route) => {
                const request = route.request();
                const url = new URL(request.url());
                const path = url.pathname;
                const reply = (data: unknown) => route.fulfill({ json: data });
                if (path === base + "/resources/" + id && request.method() === "PATCH") {
                    const update = request.postDataJSON();
                    resourceUpdates.push(update);
                    Object.assign(resource, { status: update.archived ? "ARCHIVED" : "DRAFT" });
                    return reply(resource);
                }
                if (path.endsWith("/dependents")) {
                    referenceQueries.push(url.searchParams);
                    const n = Number(url.searchParams.get("page") ?? 1);
                    const empty = url.searchParams.get("q") === "missing";
                    return reply({
                        items: empty
                            ? []
                            : [
                                  {
                                      ...resource,
                                      id: `ref-${n}`,
                                      key: `ref-${n}`,
                                      name: `Reference ${n}`,
                                      kind: "CASE",
                                      status: "PUBLISHED",
                                  },
                              ],
                        page: n,
                        size: 25,
                        total: empty ? 0 : 26,
                        totalPages: empty ? 0 : 2,
                    });
                }
                if (path === base + "/resources") {
                    if (request.method() === "POST") {
                        writes++;
                        expect(request.postDataJSON()).toMatchObject({
                            kind: "ELEMENT_CATALOG",
                            key: resource.key,
                            name: resource.name,
                        });
                        if (fail)
                            return route.fulfill({
                                status: 409,
                                json: { code: "CONFLICT", message: "Catalog key already exists" },
                            });
                        created = true;
                        return reply(resource);
                    }
                    return reply({
                        items: created ? [resource] : [],
                        total: created ? 1 : 0,
                        totalPages: created ? 1 : 0,
                        page: 1,
                        size: 25,
                    });
                }
                if (path.endsWith("/draft") && route.request().method() === "PUT") {
                    const next = route.request().postDataJSON().content;
                    draftWrites.push(next);
                    responses[path] = {
                        resourceId: id,
                        revision: 2,
                        documentHash: "b".repeat(64),
                        content: next,
                        updatedAt: stamp,
                    };
                    return reply(responses[path]);
                }
                if (path.endsWith("/draft")) draftReads.push(path);
                if (path in responses) return reply(responses[path]);
                if (path.endsWith("/versions") || path.endsWith("/dependents"))
                    return reply({ items: [], page: 1, size: 25, total: 0, totalPages: 0 });
                return route.abort();
            });
            await serveFormPages(page);
            await page.goto("/resources/element-catalogs");
            await page
                .getByRole("button", { name: language === "en" ? "New element catalog" : "新建元素目录" })
                .click();
            const creation = page.getByRole("dialog", {
                name: language === "en" ? "New element catalog" : "新建元素目录",
            });
            await creation
                .getByRole("textbox", { name: language === "en" ? "Name" : "名称", exact: true })
                .fill(resource.name);
            await creation
                .getByRole("textbox", { name: language === "en" ? "Key" : "标识", exact: true })
                .fill(resource.key.toLowerCase());
            await creation
                .getByRole("button", { name: language === "en" ? "Create resource" : "创建资源", exact: true })
                .click();
            const feedback = page.getByRole("dialog").last();
            await expect(feedback).toContainText("CONFLICT");
            await feedback.getByRole("button").last().click();
            await expect(
                creation.getByRole("textbox", { name: language === "en" ? "Name" : "名称", exact: true }),
            ).toHaveValue(resource.name);
            fail = false;
            await creation
                .getByRole("button", { name: language === "en" ? "Create resource" : "创建资源", exact: true })
                .click();
            await expect(page.getByRole("dialog").last()).toContainText(
                language === "en" ? "Resource created" : "资源已创建",
            );
            await page.getByRole("dialog").last().getByRole("button").last().click();
            await expect(page).toHaveURL(`/resources/element-catalogs/${id}?workspaceId=${ws}`);
            await expect(page.getByRole("heading", { name: resource.name, level: 1 })).toBeVisible();
            await expect(page.getByRole("dialog")).toHaveCount(0);
            await expect(page.getByRole("cell", { name: "button.submit", exact: true })).toBeVisible();
            const editorTabs = page.getByRole("tablist", {
                name: language === "en" ? "Element catalog editor" : "元素目录编辑器",
            });
            const visualTab = editorTabs.getByRole("tab", {
                name: language === "en" ? "Elements (Form)" : "元素（表单）",
                exact: true,
            });
            const jsonTab = editorTabs.getByRole("tab", {
                name: language === "en" ? "Elements (JSON)" : "元素（JSON）",
                exact: true,
            });
            await expect(page.getByRole("heading", { name: resource.name, level: 1 })).toHaveClass(
                /vq-visually-hidden/,
            );
            await expect(editorTabs.getByRole("tab")).toHaveCount(4);
            const versionsTab = editorTabs.getByRole("tab", {
                name: language === "en" ? "Versions" : "版本",
                exact: true,
            });
            const settingsTab = editorTabs.getByRole("tab", {
                name: language === "en" ? "Settings & references" : "设置与引用",
                exact: true,
            });
            const rename = page.getByRole("textbox", { name: language === "en" ? "Name" : "名称", exact: true });
            const css = page.getByRole("textbox", { name: "CSS", exact: true });
            const versionHeading = page.getByRole("tab", {
                name: language === "en" ? "Immutable versions and diff" : "不可变版本与差异",
                exact: true,
            });
            await expect(rename).not.toBeVisible();
            await expect(versionHeading).not.toBeVisible();
            await page
                .getByRole("button", { name: language === "en" ? "Edit element" : "编辑元素", exact: true })
                .click();
            await css.fill("button.unsaved");
            await page.getByRole("button", { name: language === "en" ? "Apply" : "应用", exact: true }).click();
            await versionsTab.click();
            await expect(versionHeading).toBeVisible();
            await expect(css).not.toBeVisible();
            await expect(rename).not.toBeVisible();
            await settingsTab.click();
            await expect(rename).toHaveValue(resource.name);
            const renameButton = page.getByRole("button", {
                name: language === "en" ? "Rename" : "更新名称",
                exact: true,
            });
            const archiveButton = page.getByRole("button", {
                name: language === "en" ? "Archive" : "归档",
                exact: true,
            });
            const settingsBounds = await Promise.all(
                [rename, renameButton, archiveButton].map((locator) => locator.boundingBox()),
            );
            expect(
                Math.max(...settingsBounds.map((bounds) => requirePresent(bounds).y)) -
                    Math.min(...settingsBounds.map((bounds) => requirePresent(bounds).y)),
            ).toBeLessThan(4);
            await rename.fill("   ");
            await renameButton.click();
            await expect(rename).toHaveAttribute("aria-invalid", "true");
            expect(resourceUpdates).toEqual([]);
            await rename.fill(resource.name);
            await expect(rename).not.toHaveAttribute("aria-invalid", "true");
            await archiveButton.click();
            const archiveDialog = page.getByRole("dialog", {
                name: language === "en" ? "Archive" : "归档",
                exact: true,
            });
            await expect(archiveDialog).toBeVisible();
            expect(resourceUpdates).toEqual([]);
            await archiveDialog
                .getByRole("button", { name: language === "en" ? "Cancel" : "取消", exact: true })
                .click();
            await expect(archiveDialog).toHaveCount(0);
            expect(resourceUpdates).toEqual([]);
            await page
                .getByRole("tab", { name: language === "en" ? "Reference impact" : "引用影响", exact: true })
                .click();
            const impactTable = page.getByRole("table", {
                name: language === "en" ? "Reference impact" : "引用影响",
                exact: true,
            });
            await expect(impactTable.getByRole("columnheader")).toHaveText(
                language === "en" ? ["#", "Name", "Key", "Kind", "Status"] : ["#", "名称", "标识", "类型", "状态"],
            );
            await expect(impactTable.getByRole("cell", { name: "Reference 1", exact: true })).toBeVisible();
            await expect(impactTable.getByText("ref-1", { exact: true })).toHaveCSS("font-family", /monospace/);
            await page
                .getByRole("navigation", { name: language === "en" ? "Reference impact" : "引用影响", exact: true })
                .getByRole("button", { name: "2", exact: true })
                .click();
            await expect(impactTable.getByRole("cell", { name: "Reference 2", exact: true })).toBeVisible();
            const referenceSearch = page.getByRole("searchbox", {
                name: language === "en" ? "Search references" : "搜索引用资源",
                exact: true,
            });
            await referenceSearch.fill("missing");
            await expect
                .poll(() => referenceQueries.some((query) => query.get("q") === "missing" && query.get("page") === "1"))
                .toBe(true);
            await expect(impactTable).toContainText(language === "en" ? "No data" : "暂无数据");
            await expect(impactTable.locator("tbody td[colspan]")).toHaveCSS("text-align", "center");
            await page
                .getByRole("tabpanel")
                .getByRole("button", { name: language === "en" ? "All" : "查看全部", exact: true })
                .click();
            await expect(impactTable.getByRole("cell", { name: "Reference 1", exact: true })).toBeVisible();
            await expect(versionHeading).not.toBeVisible();
            await expect(
                page.getByRole("tab", {
                    name: language === "en" ? "Reference impact" : "引用影响",
                    exact: true,
                }),
            ).toHaveAttribute("aria-selected", "true");
            await visualTab.click();
            await expect(page.getByRole("cell", { name: "button.unsaved", exact: true })).toBeVisible();
            await expect(visualTab).toHaveAttribute("aria-selected", "true");
            await expect(visualTab).toHaveCSS("border-bottom-style", "solid");
            await expect(visualTab).toHaveCSS("border-bottom-width", "2px");
            await visualTab.focus();
            await visualTab.press("ArrowRight");
            await expect(jsonTab).toBeFocused();
            await expect(visualTab).toHaveAttribute("aria-selected", "true");
            await jsonTab.press("Enter");
            await expect(jsonTab).toHaveAttribute("aria-selected", "true");
            await expect(page.getByRole("tabpanel")).toHaveCount(1);
            const source = page.getByRole("textbox", {
                name: language === "en" ? "JSON source" : "JSON 源码",
                exact: true,
            });
            await expect(source).toBeVisible({ timeout: 30000 });
            await page.locator(".vq-monaco .view-lines").click();
            await page.keyboard.press("ControlOrMeta+End");
            await page.keyboard.insertText(" ");
            const pendingJson = page.getByRole("alert").filter({
                hasText: language === "en" ? "Unapplied JSON changes" : "JSON 有尚未应用的更改",
            });
            await expect(pendingJson).toBeVisible();
            await versionsTab.click();
            await expect(pendingJson).not.toBeVisible();
            await jsonTab.click();
            await expect(pendingJson).toBeVisible();
            await page
                .getByRole("button", {
                    name: language === "en" ? "Discard JSON changes" : "放弃 JSON 更改",
                    exact: true,
                })
                .click();
            await page.getByRole("dialog").getByRole("button").last().click();
            await visualTab.click();
            await expect(page.getByRole("cell", { name: "button.unsaved", exact: true })).toBeVisible();
            await page
                .getByRole("button", {
                    name: language === "en" ? "Save draft" : "保存草稿",
                    exact: true,
                })
                .click();
            await expect(page.getByRole("dialog")).toContainText(language === "en" ? "Saved" : "已保存");
            await page.getByRole("dialog").getByRole("button").last().click();
            await expect(
                page.getByText(language === "en" ? "Draft revision 2" : "草稿修订 2", { exact: true }),
            ).toHaveCount(0);
            expect(draftWrites).toEqual([
                {
                    ...content,
                    document: {
                        ...content.document,
                        elements: [{ key: "submit", locator: { by: "css", value: "button.unsaved" } }],
                    },
                },
            ]);
            const breadcrumb = page.getByRole("navigation", { name: language === "en" ? "Breadcrumb" : "面包屑" });
            await expect(breadcrumb.locator('[aria-current="page"]')).toHaveText(
                language === "en" ? "Element catalog details" : "元素目录详情",
            );
            await page.reload();
            await expect(page.getByRole("cell", { name: "button.unsaved", exact: true })).toBeVisible();
            expect(draftReads.length).toBeGreaterThan(0);
            expect(writes).toBe(2);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            await page.screenshot({ path: test.info().outputPath(`element-catalog-${language}.png`), fullPage: true });
            const back = breadcrumb.getByRole("link", {
                name: language === "en" ? "Element catalogs" : "元素目录",
                exact: true,
            });
            await settingsTab.click();
            await archiveButton.click();
            await archiveDialog
                .getByRole("button", { name: language === "en" ? "Archive" : "归档", exact: true })
                .click();
            await expect.poll(() => resourceUpdates).toEqual([{ name: resource.name, archived: true }]);
            await expect(page.getByRole("dialog")).toContainText(language === "en" ? "Resource archived" : "已归档");
            await page.getByRole("dialog").getByRole("button").last().click();
            await expect(rename).toBeDisabled();
            await page.getByRole("button", { name: language === "en" ? "Restore" : "恢复", exact: true }).click();
            await page
                .getByRole("dialog", { name: language === "en" ? "Restore" : "恢复", exact: true })
                .getByRole("button", { name: language === "en" ? "Restore" : "恢复", exact: true })
                .click();
            await expect
                .poll(() => resourceUpdates)
                .toEqual([
                    { name: resource.name, archived: true },
                    { name: resource.name, archived: false },
                ]);
            await expect(page.getByRole("dialog")).toContainText(language === "en" ? "Resource restored" : "已恢复");
            await page.getByRole("dialog").getByRole("button").last().click();
            await expect(rename).toBeEnabled();
            await back.click();
            await expect(page).toHaveURL("/resources/element-catalogs");
            await expect(page.getByRole("link", { name: resource.name })).toBeVisible();
            await page.screenshot({
                path: test.info().outputPath(`element-catalog-list-${language}.png`),
                fullPage: true,
            });
            await page.getByRole("link", { name: resource.name }).click();
            await expect(page.getByRole("cell", { name: "button.unsaved", exact: true })).toBeVisible();
            if (language === "en") workspace.role = "VIEWER";
            else resource.status = "ARCHIVED";
            await page.reload();
            await expect(
                page.getByRole("button", { name: language === "en" ? "Edit element" : "编辑元素", exact: true }),
            ).toBeDisabled();
            await expect(
                page.getByRole("button", {
                    name: language === "en" ? "Save draft" : "保存草稿",
                    exact: true,
                }),
            ).toBeDisabled();
            await jsonTab.click();
            await expect(
                page.getByRole("button", {
                    name: language === "en" ? "Apply JSON" : "应用 JSON",
                    exact: true,
                }),
            ).toBeDisabled();
            await settingsTab.click();
            await expect(rename).toBeDisabled();
            expect(draftWrites).toHaveLength(1);
        });
    }
});

/**
 * * Two types of standalone details must isolate the cache for the same resource identifier; when the client
 * * switches to the wrong-type route, the old editor must not mount while waiting for metadata and read failure.
 */
test.describe("resource detail cache isolation", () => {
    test.use({ actionTimeout: 15000 });
    for (const originalKind of ["ELEMENT_CATALOG", "DATASET"] as const) {
        test(`${originalKind} cache cannot render on the other detail route`, async ({ page }) => {
            test.setTimeout(60000);
            await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
            const ws = "00000000-0000-4000-8000-000000000001";
            const id = "00000000-0000-4000-8000-000000000002";
            const base = `/api/v1/workspaces/${ws}`;
            const stamp = "2026-01-01T00:00:00Z";
            const user = { id: "owner", email: "owner@example.test", displayName: "Owner", systemAdmin: false };
            const workspace = {
                id: ws,
                key: "cache",
                name: "Cache workspace",
                role: "OWNER",
                archived: false,
                createdAt: stamp,
            };
            const resource = {
                id,
                workspaceId: ws,
                key: "original",
                name: "Original resource",
                kind: originalKind,
                status: "DRAFT",
                latestVersionId: null,
            };
            const content = {
                kind: originalKind,
                document:
                    originalKind === "ELEMENT_CATALOG"
                        ? {
                              schemaVersion: "1.0",
                              elements: [{ key: "submit", locator: { by: "css", value: "button" } }],
                          }
                        : {
                              schemaVersion: "2.0",
                              shape: "TABLE",
                              fields: { title: { type: "string", required: true, nullable: false } },
                              source: { kind: "STATIC", rows: [{ key: "one", values: { title: "First" } }] },
                          },
            };
            const responses: Record<string, unknown> = {
                "/api/v1/setup": { initialized: true },
                "/api/v1/me": identityFixture(user),
                "/api/v1/account/preferences": { language: "en", sorts: {} },
                "/api/v1/workspaces": {
                    items: [{ ...workspace, workspaceId: workspace.id }],
                    page: 1,
                    size: 25,
                    total: 1,
                    totalPages: 1,
                },
                "/api/v1/notifications": { items: [], unreadCount: 0 },
                [base]: { ...workspace, workspaceId: workspace.id },
            };
            let wrongRoute = false;
            let release: () => void = () => {};
            const heldHeader = new Promise<void>((resolve) => {
                release = resolve;
            });
            let heldReads = 0;
            let draftReads = 0;
            await page.route("**/api/v1/**", async (route) => {
                const path = new URL(route.request().url()).pathname;
                const reply = (data: unknown) => route.fulfill({ json: data });
                if (path in responses) return reply(responses[path]);
                if (path === base + "/resources/" + id) {
                    if (wrongRoute) {
                        heldReads++;
                        await heldHeader;
                    }
                    return reply(resource);
                }
                if (path.endsWith("/draft")) {
                    draftReads++;
                    return reply({
                        resourceId: id,
                        revision: 1,
                        content,
                        documentHash: "a".repeat(64),
                        updatedAt: stamp,
                    });
                }
                if (path === base + "/resources")
                    return reply({ items: [resource], page: 1, size: 25, total: 1, totalPages: 1 });
                if (path.endsWith("/versions") || path.endsWith("/dependents"))
                    return reply({ items: [], page: 1, size: 25, total: 0, totalPages: 0 });
                return route.abort();
            });
            const originalList = originalKind === "ELEMENT_CATALOG" ? "element-catalogs" : "datasets";
            const wrongList = originalKind === "ELEMENT_CATALOG" ? "datasets" : "element-catalogs";
            await serveFormPages(page);
            await page.goto(`/resources/${originalList}/${id}?workspaceId=${ws}`);
            const main = page.getByRole("main");
            await expect(main.getByRole("button", { name: "Save draft", exact: true })).toBeVisible();
            const validReads = draftReads;
            wrongRoute = true;
            await page.evaluate((url) => {
                history.pushState({}, "", url);
                dispatchEvent(new PopStateEvent("popstate"));
            }, `/resources/${wrongList}/${id}?workspaceId=${ws}`);
            try {
                await expect.poll(() => heldReads).toBeGreaterThan(0);
                await expect(main.getByRole("button", { name: "Save draft", exact: true })).toHaveCount(0);
                await expect(main.getByRole("heading", { name: resource.name, level: 1 })).toHaveCount(0);
            } finally {
                release();
            }
            await expect(main.getByRole("alert")).toContainText(
                originalKind === "ELEMENT_CATALOG" ? "Dataset not found." : "Element catalog not found.",
                { timeout: 15000 },
            );
            await expect(main.getByRole("button", { name: "Save draft", exact: true })).toHaveCount(0);
            expect(draftReads).toBe(validReads);
        });
    }
});

/**
 * Preflight accepts the file before either temporary query returns. Recovery must refresh only the failed
 * source and keep the existing draft intact until both pages have been read and the user confirms.
 */
for (const order of [
    ["DATASET_ROWS"],
    ["IMPORT_MAPPING"],
    ["DATASET_ROWS", "IMPORT_MAPPING"],
    ["IMPORT_MAPPING", "DATASET_ROWS"],
] as const) {
    test(`import preview retries independently in order ${order.join(" then ")}`, async ({ page }) => {
        await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).press("Enter");
        const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
        const draft = drawer.getByRole("table", { name: "Dataset rows", exact: true });
        const key = draft.getByRole("textbox", { name: "Row key", exact: true });
        const originalKey = await key.inputValue();
        const preview = drawer.getByRole("table", { name: "Import preview", exact: true });
        const apply = drawer.getByRole("button", { name: "Apply import", exact: true });
        const input = drawer.getByRole("textbox", { name: "Import text", exact: true });
        const csv = "key,name\nfrom_csv,Imported";
        const requests = { DATASET_ROWS: 0, IMPORT_MAPPING: 0 };
        const failures = new Set<string>(order);
        const release = { DATASET_ROWS: Promise.withResolvers<void>(), IMPORT_MAPPING: Promise.withResolvers<void>() };
        let preflights = 0;
        page.on("request", (request) => {
            if (request.url().endsWith("/table-queries/import-preview")) preflights++;
        });
        const registration = "**/workspaces/synthetic-dataset/table-queries";
        await page.route(registration, async (route) => {
            const { kind, rows } = route.request().postDataJSON();
            if (kind !== "IMPORT_MAPPING" && !(kind === "DATASET_ROWS" && rows[0]?.value.row.key === "from_csv"))
                return route.fallback();
            const source = kind as keyof typeof requests;
            requests[source]++;
            if (failures.delete(source))
                return route.fulfill({ status: 503, json: { code: "PREVIEW_INTERRUPTED", message: source } });
            if (requests[source] === 2) await release[source].promise;
            return route.fallback();
        });
        const row = preview.getByRole("cell", { name: "from_csv", exact: true });
        const column = preview.getByRole("columnheader", { name: "name (String)", exact: true });
        const buttons = {
            DATASET_ROWS: drawer.getByRole("button", { name: "Retry row preview" }),
            IMPORT_MAPPING: drawer.getByRole("button", { name: "Retry column mappings" }),
        };
        try {
            await input.fill(csv);
            for (const source of order) await expect(buttons[source]).toBeVisible();
            await expect(apply).toBeDisabled();
            if (order.length === 1) await expect(order[0] === "DATASET_ROWS" ? column : row).toBeVisible();
            const expected = { DATASET_ROWS: 1, IMPORT_MAPPING: 1 };
            for (const source of order) {
                const search = drawer.getByRole("combobox", {
                    name: source === "DATASET_ROWS" ? "Search row keys" : "Search column mappings",
                });
                await buttons[source].press("Enter");
                expected[source]++;
                await expect.poll(() => requests).toEqual(expected);
                await expect(search).toBeFocused();
                await expect(apply).toBeDisabled();
                await expect(key).toHaveValue(originalKey);
                release[source].resolve();
                await expect(source === "DATASET_ROWS" ? row : column).toBeVisible();
                await expect(buttons[source]).toBeHidden();
                await expect(search).toBeFocused();
                await expect(input).toHaveValue(csv);
            }
            await expect(preview.getByRole("cell", { name: "Imported", exact: true })).toBeVisible();
            await expect(apply).toBeEnabled();
            expect(preflights).toBe(1);
            expect(requests).toEqual(expected);
            // Applying the preview creates a different DATASET_ROWS context for the editable draft.
            await page.unroute(registration);
            await apply.press("Enter");
            await expect(key).toHaveValue("from_csv");
            await expect(draft.getByRole("textbox", { name: "name", exact: true })).toHaveValue("Imported");
            await expect(preview).toBeHidden();
            await expect(apply).toBeDisabled();
        } finally {
            release.DATASET_ROWS.resolve();
            release.IMPORT_MAPPING.resolve();
        }
    });
}

test("the narrow Web fallback scrolls the document and preserves the dialog opener on resize", async ({ page }) => {
    await consoleFixture(page, "en");
    await page.goto("/resources/cases");
    const create = page.getByRole("button", { name: /^(Create|New) (test )?case$/i });
    await expect(create).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 1024, height: 800 });
    const layout = () => page.evaluate(() => [document.documentElement.scrollWidth, window.scrollX]);
    await expect.poll(layout).toEqual([1280, 0]);
    await page.mouse.move(30, 20);
    await page.mouse.wheel(600, 0);
    await expect.poll(layout).toEqual([1280, 256]);
    await expect(create).toBeInViewport({ ratio: 1 });
    await create.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(create).toBeFocused();
    await expect.poll(layout).toEqual([1280, 0]);
});

for (const dimension of ["row", "column"] as const) {
    test(`failed import ${dimension} page restores the requested page and preserves the whole candidate`, async ({
        page,
    }) => {
        await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
        const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
        const input = drawer.getByRole("textbox", { name: "Import text", exact: true });
        const apply = drawer.getByRole("button", { name: "Apply import", exact: true });
        const preview = drawer.getByRole("table", { name: "Import preview", exact: true });
        const draft = drawer.getByRole("table", { name: "Dataset rows", exact: true });
        const rowPage = dimension === "row";
        const names = Array.from({ length: rowPage ? 1 : 11 }, (_, i) => "field_" + i);
        const contents = [
            ["key", ...names],
            ...Array.from({ length: rowPage ? 11 : 1 }, (_, i) => [
                "row_" + i,
                ...names.map((name) => "value_" + i + "_" + name),
            ]),
        ]
            .map((values) => values.join(","))
            .join("\n");
        await input.fill(contents);
        await expect(preview.getByRole("cell", { name: "value_0_field_0", exact: true })).toBeVisible();
        await expect(apply).toBeEnabled();
        const reads: string[] = [];
        await page.route("**/workspaces/synthetic-dataset/table-queries/*?*", async (route) => {
            const url = new URL(route.request().url());
            if (route.request().method() !== "GET" || url.searchParams.get("page") !== "2") return route.fallback();
            expect(url.searchParams.get("size")).toBe("10");
            reads.push(url.pathname);
            if (reads.length === 1)
                return route.fulfill({ status: 410, json: { code: "TABLE_QUERY_EXPIRED", message: "Expired" } });
            return route.fallback();
        });
        const pagination = drawer.getByRole("navigation", {
            name: rowPage ? "Import preview" : "Import column pagination",
            exact: true,
        });
        await pagination.getByRole("button", { name: "2", exact: true }).press("Enter");
        const retry = drawer.getByRole("button", { name: rowPage ? "Retry row preview" : "Retry column mappings" });
        await expect(retry).toBeVisible();
        await expect(apply).toBeDisabled();
        await expect(input).toHaveValue(contents);
        await retry.press("Enter");
        const lastValue = rowPage ? "value_10_field_0" : "value_0_field_10";
        await expect(preview.getByRole("cell", { name: lastValue, exact: true })).toBeVisible();
        await expect(preview.getByRole("cell", { name: "value_0_field_0", exact: true })).toHaveCount(0);
        await expect(
            drawer.getByRole("combobox", { name: rowPage ? "Search row keys" : "Search column mappings" }),
        ).toBeFocused();
        expect(reads).toHaveLength(2);
        expect(new Set(reads).size).toBe(2);
        await expect(apply).toBeEnabled();
        await apply.press("Enter");
        await expect(draft.getByRole("textbox", { name: "field_0", exact: true }).first()).toHaveValue(
            "value_0_field_0",
        );
        if (rowPage)
            await drawer
                .getByRole("navigation", { name: "Dataset row pagination" })
                .getByRole("button", { name: "2", exact: true })
                .click();
        await expect(draft.getByRole("textbox", { name: rowPage ? "field_0" : "field_10", exact: true })).toHaveValue(
            lastValue,
        );
    });
}

for (const language of ["en", "zh"] as const) {
    test(`catalog role shows the full value on hover and keyboard focus in ${language}`, async ({ page }) => {
        await page.addInitScript((value) => localStorage.setItem("veriq.language", value), language);
        await serveFormPages(page);
        await page.goto("/tests/interaction-fixture.html?catalog-form&legacy-role");
        await page.getByRole("button", { name: language === "en" ? "Edit element" : "编辑元素", exact: true }).click();
        const role = page.getByRole("combobox", { name: "ARIA role", exact: true });
        await expect(role).toHaveValue(/legacy-role/);
        const original = await role.inputValue();
        const hint = page.getByRole("tooltip").filter({ hasText: original });
        await expect(role).not.toHaveAttribute("title", /.+/);
        await role.hover();
        await expect(hint).toHaveText(original);
        await page.mouse.move(0, 0);
        await expect(hint).toHaveCount(0);
        await role.focus();
        await expect(hint).toHaveText(original);
        await role.press("Enter");
        await expect(role).toHaveAttribute("aria-expanded", "true");
        await expect(hint).toHaveCount(0);
        await role.fill("Link");
        const label = language === "en" ? "Link" : "Link — 链接";
        const option = page.getByRole("option", { name: label, exact: true });
        await option.locator("span").first().hover();
        await expect(page.locator(".vq-tooltip").filter({ hasText: label })).toBeVisible();
        await option.click();
        await expect(role).toHaveValue(label);
        await page.mouse.move(0, 0);
        await role.press("Tab");
        await page.keyboard.press("Shift+Tab");
        await expect(role).toBeFocused();
        await expect(page.getByRole("tooltip")).toHaveText(label);
        await expect(role).toHaveAccessibleDescription(
            language === "en" ? /Choose the element’s role/ : /选择元素在无障碍树中的角色/,
        );
        await role.press("Enter");
        await expect(page.getByRole("listbox")).toBeVisible();
        await role.press("Escape");
        await expect(role).toBeFocused();
        await expect(role).toHaveValue(label);
        await expect(page.getByRole("dialog")).toBeVisible();
    });
}

test.describe("catalog role input", () => {
    test.use({ hasTouch: true });

    test("catalog role retry preserves the search and keyboard selection", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        await serveFormPages(page);
        let reject = true;
        const searches: URLSearchParams[] = [];
        const loading = Promise.withResolvers<void>();
        await page.route("**/table-queries/**", async (route) => {
            const query = new URL(route.request().url()).searchParams;
            if (query.get("q") !== "Link") return route.fallback();
            searches.push(query);
            await loading.promise;
            return reject
                ? route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Try again" } })
                : route.fallback();
        });
        await page.goto("/tests/interaction-fixture.html?catalog-form&legacy-role");
        await page.getByRole("button", { name: "Edit element", exact: true }).click();
        const role = page.getByRole("combobox", { name: "ARIA role", exact: true });
        await expect(role).toHaveValue(/legacy-role/);
        try {
            await role.fill("Link");
            await expect.poll(() => searches.length).toBeGreaterThan(0);
            await expect(page.locator(".vq-aria-role-popup").getByRole("status")).toBeVisible();
        } finally {
            loading.resolve();
        }
        const retry = page.getByRole("button", { name: "Retry", exact: true });
        await expect(retry).toBeVisible();
        for (const retrySearch of [() => role.press("Enter"), () => retry.tap()]) {
            const initial = searches.length;
            await retrySearch();
            await expect.poll(() => searches.length).toBeGreaterThan(initial);
            await expect(retry).toBeEnabled();
            await expect(role).toBeFocused();
            await expect(role).toHaveValue("Link");
            await expect(role).toHaveAttribute("aria-expanded", "true");
        }
        const before = searches.length;
        reject = false;
        await retry.click();
        await expect.poll(() => searches.length).toBeGreaterThan(before);
        expect(searches.at(-1)?.get("page")).toBe("1");
        expect(searches.at(-1)?.get("size")).toBe("100");
        await expect(role).toBeFocused();
        await expect(role).toHaveValue("Link");
        await expect(page.getByRole("option", { name: "Link", exact: true })).toBeVisible();
        await role.press("ArrowDown");
        await role.press("Enter");
        await expect(role).toHaveValue("Link");
        await expect(role).toHaveAttribute("aria-expanded", "false");
        await expect(page.getByRole("dialog")).toBeVisible();
        await expect(role).toHaveAccessibleDescription(/Choose the element’s role/);
    });
});

import { expect, test } from "../../support/interactive-test";
import { strToU8, zipSync } from "fflate";
import { inspect } from "./inspect";

test("archive file names stay aligned when switching the preview", async ({ page }) => {
    await page.goto("/component-preview#VQ-C201");
    const files = { "execution.log": strToU8("ready"), "summary.json": strToU8("{}"), "notes.txt": strToU8("notes") };
    await page
        .locator("input[type=file]")
        .first()
        .setInputFiles({
            name: "downloads.zip",
            mimeType: "application/zip",
            buffer: Buffer.from(zipSync(files)),
        });
    await page
        .getByRole("button", { name: /^(Attachment preview|附件预览)$/i })
        .last()
        .click();
    const dialog = page.getByRole("dialog", { name: "downloads.zip" });
    const list = dialog.getByRole("navigation", { name: /^(Archive contents|压缩包内容)$/ });
    // Opening the viewer and reading the archive directory are separate asynchronous steps.
    await expect(list).toBeVisible({ timeout: 20000 });
    const rows = list.getByRole("button");
    await expect(rows).toHaveText(Object.keys(files));
    await list.evaluate(async (element) => {
        await element.ownerDocument.fonts.ready;
    });
    for (const index of [0, 1]) {
        if (index) await rows.nth(index).click();
        await expect(rows.nth(index)).toHaveAttribute("aria-current", "true");
        const starts = await rows.evaluateAll((buttons) =>
            buttons.map((button) => {
                const range = document.createRange();
                range.selectNodeContents(button);
                return range.getBoundingClientRect().left;
            }),
        );
        expect(Math.max(...starts) - Math.min(...starts)).toBeLessThanOrEqual(1);
        expect(await list.evaluate((nav) => nav.scrollWidth - nav.clientWidth)).toBe(0);
    }
});

test("shared controls · four localized themes", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1760 });
    await page.addInitScript(() => {
        localStorage.setItem("veriq.language", "zh");
        localStorage.setItem("veriq.theme", "light");
    });
    await page.goto("/component-preview#VQ-C022");
    for (const id of ["VQ-C022", "VQ-C030", "VQ-C012", "VQ-C033", "VQ-C006"]) {
        await page.evaluate((id) => {
            location.hash = id;
        }, id);
        const matrix = page.locator(".vq-preview-matrix");
        await expect(matrix.locator(".vq-preview-tile")).toHaveCount(4);
        for (const lang of ["zh", "en"]) {
            for (const mode of ["light", "dark"]) {
                const tile = matrix.locator('[data-locale="' + lang + '"][data-mode="' + mode + '"]');
                const body = lang === "zh" && mode === "light" ? tile : tile.frameLocator("iframe");
                const demo = body.locator('[data-number="' + id + '"]:visible');
                await expect(demo).toBeVisible({ timeout: 15000 });
                await demo.evaluate(async (el) => {
                    await el.ownerDocument.fonts.ready;
                });
                if (id === "VQ-C006") {
                    const color = mode === "dark" ? "rgb(152, 162, 179)" : "rgb(102, 112, 133)";
                    const headings = demo.locator("thead th, .vq-sort-header");
                    await expect(demo.locator(".vq-sort-header").first()).toBeVisible();
                    const colors = await headings.evaluateAll((nodes) =>
                        nodes.map((node) => getComputedStyle(node).color),
                    );
                    expect(new Set(colors)).toEqual(new Set([color]));
                }
            }
        }
        await page.mouse.move(1, 1);
        await expect(matrix).toHaveScreenshot(id + ".png", {
            animations: "disabled",
            caret: "hide",
            maxDiffPixelRatio: 0.001,
        });
    }
});

test("drawer keeps the viewport edge and releases focus and width", async ({ page }) => {
    await page.goto("/component-preview#VQ-C005");
    const trigger = page.locator('.vq-preview-demo[data-number="VQ-C005"]:visible button').first();
    for (const width of [1280, 1919, 1920]) {
        await page.setViewportSize({ width, height: 850 });
        await expect(trigger).toBeVisible();
        const main = page.locator("main");
        const original = await main.evaluate((el) => el.clientWidth);
        await trigger.press("Enter");
        const drawer = page.locator(".vq-sheet");
        await expect(drawer).toBeVisible();
        await expect(drawer).toHaveCSS("width", "425px");
        await expect.poll(() => drawer.evaluate((el) => el.getBoundingClientRect().right)).toBe(width);
        expect((await inspect(page, false)).issues).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(drawer).toBeHidden();
        await expect(trigger).toBeFocused();
        await expect.poll(() => main.evaluate((el) => el.clientWidth)).toBe(original);
    }
});

test("select keeps its insets, keyboard selection and focus", async ({ page }) => {
    await page.goto("/component-preview#VQ-C012");
    const trigger = page.locator('.vq-preview-demo[data-number="VQ-C012"]:visible .vq-select-trigger');
    await expect(trigger).toHaveCSS("height", "36px");
    await expect(trigger).toHaveCSS("padding-left", "12px");
    await trigger.press("Enter");
    const last = page.getByRole("option").last();
    await expect(last).toBeVisible();
    const value = await last.innerText();
    await expect(last).toHaveCSS("padding-inline-start", "6px");
    await expect(last).toHaveCSS("padding-inline-end", "6px");
    await page.keyboard.press("End");
    await expect(last).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(trigger.locator("span").first()).toHaveText(value);
    await expect(trigger).toBeFocused();
});

test("the scanner distinguishes regressions from intentional scroll areas and compact controls", async ({ page }) => {
    await page.setContent(
        `
    <style>main,.table-scroll{width:420px}.table-scroll{overflow:auto}` +
            ` table{width:800px}th{width:90px} td,th,button{font-size:12px}</style>
    <main><div class="table-scroll"><table data-vq-table>
      <thead><tr><th class="vq-table-row-number">#</th><th>Name</th></tr></thead>
      <tbody><tr><td>1</td><td><time datetime="2026-12-22T00:00:00Z">12/22/26</time></td></tr></tbody>
    </table></div><button class="vq-btn" data-vq-icon-only aria-label="Close">×</button>
    <div class="vq-preview-body"><span role="status">Loading…</span></div></main>`,
    );
    const report = await inspect(page, false);
    expect(report.issues).toEqual(
        expect.arrayContaining([
            expect.stringMatching(/^column-width=/),
            expect.stringMatching(/^time-format/),
            expect.stringMatching(/^loading-text/),
        ]),
    );
    expect(report.issues.join(" ")).not.toMatch(/surface-overflow|control-height/);
    await page.locator(".table-scroll").evaluate((el) => (el.style.overflow = "visible"));
    expect((await inspect(page, false)).issues).toContain("surface-overflow main");
});

test("the scanner catches obscured columns, displaced state text and wrapped search controls", async ({ page }) => {
    await page.setContent(`
        <style>
            .table-scroll,.vq-data-table-toolbar { width: 425px; overflow: auto }
            table { width: 900px; border-spacing: 0; table-layout: fixed }
            th,td { text-align: center; color: rgb(102,112,133) }
            th:first-child { position: sticky; left: 0; width: 360px }
            th:last-child { position: sticky; right: 0; width: 90px }
        </style>
        <div class="vq-data-table"><div class="vq-data-table-toolbar">
            <div class="vq-data-table-size">10</div>
            <div class="vq-data-table-controls"><div class="vq-user-search">Search</div></div>
        </div></div>
        <div class="table-scroll"><table data-vq-table>
            <thead><tr><th>Name</th><th>Details</th><th>Actions</th></tr></thead>
            <tbody><tr><td class="vq-table-empty" colspan="3">No data</td></tr></tbody>
        </table></div>
    `);
    const rules = async () => (await inspect(page, false)).issues.map((entry) => entry.split(" ")[0]).sort();
    expect(await rules()).toEqual(["pinned-overlap", "search-wrap", "state-offset"]);
    await page.addStyleTag({
        content: `
            .vq-data-table-toolbar { display: flex }
            th:first-child { width: 160px }
            td { padding: 0 }
            td span { display: block; position: sticky; left: 0; width: 425px }
        `,
    });
    await page.locator("td").evaluate((cell) => {
        const label = document.createElement("span");
        label.textContent = cell.textContent;
        cell.replaceChildren(label);
    });
    await page.locator(".table-scroll").evaluate((area) => (area.scrollLeft = area.scrollWidth));
    expect(await rules()).toEqual([]);
});

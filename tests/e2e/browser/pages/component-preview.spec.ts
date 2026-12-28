import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { definitions } from "../../../../apps/web/src/app/component-preview/definitions";
import { tableDownload } from "../support/table-download";
import { expectTabContentGap } from "../support/console-controls";
import { resizeDrawer } from "../support/resize-drawer";
import { expect, test, type Page } from "../../support/interactive-test";

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        if (location.protocol === "about:") return;
        if (!localStorage.getItem("veriq.language")) localStorage.setItem("veriq.language", "en");
        if (!localStorage.getItem("veriq.theme")) localStorage.setItem("veriq.theme", "light");
    });
});

// The parent controls can receive input while the other three documents
// are still booting. Check the active example in each document before use.
async function expectMatrixReady(page: Page, number: string) {
    const example = page.locator(`#${number}`);
    await expect
        .poll(
            () =>
                example.locator(".vq-preview-tile").evaluateAll(
                    (tiles) =>
                        tiles.length === 4 &&
                        new Set(
                            tiles.map((tile) =>
                                [tile.getAttribute("data-locale"), tile.getAttribute("data-mode")].join("-"),
                            ),
                        ).size === 4 &&
                        tiles.every((tile) => {
                            const frame = tile.querySelector("iframe");
                            const doc = frame ? frame.contentDocument : document;
                            if (!doc?.documentElement) return false;
                            const number = Number(tile.closest("section[id]")?.id.slice(4));
                            return (
                                doc.documentElement.lang.startsWith(tile.getAttribute("data-locale") ?? "") &&
                                doc.documentElement.dataset.theme === tile.getAttribute("data-mode") &&
                                !!(frame ? doc : tile).querySelector(".vq-preview-demo:not([hidden]) > *") &&
                                (number < 72 ||
                                    number > 194 ||
                                    !!(frame ? doc : tile)
                                        .querySelector(".vq-preview-demo:not([hidden]) .vq-library-sample")
                                        ?.shadowRoot?.querySelector(".library > *")) &&
                                (frame ? doc : tile)
                                    .querySelector(".vq-preview-demo:not([hidden])")
                                    ?.getAttribute("data-number") === tile.closest("section[id]")?.id
                            );
                        }),
                ),
            { timeout: 30_000, message: "Waiting for all four previews of " + number },
        )
        .toBe(true);
}

async function selectSection(page: Page, id: string) {
    const link = page.locator(`.vq-preview-nav .vq-nav-sub[href$="#${id}"]`);
    const parent = page
        .locator(".vq-preview-nav .vq-nav-group")
        .filter({ has: page.locator(`[href$="#${id}"]`) })
        .getByRole("button");
    await expect(parent).toBeVisible();
    if ((await parent.getAttribute("aria-expanded")) === "false") await parent.click();
    await link.click();
    await expect(link).toHaveAttribute("aria-current", "location");
}

test("the component index uses sidebar links, keyboard variant tabs and stable numbered links", async ({ page }) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/component-preview");
    const nav = page.getByRole("navigation", { name: "Preview sections" });
    await expect(nav.getByRole("heading")).toHaveText(["Browser", "Desktop"]);
    await expect(nav.getByRole("link")).toHaveText(["Dialogs", "Confirmation", "Drawers"]);
    await expect(nav.locator('[aria-expanded="true"]')).toHaveCount(1);
    const header = page.getByRole("banner");
    await expect(header.getByRole("button", { name: "English", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(header.getByRole("button", { name: "中文", exact: true })).toHaveAttribute("aria-pressed", "false");
    await expect(header.locator('button use[href$="#locale-zh"]')).toBeVisible();
    await expect(header.locator('button use[href$="#locale-en"]')).toBeVisible();

    await expect(page.getByRole("tablist", { name: "Component categories" })).toHaveCount(0);
    const dialogs = nav.getByRole("link", { name: "Dialogs", exact: true });
    await dialogs.focus();
    await dialogs.press("Tab");
    const confirmation = nav.getByRole("link", { name: "Confirmation", exact: true });
    await expect(confirmation).toBeFocused();
    await expect(dialogs).toHaveAttribute("aria-current", "location");
    await confirmation.press("Enter");
    await expect(confirmation).toHaveAttribute("aria-current", "location");
    await expect(page.getByRole("main").getByRole("tablist")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Remove example", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Form dialog", exact: true })).toBeHidden();

    await selectSection(page, "tables");
    const secondary = page.getByRole("tablist", { name: "Table types" });
    await expect(secondary).toHaveAttribute("aria-orientation", "horizontal");
    await expect(secondary.getByRole("tab")).toHaveText(["Simple table", "Details table", "Searchable table"]);
    const simple = secondary.getByRole("tab", { name: "Simple table", exact: true });
    await expect(simple).toHaveAttribute("aria-selected", "true");
    await simple.focus();
    await simple.press("ArrowRight");
    const details = secondary.getByRole("tab", { name: "Details table", exact: true });
    await expect(details).toBeFocused();
    await details.press("Space");
    const numbered = page.getByRole("link", { name: "VQ-C007", exact: true });
    await expect(numbered).toHaveAttribute("href", /#VQ-C007$/u);
    await numbered.click();
    await expect(page.getByText("Copied", { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("VQ-C007");
    await page.reload();
    await expect(details).toHaveAttribute("aria-selected", "true");
    await header.getByRole("button", { name: "中文", exact: true }).click();
    await expect(numbered).toBeVisible();
    await expect(page.getByRole("tab", { name: "详情表格", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("text areas fit their configured rows across languages, themes and validation states", async ({ page }) => {
    await page.goto("/component-preview#VQ-C031");
    await expectMatrixReady(page, "VQ-C031");
    const states = page.locator(".vq-preview-states").getByRole("button");
    await expect(states).toHaveCount(4);
    for (const state of await states.all()) {
        await state.click();
        await expect(state).toHaveAttribute("aria-pressed", "true");
        const samples = [page, ...[0, 1, 2].map((index) => page.frameLocator(".vq-preview-tile iframe").nth(index))];
        for (const sample of samples) {
            const note = sample.locator('[data-number="VQ-C031"] textarea');
            await expect(note).toHaveCSS("resize", "vertical");
            const rows = await note.evaluate((field: HTMLTextAreaElement) => {
                const style = getComputedStyle(field);
                return (
                    (field.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) /
                    parseFloat(style.lineHeight)
                );
            });
            expect(rows).toBeCloseTo(3, 1);
        }
    }
});

async function restrictPreviewReads(page: Page, baseURL: string) {
    const origin = new URL(baseURL).origin;
    const blocked: string[] = [];
    await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.origin === origin && !url.pathname.startsWith("/api/")) return route.continue();
        blocked.push(url.pathname);
        return route.abort();
    });
    return blocked;
}

test("the expanded reasoning panel localizes all three steps after a keyboard toggle", async ({ page, baseURL }) => {
    const blocked = await restrictPreviewReads(page, requirePresent(baseURL));
    await page.goto("/component-preview#VQ-C121");
    await expectMatrixReady(page, "VQ-C121");
    for (const sample of [page, ...[0, 1, 2].map((i) => page.frameLocator("iframe[data-preview]").nth(i))]) {
        const panel = sample.locator('[data-number="VQ-C121"] [data-slot="reasoning-panel"]');
        const toggle = panel.getByRole("button");
        const zh = (await sample.locator("html").getAttribute("lang"))?.startsWith("zh");
        if ((await toggle.getAttribute("aria-expanded")) === "true") await toggle.press("Enter");
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        await toggle.press("Enter");
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        const steps = panel.getByRole("listitem");
        await expect(steps).toHaveCount(3);
        await expect(steps.nth(1)).toContainText(zh ? "按会话 ID 保存草稿" : "Draft state already flows");
        await expect(toggle).toBeFocused();
    }
    expect(blocked).toEqual([]);
});

test("terminal samples copy localized output without ANSI codes or prompt commands", async ({ page, baseURL }) => {
    const blocked = await restrictPreviewReads(page, requirePresent(baseURL));
    await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
                async writeText(value: string) {
                    document.documentElement.dataset.terminalCopy = value;
                },
            },
        });
    });
    for (const id of ["VQ-C150", "VQ-C151"]) {
        await page.goto(`/component-preview#${id}`);
        await expectMatrixReady(page, id);
        for (const sample of [page, ...[0, 1, 2].map((i) => page.frameLocator("iframe[data-preview]").nth(i))]) {
            const html = sample.locator("html");
            const zh = (await html.getAttribute("lang"))?.startsWith("zh");
            const terminal = sample.locator(`[data-number="${id}"] [data-slot="terminal-block"]`);
            const failed = id === "VQ-C151";
            await expect(terminal).toHaveAttribute("data-state", failed ? "failed" : "done");
            await expect(terminal).toContainText(failed ? "pnpm build" : "pnpm vitest run composer");
            const rows = terminal.locator("div[id] > div");
            await expect(rows).toHaveCount(failed ? 3 : 5);
            const output = (await rows.allInnerTexts()).join("\n");
            expect(output).not.toContain("pnpm");
            expect(output).not.toContain("\u001b");
            if (failed) {
                expect(output).toContain(zh ? "错误，./runtime 缺少导出" : "Error: missing export from ./runtime");
            } else {
                expect(output).toContain(zh ? "发送后输入框清空草稿" : "composer clears draft after send");
                expect(output).toContain(zh ? "按会话保留附件" : "composer keeps attachments per thread");
            }
            const copy = terminal.getByRole("button", { name: zh ? "复制输出" : "Copy output" });
            await copy.press("Enter");
            await expect(html).toHaveAttribute("data-terminal-copy", output);
            await expect(copy).toBeFocused();
        }
    }
    expect(blocked).toEqual([]);
});

test("the percentage slider has one labelled keyboard stop and honours the disabled state", async ({ page }) => {
    await page.goto("/component-preview#VQ-C080");
    const slider = page.getByRole("slider");
    await expect(slider).toHaveCount(1);
    await expect(slider).toHaveAccessibleName("Percentage");
    await slider.press("End");
    await slider.press("ArrowLeft");
    await expect(slider).toHaveValue("99");
    await expect(page.getByRole("group", { name: "Percentage" }).locator("..").locator("output")).toHaveText("99%");
    await slider.press("Tab");
    await expect(slider).not.toBeFocused();
    await page.getByRole("group", { name: "Preview state" }).getByRole("button", { name: "Disabled" }).click();
    await expect(slider).toBeDisabled();
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(slider).toHaveAccessibleName("比例");
});

test("Analytics chart uses the demo period track and selected surface in both themes", async ({ page }) => {
    await page.goto("/component-preview#VQ-C019");
    const chart = page.getByRole("region", { name: "Activity trend" });
    await expect(chart.getByRole("heading")).toHaveCount(0);
    await expect(chart.locator(".vq-analytics-plot")).toHaveCSS("height", "250px");
    const periods = chart.getByRole("group", { name: "Statistics period" });
    const week = periods.getByRole("button", { name: "7 days", exact: true });
    await week.click();
    await expect(week).toHaveAttribute("aria-pressed", "true");
    await expect(week).toHaveCSS("height", "36px");
    await expect(week).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(periods).toHaveCSS("background-color", "rgb(242, 244, 247)");
    await page.getByRole("button", { name: "Dark mode", exact: true }).click();
    await expect(week).toHaveCSS("background-color", "rgb(29, 41, 57)");
    await expect(periods).toHaveCSS("background-color", "rgb(16, 24, 40)");
    await expect(chart.locator(".recharts-area-curve")).toBeVisible();
});

test("page loading has a themed preview with reduced motion support", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/component-preview#VQ-C020");
    const card = page.locator('[id="VQ-C020"] .vq-page-loading');
    await expect(card).toHaveCSS("border-radius", "16px");
    await expect(card).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(card.locator("svg")).toHaveCSS("animation-name", "none");
    await page.getByRole("button", { name: "Dark mode", exact: true }).click();
    await expect(card).not.toHaveCSS("background-color", "rgb(255, 255, 255)");
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(card).toHaveAccessibleName("正在加载");
    await expect(card).toHaveText("");
});

test("all preview tiles show loading cards, alert borders and progress", async ({ page, baseURL }) => {
    const origin = new URL(requirePresent(baseURL)).origin;
    const blocked: string[] = [];
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.route("**/*", (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === origin && !url.pathname.startsWith("/api/") && ["GET", "HEAD"].includes(request.method())) {
            return route.continue();
        }
        blocked.push(url.pathname);
        return route.abort();
    });
    for (const id of ["VQ-C020", "VQ-C085", "VQ-C086", "VQ-C087", "VQ-C088", "VQ-C089", "VQ-C090", "VQ-C091"]) {
        await page.goto("/component-preview#" + id);
        await expectMatrixReady(page, id);
        const selector = `[data-number="${id}"]`;
        const samples = [
            page.locator(selector),
            ...[0, 1, 2].map((i) => page.frameLocator("iframe[data-preview]").nth(i).locator(selector)),
        ];
        for (const sample of samples) {
            await expect(sample).toBeVisible();
            if (id === "VQ-C020") {
                const card = sample.locator(".vq-page-loading");
                await expect(card).toHaveCSS("height", "240px");
                await expect(card.locator("svg")).toHaveCSS("width", "36px");
            } else if (id === "VQ-C090") {
                const bar = sample.getByRole("progressbar");
                const fill = bar.locator('[data-slot="progress-indicator"]');
                await expect(fill).toHaveCSS("background-image", /linear-gradient/);
                await expect(bar).toHaveAttribute("aria-valuenow", "45");
                await sample.getByRole("button", { name: "45%" }).click();
                await expect(bar).toHaveAttribute("aria-valuenow", "55");
                await expect.poll(() => fill.evaluate((node) => node.style.width)).toBe("55%");
            } else if (id === "VQ-C091") {
                const bars = sample.locator('[data-slot="skeleton"]');
                await expect(bars).toHaveCount(3);
                for (const bar of await bars.all()) await expect(bar).toHaveCSS("animation-name", "none");
            } else {
                const alert = sample.getByRole("alert");
                await expect(alert).toHaveCSS("border-style", "solid");
                await expect(alert).toHaveCSS("border-width", "1px");
            }
        }
    }
    expect(blocked).toEqual([]);
});

test("busy buttons keep their footprint and accessible name in both themes and languages", async ({ page }) => {
    test.setTimeout(90_000);
    for (const id of ["VQ-C022", "VQ-C023", "VQ-C024", "VQ-C010", "VQ-C041"]) {
        await page.goto("/component-preview#" + id);
        await expectMatrixReady(page, id);
        const selector = `[data-number="${id}"] ` + (id === "VQ-C041" ? ".desktop-login .vq-btn-primary" : ".vq-btn");
        const buttons = [
            page.locator(selector),
            ...[0, 1, 2].map((i) => page.frameLocator("iframe[data-preview]").nth(i).locator(selector)),
        ];
        const layout = () =>
            Promise.all(
                buttons.map(async (button) => {
                    await expect(button).toBeVisible();
                    return button.boundingBox();
                }),
            );
        const states = page.locator(".vq-preview-states");
        await expect(states.getByRole("button", { name: "Default" })).toHaveAttribute("aria-pressed", "true");
        const before = await layout();
        const names = await Promise.all(buttons.map((button) => button.innerText()));
        await states.getByRole("button", { name: "In progress" }).click();
        for (const [i, button] of buttons.entries()) {
            await expect(button).toBeDisabled();
            await expect(button).toHaveAttribute("aria-busy", "true");
            await expect(button).toHaveAccessibleName(names[i]);
            await expect(button.locator("svg")).toHaveCount(1);
        }
        expect(await layout()).toEqual(before);
        if (id === "VQ-C022") {
            const button = page.locator(selector);
            const ring = button.locator("svg");
            const bounds = requirePresent(await button.boundingBox());
            const icon = requirePresent(await ring.boundingBox());
            expect(icon.x + icon.width / 2).toBeCloseTo(bounds.x + bounds.width / 2, 0);
            expect(icon.y + icon.height / 2).toBeCloseTo(bounds.y + bounds.height / 2, 0);
            await expect(ring.locator("path")).toHaveCSS("animation-name", "vq-spin");
            await page.emulateMedia({ reducedMotion: "reduce" });
            await expect(ring.locator("path")).toHaveCSS("animation-name", "none");
            await page.emulateMedia({ reducedMotion: "no-preference" });
        }
        await states.getByRole("button", { name: "Default" }).click();
        for (const button of buttons) {
            await expect(button).toBeEnabled();
            await expect(button.locator("svg")).toHaveCount(0);
        }
        expect(await layout()).toEqual(before);
    }
});

test("operation spinner is centered and honors reduced motion", async ({ page }) => {
    await page.goto("/component-preview#VQ-C021");
    const spinner = page.locator('[id="VQ-C021"]').getByRole("status", { name: "Operation in progress" });
    const arc = spinner.locator("svg");
    await expect(arc).toHaveCSS("animation-name", "vq-spin");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(arc).toHaveCSS("animation-name", "none");
    const container = requirePresent(await spinner.boundingBox());
    const glyph = requirePresent(await arc.boundingBox());
    expect(glyph.x + glyph.width / 2).toBeCloseTo(container.x + container.width / 2, 0);
    expect(glyph.y + glyph.height / 2).toBeCloseTo(container.y + container.height / 2, 0);
});

test("every preview example has its own direct numbered link", async ({ page }) => {
    test.setTimeout(600_000);
    const numbers = Object.keys(definitions).sort();
    expect(numbers).toEqual(
        expect.arrayContaining(Array.from({ length: 201 }, (_, index) => `VQ-C${String(index + 1).padStart(3, "0")}`)),
    );
    for (const number of numbers) {
        await page.goto(`/component-preview#${number}`);
        const link = page.getByRole("link", { name: number, exact: true });
        await expect(link).toBeVisible();
        await expect(link).toHaveAttribute("href", `/component-preview#${number}`);
        const example = page.locator(`#${number}`);
        const current = page.locator('.vq-preview-nav [aria-current="location"]');
        await expect(current).toBeVisible();
        const category = requirePresent(await page.locator(".vq-preview-section").getAttribute("id")).slice(
            "preview-".length,
        );
        await expect(current).toHaveAttribute("href", "/component-preview#" + category);
        const path = await page
            .locator(".vq-preview-nav")
            .evaluate((nav) =>
                ["section:has([aria-current]) h2", ".vq-nav-group:has([aria-current]) button", "[aria-current]"].map(
                    (selector) => nav.querySelector(selector)?.textContent?.trim() ?? "",
                ),
            );
        const name = requirePresent(await example.locator("h2").textContent());
        if (path.at(-1) !== name) path.push(name);
        await expect(page.locator(".vq-breadcrumb-row li")).toHaveText(["Home", "Component preview", ...path]);
        await expect(page.locator('.vq-breadcrumb-row [aria-current="page"]')).toHaveText(name);
        await expect(page.locator(".vq-preview-section > .vq-settings-tabs")).toHaveCount(0);
        await expect(example.locator(".vq-preview-notes dt")).toHaveText([
            "Purpose",
            "Interaction",
            "Style",
            "Alignment",
            "States",
        ]);
        await expect(example.locator(".vq-preview-notes dd")).toHaveText([/\S/, /\S/, /\S/, /\S/, /\S/]);
        await expect(example.locator(".vq-preview-caption")).toHaveText([
            "English · Light",
            "English · Dark",
            "中文 · Light",
            "中文 · Dark",
        ]);
        await expectMatrixReady(page, number);
    }
    await expect(page.locator(".vq-preview-component-id")).toHaveCount(1);
    await page.goBack();
    await expect(page.getByRole("link", { name: requirePresent(numbers.at(-2)), exact: true })).toBeVisible();
    await page.goto("/component-preview#VQ-C018");
    await expect(page.getByRole("link", { name: "VQ-C018", exact: true })).toBeVisible();
    await expect(page.locator('.vq-preview-nav [aria-current="location"]')).toHaveText("Compare changes");
});

test("the preview help drawer and guide index explain tabs and numbered links in both languages", async ({ page }) => {
    await page.goto("/component-preview#VQ-C008");
    for (const { language, theme, help, viewAll, close } of [
        { language: "en", theme: "light", help: "Help", viewAll: "View all guides", close: "Close" },
        { language: "zh", theme: "dark", help: "帮助", viewAll: "查看全部指南", close: "关闭" },
    ]) {
        if (language === "zh") {
            await page.getByRole("button", { name: "Dark mode", exact: true }).click();
            await page.getByRole("button", { name: "中文", exact: true }).click();
        }
        await page.getByRole("button", { name: help, exact: true }).click();
        const drawer = page.getByRole("dialog");
        const frame = drawer.frameLocator("iframe");
        await expect(frame.locator("html")).toHaveAttribute("lang", language === "zh" ? "zh-CN" : "en");
        await expect(frame.locator("html")).toHaveAttribute("data-theme", theme);
        const guidance = language === "zh" ? "请使用 VQ-C008 可搜索的表格" : "Use VQ-C008 for the searchable table";
        await expect(frame.getByText(guidance, { exact: true })).toBeVisible();
        // Stop over the iframe itself. Moving all the way to the window edge hides a lost pointer capture.
        await resizeDrawer(drawer, "wide");
        const grip = await drawer.locator(".vq-sheet-resizer").boundingBox();
        const before = await drawer.boundingBox();
        if (!grip || !before) throw new Error("Expected the guide drawer and resize handle");
        const y = grip.y + grip.height / 2;
        await page.mouse.move(grip.x + grip.width / 2, y);
        await page.mouse.down();
        await page.mouse.move(grip.x + grip.width / 2 + 120, y, { steps: 6 });
        await page.mouse.up();
        await expect.poll(async () => (await drawer.boundingBox())?.width).toBeCloseTo(before.width - 120, 0);
        await resizeDrawer(drawer, "narrow");
        const popup = page.waitForEvent("popup");
        await drawer.getByRole("link", { name: viewAll, exact: true }).click();
        const index = await popup;
        await expect(index.frameLocator("#guide-frame").getByText(guidance, { exact: true })).toBeVisible();
        await expect(index.frameLocator("#guide-frame").locator("html")).toHaveCSS("color-scheme", theme);
        await index.close();
        await drawer.getByRole("button", { name: close, exact: true }).click();
        await expect(page.getByRole("link", { name: "VQ-C008", exact: true })).toBeVisible();
    }
});

test("the source editor preview edits and compares JSON in 12px monospace", async ({ page }) => {
    await page.goto("/component-preview#source-editor");
    const region = page.getByRole("region", { name: "Source editor", exact: true });
    const editor = region.getByRole("textbox", { name: "JSON source", exact: true });
    const lines = region.locator(".monaco-editor .view-lines");
    await expect(lines).toHaveCSS("font-size", "12px", { timeout: 30_000 });
    await expect(lines).toHaveCSS("font-family", /monospace/i);
    await editor.press("ControlOrMeta+a");
    await page.keyboard.insertText('{"name":"Updated example"}');
    await expect(lines).toContainText("Updated example");
    await selectSection(page, "source-diff");
    const diff = page.getByRole("region", { name: "Compare changes", exact: true }).locator(".monaco-diff-editor");
    await expect(diff).toBeVisible();
    await expect(diff).toContainText("Updated example");
    const diffLines = diff.locator(".view-lines").last();
    await expect(diffLines).toHaveCSS("font-size", "12px");
    await expect(diffLines).toHaveCSS("font-family", /monospace/i);
});

test("preview text, controls, and portaled dialogs use the same typography", async ({ page }) => {
    await page.goto("/component-preview#searchable-table");
    const reference = await page.locator("body").evaluate((body) => getComputedStyle(body).fontFamily);
    const combobox = page.getByRole("combobox", { name: "Open example choices" });
    const sidebarLink = page.getByRole("navigation", { name: "Preview sections" }).getByRole("link").first();
    await expect(sidebarLink).toHaveCSS("font-size", "12px");
    await expect(sidebarLink).toHaveCSS("font-family", reference);
    for (const sample of [
        page.getByRole("heading", { level: 1 }),
        page.getByRole("columnheader", { name: "Status" }).first(),
        page.getByRole("searchbox", { name: "Search examples" }),
    ]) {
        await expect(sample).toHaveCSS("font-size", "12px");
        await expect(sample).toHaveCSS("font-family", reference);
    }
    const search = page.getByRole("searchbox", { name: "Search examples" });
    await expect(search.locator("..")).toHaveCSS("height", "36px");
    await expect(search.locator("..")).toHaveCSS("padding-left", "12px");
    await expect(search.locator("..")).toHaveCSS("padding-right", "12px");
    await selectSection(page, "controls");
    await page.getByRole("tab", { name: "Searchable combobox" }).click();
    await expect(combobox).toHaveCSS("font-size", "12px");
    await expect(combobox).toHaveCSS("font-family", reference);
    const select = page.getByRole("combobox", { name: "Select status" });
    for (const control of [combobox.locator(".."), select]) {
        if (control === select) await page.getByRole("tab", { name: "Select", exact: true }).click();
        await expect(control).toHaveCSS("height", "36px");
        await expect(control).toHaveCSS("padding-left", "12px");
        await expect(control).toHaveCSS("padding-right", "12px");
    }
    await selectSection(page, "tables");
    await page.getByRole("tab", { name: "Details table", exact: true }).click();
    const info = page.getByRole("table", { name: "Details table", exact: true });
    const label = info.getByRole("rowheader").first();
    await expect(label).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await label.hover();
    await expect(label).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(info.getByRole("cell").first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await selectSection(page, "confirmation");
    await page.getByRole("button", { name: "Remove example", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Remove example", exact: true });
    await expect(dialog.getByRole("heading")).toHaveCSS("font-size", "12px");
    const confirm = dialog.getByRole("button", { name: "Confirm", exact: true });
    await expect(confirm).toHaveCSS("font-size", "12px");
    await expect(confirm).toHaveCSS("height", "36px");
    await expect(confirm).toHaveCSS("padding-left", "12px");
    await expect(confirm).toHaveCSS("padding-right", "12px");
});

test("the standalone preview switches language and theme at the supported minimum viewport", async ({ page }) => {
    const businessRequests: string[] = [];
    page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/api/")) businessRequests.push(path);
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/component-preview");
    await expect(page.getByRole("heading", { name: "Component preview", level: 1 })).toBeVisible();
    const sidebar = page.getByRole("complementary");
    const nav = sidebar.getByRole("navigation", { name: "Preview sections" });
    const header = page.getByRole("banner");
    await expect(nav.getByRole("link")).toHaveCount(3);
    await expect(header.getByRole("button", { name: "Dark mode", exact: true })).toBeVisible();
    await expect(header.getByRole("button", { name: "English", exact: true })).toBeVisible();
    await page.setViewportSize({ width: 1920, height: 900 });
    const [sidebarBox, mainBox, headerBox] = await Promise.all([
        sidebar.boundingBox(),
        page.getByRole("main").boundingBox(),
        header.boundingBox(),
    ]);
    if (!sidebarBox || !mainBox || !headerBox) throw new Error("The full-width preview shell must be visible");
    expect(sidebarBox.x).toBe(0);
    expect(mainBox.x).toBe(sidebarBox.width);
    expect(headerBox.x).toBe(sidebarBox.width);
    expect(mainBox.x + mainBox.width).toBeCloseTo(1920, 0);
    const tables = nav.getByRole("link", { name: "Tables", exact: true });
    await selectSection(page, "tables");
    await expect(page).toHaveURL(/#tables$/);
    await expect(tables).toHaveAttribute("aria-current", "location");
    await expect(tables).toBeInViewport();
    await expect(page.getByRole("tab", { name: "Tables", exact: true })).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await selectSection(page, "buttons");
    await selectSection(page, "icon-button");
    const icon = page.getByRole("button", { name: "Icon action", exact: true });
    const themeToggle = header.getByRole("button", { name: /^(Dark mode|Light mode)$/ });
    await expect(icon).toHaveCSS("border-top-width", "0px");
    await expect(icon).toHaveCSS("box-shadow", "none");
    await expect(themeToggle).toHaveCSS("border-top-width", "0px");
    await expect(themeToggle).toHaveCSS("box-shadow", "none");
    await expect(icon).toHaveCSS("color", "rgb(36, 49, 73)");
    await themeToggle.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(icon).toHaveCSS("border-top-width", "0px");
    await expect(icon).toHaveCSS("box-shadow", "none");
    await expect(themeToggle).toHaveCSS("box-shadow", "none");
    await expect(icon).toHaveCSS("color", "rgb(227, 235, 255)");
    await selectSection(page, "buttons");
    await page.getByRole("tab", { name: "Disabled button" }).click();
    const disabled = page.getByRole("button", { name: "Disabled button", exact: true });
    await expect(disabled).toBeDisabled();
    await expect(disabled).toHaveCSS("cursor", "default");
    await selectSection(page, "tables");
    const loading = page.getByRole("table", { name: "Loading state", exact: true }).getByRole("status");
    await expect(loading).toHaveAccessibleName("Loading…");
    await expect(loading).toHaveText("");
    await expect(loading.locator("svg")).toBeVisible();
    await header.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByRole("heading", { name: "组件预览", level: 1 })).toBeVisible();
    await expect(sidebar.getByRole("link", { name: "表格", exact: true })).toHaveAttribute("aria-current", "location");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await selectSection(page, "dialogs");
    await page.getByRole("tab", { name: "失败提示", exact: true }).click();
    await page.getByRole("button", { name: "失败提示", exact: true }).click();
    const failure = page.getByRole("dialog", { name: "操作失败", exact: true });
    await expect(failure.locator(".vq-operation-message")).toHaveText("请填写样例名称后重试");
    await expect(failure.locator(".vq-operation-message")).toHaveCSS("text-align", "center");
    await failure.getByRole("button", { name: "确定", exact: true }).click();
    await page.reload();
    await expect(page.getByRole("heading", { name: "组件预览", level: 1 })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
    expect(businessRequests).toEqual([]);
});

test("preview dialogs and the drawer exercise the shared interactions", async ({ page }) => {
    await page.goto("/component-preview");
    async function expectDialogPadding(dialog: ReturnType<typeof page.getByRole>) {
        await expect(dialog).toHaveCSS("padding", "24px");
        const frame = requirePresent(await dialog.boundingBox());
        const title = requirePresent(await dialog.locator("h2").boundingBox());
        const border = await dialog.evaluate((el) => el.clientTop);
        expect(title.y - frame.y - border).toBeCloseTo(24, 1);
    }
    async function expectDescriptionAlignment(dialog: ReturnType<typeof page.getByRole>) {
        const copy = dialog.locator(".vq-dialog-description");
        await expect(copy).toHaveCSS("text-align", "center");
        await copy.evaluate((element) => element.style.setProperty("max-inline-size", "96px"));
        await expect(copy).toHaveCSS("text-align", "start");
        await copy.evaluate((element) => element.style.removeProperty("max-inline-size"));
        await expect(copy).toHaveCSS("text-align", "center");
    }
    async function expectContentSizing(dialog: ReturnType<typeof page.getByRole>, confirmation = false) {
        await expectDialogPadding(dialog);
        const bounds = requirePresent(await dialog.boundingBox());
        expect(bounds.height).toBeCloseTo(confirmation ? 240 : 252, 0);
        expect(bounds.width).toBeCloseTo((bounds.height * 5) / 3, 1);
        const message = dialog.locator(".vq-dialog-description");
        const original = await message.innerText();
        const setLines = (count: number) =>
            message.evaluate((el, text) => {
                el.textContent = text;
            }, Array(count).fill(original).join("\n"));
        await setLines(4);
        await expect(message).toHaveCSS("text-align", "start");
        const body = confirmation ? message : dialog.locator(".vq-operation-body");
        expect(await body.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
        expect(await dialog.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
        await setLines(80);
        await expect(message).toHaveCSS("text-align", "start");
        expect(await dialog.boundingBox()).toEqual(bounds);
        expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
        const actions = dialog.locator(".vq-workspace-form-actions, .vq-operation-actions");
        await expect(actions).toBeInViewport({ ratio: 1 });
        expect(await dialog.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
        await setLines(1);
        await expect(message).toHaveCSS("text-align", "center");
    }
    const feedback = page.getByRole("button", { name: "Waiting feedback", exact: true });
    await feedback.click();
    const waiting = page.getByRole("dialog", { name: "Operation feedback" });
    await expect(waiting).toBeVisible();
    await expect(waiting).toBeFocused();
    await expectDialogPadding(waiting);
    await expect(waiting.locator("h2")).toBeVisible();
    const waitingBounds = requirePresent(await waiting.boundingBox());
    const success = page.getByRole("dialog", { name: "Operation succeeded" });
    await expect(success).toBeVisible();
    await expect(success).toBeFocused();
    await expect(success.locator("h2")).toBeVisible();
    await expect(success.locator(".vq-operation-message")).toHaveText("The example operation is complete");
    await expectDescriptionAlignment(success);
    await expectContentSizing(success);
    expect(await success.boundingBox()).toEqual(waitingBounds);
    await success.getByRole("button", { name: "OK" }).click();
    await expect(feedback).toBeFocused();

    await page.getByRole("tab", { name: "Failure feedback", exact: true }).click();
    await page.getByRole("button", { name: "Failure feedback", exact: true }).click();
    const failure = page.getByRole("dialog", { name: "Operation failed" });
    await expect(failure).toBeVisible();
    await expect(failure.locator("h2")).toBeVisible();
    await expect(failure.locator(".vq-operation-message")).toHaveText("Enter an example name, then try again");
    await expectDescriptionAlignment(failure);
    await expectContentSizing(failure);
    await failure.getByRole("button", { name: "OK" }).click();

    await selectSection(page, "confirmation");
    await page.getByRole("button", { name: "Remove example", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "Remove example", exact: true });
    await expect(confirmation).toBeFocused();
    await expectDescriptionAlignment(confirmation);
    await expectContentSizing(confirmation, true);
    await confirmation.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(page.getByRole("button", { name: "Remove example", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Restore example" })).toBeVisible();

    await selectSection(page, "dialogs");
    await page.getByRole("tab", { name: "Action dialog", exact: true }).click();
    const action = page.getByRole("button", { name: "Action dialog", exact: true });
    await action.click();
    const actionDialog = page.getByRole("dialog", { name: "Action dialog" });
    await expectDescriptionAlignment(actionDialog);
    await expectContentSizing(actionDialog, true);
    await actionDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(actionDialog).toBeHidden();
    await action.click();
    await page.getByRole("dialog", { name: "Action dialog" }).getByRole("button", { name: "Add to favorites" }).click();
    await expect(actionDialog).toBeHidden();
    await action.click();
    await expect(actionDialog.getByRole("button", { name: "Remove from favorites" })).toBeVisible();
    await actionDialog.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("tab", { name: "Form dialog", exact: true }).click();
    await page.getByRole("button", { name: "Form dialog", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Form dialog", exact: true });
    await expect(form).toHaveCSS("aspect-ratio", "auto");
    await expectDialogPadding(form);
    await expect(form.locator(".vq-dialog-intro")).toHaveCSS("text-align", "start");
    await form.getByRole("button", { name: "Save", exact: true }).click();
    const name = form.getByRole("textbox", { name: "Example name", exact: true });
    await expect(name).toHaveCSS("height", "36px");
    await expect(name).toBeFocused();
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await name.fill("   ");
    await name.press("Enter");
    await expect(name).toBeFocused();
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await name.fill("Preview draft");
    await expect(name).not.toHaveAttribute("aria-invalid", "true");
    const enabled = form.getByRole("checkbox", { name: "Enabled" });
    const paused = form.getByRole("radio", { name: "Paused" });
    await enabled.uncheck();
    await paused.check();
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form).toBeHidden();
    await page.getByRole("button", { name: "Form dialog", exact: true }).click();
    await expect(name).toHaveValue("Preview draft");
    await expect(enabled).not.toBeChecked();
    await expect(paused).toBeChecked();
    await enabled.check();
    await form.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Form dialog", exact: true }).click();
    await expect(enabled).not.toBeChecked();
    await form.getByRole("button", { name: "Cancel" }).click();

    await selectSection(page, "drawers");
    const opener = page.getByRole("button", { name: "Open drawer", exact: true });
    await opener.click();
    const drawer = page.getByRole("dialog", { name: "Drawer preview", exact: true });
    await expect(drawer).toHaveCSS("width", "425px");
    await expect(drawer).toBeFocused();
    const draft = drawer.getByRole("textbox", { name: "Draft note" });
    const clear = drawer.getByRole("button", { name: "Clear draft", exact: true });
    await expect(clear).toBeDisabled();
    expect((await draft.boundingBox())?.height).toBeGreaterThan(36);
    await expect(draft).toHaveCSS("resize", "vertical");
    await draft.fill("Preserve this note\nIncluding the second line");
    await resizeDrawer(drawer, "wide");
    await resizeDrawer(drawer, "narrow");
    await expect(drawer).toHaveCSS("width", "425px");
    await expect(draft).toHaveValue("Preserve this note\nIncluding the second line");
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
    await selectSection(page, "dialogs");
    await selectSection(page, "drawers");
    await opener.click();
    await expect(drawer).toHaveCSS("width", "425px");
    await expect(draft).toHaveValue("Preserve this note\nIncluding the second line");
    await page.goBack();
    await expect(drawer).toBeHidden();
    await expect(feedback).toBeVisible();
    await page.goForward();
    await expect(drawer).toBeHidden();
    await opener.click();
    await expect(draft).toHaveValue("Preserve this note\nIncluding the second line");
    await clear.click();
    const clearDialog = page.getByRole("dialog", { name: "Clear draft", exact: true });
    await expect(clearDialog).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(clear).toBeFocused();
    await expect(draft).toHaveValue("Preserve this note\nIncluding the second line");
    await clear.press("Enter");
    await clearDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(clearDialog).toBeHidden();
    await expect(draft).toHaveValue("");
    await expect(clear).toBeDisabled();
    await expect(draft).toBeFocused();
});

for (const theme of ["light", "dark"]) {
    test(`the shared drawer covers the viewport edge and aligns with the top bar in ${theme} mode`, async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto("/component-preview#drawers");
        if (theme === "dark") await page.getByRole("button", { name: "Dark mode", exact: true }).click();
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await page.getByRole("button", { name: "Open drawer", exact: true }).click();
        const drawer = page.getByRole("dialog", { name: "Drawer preview", exact: true });
        const topBar = page.locator(".vq-preview-header");
        const layout = page.locator(".vq-sheet-layout-body");
        await expect(drawer).toBeVisible();

        for (const width of [1280, 1919, 1920]) {
            await page.setViewportSize({ width, height: 800 });
            await expect.soft(drawer, `${width}px drawer starts at the viewport top`).toHaveCSS("top", "0px");
            await expect.soft
                .poll(
                    async () => {
                        const [header, divider] = await Promise.all([
                            topBar.boundingBox(),
                            drawer.locator(".vq-sheet-header").boundingBox(),
                        ]);
                        return header && divider ? divider.y + divider.height - (header.y + header.height) : null;
                    },
                    { message: `${width}px divider aligns with the top bar`, timeout: 1000 },
                )
                .toBe(0);
            const margin = await layout.evaluate((element) => parseFloat(getComputedStyle(element).marginInlineEnd));
            if (width >= 1920) {
                expect(margin).toBeGreaterThan(0);
                await expect(drawer).toHaveCSS("box-shadow", "none");
            } else {
                expect(margin).toBe(0);
            }
        }
        await resizeDrawer(drawer, "wide");
        await expect(drawer).toHaveCSS("width", "640px");
        await expect(drawer).toHaveCSS("top", "0px");
        await expect(drawer.locator(".vq-sheet-header")).toHaveCSS(
            "height",
            await topBar.evaluate((header) => getComputedStyle(header).height),
        );
        await expect(layout).toHaveCSS("margin-inline-end", "640px");
    });
}

test("the preview table pages, searches, filters and exports server-backed sample rows", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/component-preview#tables");
    const tables = page.getByRole("tabpanel", { name: "Simple table", exact: true });
    const loading = tables.getByRole("table", { name: "Loading state", exact: true });
    const empty = tables.getByRole("table", { name: "Empty state", exact: true });
    await expect(loading.getByRole("status")).toHaveAccessibleName("Loading…");
    await expect(loading.getByRole("status")).toHaveText("");
    await expect(loading.getByRole("status").locator("svg")).toBeVisible();
    const spinnerBox = requirePresent(await loading.getByRole("status").locator("svg").boundingBox());
    const cellBox = requirePresent(await loading.getByRole("cell").boundingBox());
    expect(spinnerBox.x + spinnerBox.width / 2).toBeCloseTo(cellBox.x + cellBox.width / 2, 0);
    expect(spinnerBox.y + spinnerBox.height / 2).toBeCloseTo(cellBox.y + cellBox.height / 2, 0);
    for (const table of [loading, empty, tables.getByRole("table", { name: "With rows", exact: true })]) {
        await expect(table.getByRole("columnheader", { name: "Status" })).toHaveCSS("text-align", "center");
    }
    await expect(loading.getByRole("columnheader", { name: "ID" })).toBeVisible();
    await expect(empty.getByRole("status")).toHaveText("No data");
    await expect(tables.getByRole("table", { name: "With rows", exact: true }).getByRole("row")).toHaveCount(4);
    const example = tables.getByRole("table", { name: "With rows", exact: true });
    const statusSort = example.getByRole("button", { name: "Status", exact: true });
    await expect(example.getByRole("button")).toHaveCount(1);
    await statusSort.click();
    await expect(example.locator("tbody tr").first()).toContainText("DEMO-02");
    await statusSort.press("Enter");
    await expect(example.locator("tbody tr").first()).toContainText("DEMO-01");
    await expect(example.locator('[aria-sort="descending"]')).toHaveText("Status");
    await page.getByRole("tab", { name: "Searchable table", exact: true }).click();

    const area = page.getByRole("region", { name: "Searchable table", exact: true });
    const table = area.getByRole("table");
    await expect(table.getByText("DEMO-01", { exact: true })).toBeVisible();
    const viewport = area.getByRole("region", { name: "Table scroll area", exact: true });
    const firstRow = table.locator("tbody tr").first();
    const rowNumber = firstRow.getByRole("cell").first();
    await expect(rowNumber).toHaveText("1");
    const numberHeading = table.getByRole("columnheader", { name: "Line number", exact: true });
    await expect(numberHeading).toHaveText("#");
    await expect(numberHeading).toHaveCSS("text-align", "center");
    await expect(rowNumber).toHaveCSS("text-align", "center");
    await expect(firstRow.getByRole("cell").nth(2)).toHaveCSS("vertical-align", "middle");
    await expect(firstRow.getByRole("cell").nth(2)).toHaveCSS("white-space", "nowrap");
    await expect(table.getByRole("columnheader", { name: "Actions" })).toHaveText("");
    await expect(firstRow.locator(".vq-table-row-actions")).toHaveCSS("justify-content", /^(?:flex|flow)-end$/u);
    await expect(area.getByRole("spinbutton")).toHaveCount(0);
    await expect(area.getByRole("button", { name: "Previous", exact: true })).toHaveCSS(
        "background-color",
        "rgba(0, 0, 0, 0)",
    );
    await expect(area.getByRole("button", { name: "Next", exact: true })).toHaveCSS(
        "background-color",
        "rgba(0, 0, 0, 0)",
    );
    const firstPage = area.getByRole("button", { name: "First page", exact: true });
    const lastPage = area.getByRole("button", { name: "Last page", exact: true });
    await expect(table.locator("tbody tr")).toHaveCount(10);
    await expect(firstPage).toBeDisabled();
    await lastPage.click();
    await expect(lastPage).toBeDisabled();
    await expect(table.getByText("DEMO-36", { exact: true })).toBeVisible();
    await firstPage.click();
    await expect(table.getByText("DEMO-01", { exact: true })).toBeVisible();
    const xPositions = () =>
        firstRow.getByRole("cell").evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().x));
    const before = await xPositions();
    await viewport.evaluate((element) => {
        element.scrollLeft = 160;
    });
    await expect.poll(async () => (await xPositions())[2]).toBeLessThan(before[2] - 100);
    const after = await xPositions();
    expect(after[0]).toBeCloseTo(before[0], 0);
    expect(after[1]).toBeCloseTo(before[1], 0);
    expect(after.at(-1)).toBeCloseTo(requirePresent(before.at(-1)), 0);
    await area.getByRole("button", { name: "Next", exact: true }).click();
    await expect(table.getByText("DEMO-11", { exact: true })).toBeVisible();
    await expect(rowNumber).toHaveText("1");
    const response = page.waitForResponse((item) => {
        const url = new URL(item.url());
        return url.pathname === "/component-preview/data" && url.searchParams.get("q") === "DEMO-01";
    });
    await area.getByRole("searchbox", { name: "Search examples" }).fill("DEMO-01");
    expect((await response).ok()).toBe(true);
    await expect(table.getByRole("row")).toHaveCount(2);
    await area.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("menuitem", { name: "Example status", exact: true }).hover();
    await page.getByRole("menuitemradio", { name: "Paused", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(table.getByText("No data", { exact: true })).toBeVisible();
    await area.getByRole("button", { name: "All", exact: true }).click();
    await expect(table.getByText("DEMO-01", { exact: true })).toBeVisible();
    const download = page.waitForEvent("download");
    await area.getByRole("button", { name: "Download", exact: true }).click();
    const sheet = await tableDownload(page, await download);
    expect(sheet).toHaveLength(37);
    expect(sheet[1][0]).toBe("DEMO-01");
    expect(sheet[36][0]).toBe("DEMO-36");
    await area.getByRole("button", { name: "Sort", exact: true }).click();
    await page.getByRole("menuitem", { name: "Status", exact: true }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "Ascending", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(firstRow).toContainText("DEMO-02");
    const sorted = page.waitForEvent("download");
    await area.getByRole("button", { name: "Download", exact: true }).click();
    const ordered = await tableDownload(page, await sorted);
    expect(ordered.slice(1, 19).map((row) => row[2])).toEqual(Array(18).fill("Paused"));
    expect(ordered.slice(19).map((row) => row[2])).toEqual(Array(18).fill("Ready"));
    await selectSection(page, "buttons");
    await selectSection(page, "icon-button");
    await page.getByRole("button", { name: "Icon action", exact: true }).click();
    await expect(page.getByText("Last action: Icon action", { exact: true })).toHaveCount(0);
});

test("menu text actions share dimensions", async ({ page }) => {
    await page.goto("/component-preview#VQ-C196");
    await expectMatrixReady(page, "VQ-C196");
    for (const sample of [page, ...[0, 1, 2].map((i) => page.frameLocator("iframe[data-preview]").nth(i))]) {
        const action = sample.locator('[data-number="VQ-C196"] .vq-btn');
        await expect(action).toBeVisible();
        await expect(action).toHaveCSS("height", "36px");
        await expect(action).toHaveCSS("padding-left", "12px");
        await expect(action).toHaveCSS("padding-right", "12px");
    }
});

test("Agent composer uses icon controls in both themes and languages", async ({ page }) => {
    await page.goto("/component-preview#VQ-C059");
    await expectMatrixReady(page, "VQ-C059");
    for (const sample of [page, ...[0, 1, 2].map((i) => page.frameLocator("iframe[data-preview]").nth(i))]) {
        const controls = sample.locator('[data-number="VQ-C059"] .vq-agent-composer-footer button');
        await expect(controls).toHaveCount(3);
        for (const action of await controls.all()) {
            await expect(action).toHaveAccessibleName(/.+/);
            await expect(action).toHaveText("");
            await expect(action.locator("svg")).toBeVisible();
            await expect(action).toHaveCSS("width", "36px");
            await expect(action).toHaveCSS("height", "36px");
        }
    }
});

test("wide table states stay centered inside the visible scroll area at either edge", async ({ page }) => {
    await page.goto("/component-preview#tables");
    const panel = page.getByRole("tabpanel", { name: "Simple table", exact: true });
    for (const name of ["Loading state", "Empty state"]) {
        const table = panel.getByRole("table", { name, exact: true });
        await expect(table.getByRole("status")).toBeVisible();
        const offsets = await table.evaluate(async (node) => {
            const viewport = node.parentElement;
            if (!viewport) throw new Error("Missing table viewport");
            viewport.style.inlineSize = "360px";
            node.style.minInlineSize = "1240px";
            // Measure after the viewport resize has reached its observer and the new layout has painted.
            await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            return [0, 440, 880].map((x) => {
                viewport.scrollLeft = x;
                const area = viewport.getBoundingClientRect();
                const cell = node.querySelector("tbody td");
                if (!cell) throw new Error("Missing state cell");
                const range = document.createRange();
                range.selectNodeContents(cell.querySelector('[role="status"]') ?? cell);
                const target = cell.querySelector("svg")?.getBoundingClientRect() ?? range.getBoundingClientRect();
                return {
                    offset: (target.left + target.right - area.left - area.right) / 2,
                    height: cell.getBoundingClientRect().height,
                    x: viewport.scrollLeft,
                };
            });
        });
        for (const { offset, height } of offsets) {
            expect(Math.abs(offset)).toBeLessThanOrEqual(1);
            expect(height).toBeCloseTo(48, 0);
        }
        expect(offsets[2].x).toBeGreaterThan(800);
    }
});

test("filter and sort match download padding in both languages and themes", async ({ page }) => {
    await page.goto("/component-preview#VQ-C008");
    await expectMatrixReady(page, "VQ-C008");
    const toolbar = '[data-number="VQ-C008"] .vq-data-table-toolbar';
    for (const language of ["en", "zh"]) {
        for (const theme of ["light", "dark"]) {
            const area =
                language === "en" && theme === "light"
                    ? page.locator(toolbar)
                    : page.frameLocator(`iframe[data-language="${language}"][data-mode="${theme}"]`).locator(toolbar);
            const labels = language === "zh" ? ["筛选", "排序", "下载"] : ["Filter", "Sort", "Download"];
            const download = area.locator(".vq-data-table-download");
            await expect(download).toBeVisible();
            const downloadWidth = await download.evaluate((el) => getComputedStyle(el).width);
            for (const name of labels) {
                const button = area.getByRole("button", { name, exact: true });
                await expect(button).toHaveCSS("padding-left", "12px");
                await expect(button).toHaveCSS("padding-right", "12px");
                await expect(button).toHaveCSS("height", "36px");
                if (language === "zh") await expect(button).toHaveCSS("width", downloadWidth);
            }
            for (const width of [360, 425, 600]) {
                const layout = await area.evaluate((el, width) => {
                    el.style.inlineSize = width + "px";
                    const box = (selector: string) => {
                        const control = el.querySelector(selector);
                        if (!control) throw new Error("Missing control " + selector);
                        return control.getBoundingClientRect();
                    };
                    const size = box(".vq-data-table-size");
                    const search = box(".vq-user-search");
                    const filter = box(".vq-table-filter-button");
                    return {
                        alignment: Math.abs(size.top - search.top),
                        gap: search.left - size.right,
                        actions: filter.top - search.bottom,
                        overflow: el.scrollWidth - el.clientWidth,
                    };
                }, width);
                expect(layout.alignment).toBeLessThanOrEqual(1);
                expect(layout.gap).toBeGreaterThanOrEqual(7);
                expect(layout.actions).toBeGreaterThanOrEqual(7);
                expect(layout.overflow).toBeLessThanOrEqual(1);
            }
        }
    }
});

test("table filter menus fit their longest labels and reposition wide submenus", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/component-preview#searchable-table");
    const area = page.getByRole("region", { name: "Searchable table", exact: true });
    for (const theme of ["light", "dark"]) {
        if (theme === "dark") await page.getByRole("button", { name: "Dark mode", exact: true }).click();
        await area.getByRole("button", { name: "Filter", exact: true }).click();
        const category = page.getByRole("menuitem", { name: "Example status", exact: true });
        await category.press("ArrowRight");
        await page.getByRole("menuitemradio", { name: "Paused", exact: true }).click();
        await page.keyboard.press("Escape");
        await category.locator(".vq-table-filter-value").evaluate((label) => {
            label.textContent = "Selected status value with a long label ".repeat(5).trimEnd();
        });
        const fits = (label: Element) => {
            const row = (
                label.parentElement ??
                (() => {
                    throw new Error("Missing test fixture");
                })()
            ).getBoundingClientRect();
            const icon = (
                (
                    label.parentElement ??
                    (() => {
                        throw new Error("Missing test fixture");
                    })()
                ).querySelector("svg") ??
                (() => {
                    throw new Error("Missing test fixture");
                })()
            ).getBoundingClientRect();
            const menu = (
                label.closest('[role="menu"]') ??
                (() => {
                    throw new Error("Missing test fixture");
                })()
            ).getBoundingClientRect();
            const text = document.createRange();
            text.selectNodeContents(label);
            const lines = Array.from(text.getClientRects());
            const end = text.getBoundingClientRect().right;
            return (
                row.left >= 0 &&
                row.right <= window.innerWidth &&
                lines.length === 1 &&
                menu.width >= end - lines[0].left &&
                end <= label.getBoundingClientRect().right + 1 &&
                label.getBoundingClientRect().right <= icon.left &&
                icon.right <= row.right
            );
        };
        const summary = category.locator(".vq-table-filter-value");
        await expect.poll(() => summary.evaluate(fits)).toBe(true);
        await category.press("ArrowRight");
        const optionLabel = page
            .locator('.vq-table-filter-menu [role="menuitemradio"][data-state="checked"] > span')
            .first();
        await optionLabel.evaluate((label) => {
            label.textContent = "Long option text identifies a specific status without shortening it "
                .repeat(2)
                .trimEnd();
        });
        await expect.poll(() => optionLabel.evaluate(fits)).toBe(true);
        const submenu = page.locator(".vq-table-filter-submenu");
        const [categoryBox, submenuBox] = await Promise.all([category.boundingBox(), submenu.boundingBox()]);
        expect(requirePresent(submenuBox).width).toBeGreaterThan(
            Math.max(
                requirePresent(categoryBox).x,
                1280 - requirePresent(categoryBox).x - requirePresent(categoryBox).width,
            ),
        );
        await page.keyboard.press("Escape");
        await summary.evaluate((label) => {
            label.textContent = "Selected status value with a long label ".repeat(24).trimEnd();
        });
        await expect
            .poll(() =>
                summary.evaluate((label) => {
                    const box = label.getBoundingClientRect();
                    const text = document.createRange();
                    text.selectNodeContents(label);
                    const lines = Array.from(text.getClientRects());
                    return (
                        lines.length > 1 &&
                        lines.every(
                            (line) =>
                                line.left >= box.left &&
                                line.right <= box.right + 1 &&
                                line.top >= box.top &&
                                line.bottom <= box.bottom,
                        )
                    );
                }),
            )
            .toBe(true);
        await page.keyboard.press("Escape");
        await expect(category).toHaveCount(0);
    }
});

test("table actions show the row background until individually hovered in both themes", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/component-preview#searchable-table");
    const area = page.getByRole("region", { name: "Searchable table", exact: true });
    const row = area.getByRole("row").filter({ hasText: "DEMO-01" });
    const rowLabel = row.getByRole("cell", { name: "DEMO-01", exact: true });
    const actions = row.getByRole("cell").last();
    const link = actions.getByRole("link", { name: "Open example DEMO-01", exact: true });
    const button = actions.getByRole("button", { name: "Details", exact: true });
    const transparent = "rgba(0, 0, 0, 0)";

    for (const theme of ["light", "dark"]) {
        if (theme === "dark") await page.getByRole("button", { name: "Dark mode", exact: true }).click();
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const restingRow = await actions.evaluate((cell) => getComputedStyle(cell).backgroundColor);
        await expect(link).toHaveCSS("background-color", transparent);
        await expect(button).toHaveCSS("background-color", transparent);

        await rowLabel.hover();
        await expect(actions).not.toHaveCSS("background-color", restingRow);
        await expect(link).toHaveCSS("background-color", transparent);
        await expect(button).toHaveCSS("background-color", transparent);

        await button.hover();
        await expect(button).not.toHaveCSS("background-color", transparent);
        await expect(button).toHaveCSS("filter", "none");
        await expect(link).toHaveCSS("background-color", transparent);

        await link.hover();
        await expect(link).not.toHaveAttribute("title");
        await expect(page.getByRole("tooltip").filter({ hasText: "Open example" })).toBeVisible();
        await expect(link).not.toHaveCSS("background-color", transparent);
        await expect(button).toHaveCSS("background-color", transparent);

        await rowLabel.hover();
        await expect(link).toHaveCSS("background-color", transparent);
    }
});

test("sample queries stay read-only and form controls can be operated", async ({ page, request }) => {
    const badSize = await request.get("/component-preview/data?size=101");
    expect(badSize.status()).toBe(400);
    const write = await request.post("/component-preview/data");
    expect(write.status()).toBe(405);
    const localized = await request.get("/component-preview/data", { params: { q: "消息", status: "READY", size: 5 } });
    const { data } = await localized.json();
    expect(data.total).toBe(6);
    expect(data.items).toHaveLength(5);
    expect(
        data.items.every(
            (row: { nameZh: string; status: string }) => row.nameZh.includes("消息") && row.status === "READY",
        ),
    ).toBe(true);

    await page.goto("/component-preview#controls");
    await page.getByRole("tab", { name: "Searchable combobox" }).click();
    const combo = page.getByRole("combobox", { name: "Open example choices", exact: true });
    await combo.fill("DEMO-08");
    await page.getByRole("option", { name: "Synchronization 08", exact: true }).click();
    await expect(combo).toHaveValue("Synchronization 08");
    await selectSection(page, "tab-controls");
    const overview = page.getByRole("tab", { name: "Overview", exact: true });
    await overview.focus();
    await overview.press("ArrowRight");
    const details = page.getByRole("tab", { name: "Details", exact: true });
    await expect(details).toBeFocused();
    await details.press("Enter");
    await expect(page.getByRole("tabpanel", { name: "Details", exact: true })).toBeVisible();
});

test("shared status, row actions and paged choices work across preview preferences", async ({ page }) => {
    await page.goto("/component-preview#status-labels");
    const status = page.getByRole("region", { name: "Success tag", exact: true });
    await expect(status.getByText("Ready", { exact: true })).toHaveAttribute("data-tone", "success");
    await page.getByRole("tab", { name: "Accent tag" }).click();
    await expect(page.getByText("Active", { exact: true })).toHaveAttribute("data-tone", "accent");
    await page.getByRole("tab", { name: "Success tag" }).click();
    await status.getByRole("button", { name: "Change status", exact: true }).click();
    await expect(status.getByText("Paused", { exact: true }).filter({ visible: true })).toHaveAttribute(
        "data-tone",
        "warning",
    );

    await selectSection(page, "tables");
    await page.getByRole("tab", { name: "Searchable table", exact: true }).click();
    const area = page.getByRole("region", { name: "Searchable table", exact: true });
    const row = area.getByRole("row").filter({ hasText: "DEMO-01" });
    await row.getByRole("link", { name: "Open example DEMO-01", exact: true }).press("Enter");
    await expect(page).toHaveURL(/#status-labels$/u);
    await expect(status).toBeFocused();
    await expect(status.getByText("Paused", { exact: true }).filter({ visible: true })).toHaveAttribute(
        "data-tone",
        "warning",
    );

    await selectSection(page, "controls");
    await page.getByRole("tab", { name: "Searchable combobox" }).click();
    const combo = page.getByRole("combobox", { name: "Open example choices", exact: true });
    await combo.click();
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    await page.getByRole("option", { name: "Inventory 06", exact: true }).click();
    await expect(combo).toHaveValue("Inventory 06");
    await combo.click();
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(page.getByRole("option", { name: "Inventory 06", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(page.getByRole("option", { name: "Inventory 06", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(combo).toHaveValue("Inventory 06");

    await page.getByRole("button", { name: "Dark mode", exact: true }).click();
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByRole("combobox", { name: "打开样例选项", exact: true })).toHaveValue("库存检查 06");
    await selectSection(page, "status-labels");
    await expect(
        page
            .getByRole("region", { name: "成功标签", exact: true })
            .getByText("暂停", { exact: true })
            .filter({ visible: true }),
    ).toHaveCSS("background-color", "rgb(66, 51, 25)");
    await selectSection(page, "tables");
    await page.getByRole("tab", { name: "可搜索的表格", exact: true }).click();
    await page.setViewportSize({ width: 1280, height: 800 });
    const localizedRow = page
        .getByRole("region", { name: "可搜索的表格", exact: true })
        .getByRole("row")
        .filter({ hasText: "DEMO-01" });
    const [linkBox, buttonBox] = await Promise.all([
        localizedRow.getByRole("link", { name: "打开样例 DEMO-01", exact: true }).boundingBox(),
        localizedRow.getByRole("button", { name: "详情", exact: true }).boundingBox(),
    ]);
    if (!linkBox || !buttonBox) throw new Error("Missing table row actions");
    expect(linkBox.y + linkBox.height / 2).toBeCloseTo(buttonBox.y + buttonBox.height / 2, 0);
});

test("button variants have distinct references and four independently interactive examples", async ({ page }) => {
    await page.goto("/component-preview#buttons");
    for (const [label, number] of [
        ["Primary button", "022"],
        ["Secondary button", "023"],
        ["Danger button", "024"],
        ["Ghost button", "010"],
        ["Disabled button", "025"],
    ]) {
        await page.getByRole("tab", { name: label, exact: true }).click();
        await expect(page.locator(".vq-preview-component-id")).toHaveText("VQ-C" + number);
    }
    await page.getByRole("tab", { name: "Primary button", exact: true }).click();
    const dark = page.frameLocator('iframe[data-language="zh"][data-mode="dark"]');
    await dark.getByRole("button", { name: "主要按钮" }).click();
    await expect(dark.getByText("最近操作：主要按钮")).toHaveCount(0);
    await expect(page.getByText("Last action: Primary button")).toHaveCount(0);
    await expect
        .poll(() => page.evaluate(() => [localStorage.getItem("veriq.language"), localStorage.getItem("veriq.theme")]))
        .toEqual(["en", "light"]);
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.locator(".vq-preview-notes dt")).toHaveText([
        "组件说明",
        "交互说明",
        "样式定义",
        "文字与对齐",
        "状态说明",
    ]);
    await expect(page.locator(".vq-preview-component-id")).toHaveText("VQ-C022");
    await expect(page.locator(".vq-preview-matrix .vq-btn-primary:visible")).toHaveText("主要按钮");
});

test("desktop controls only update samples and never contact the host", async ({ page }) => {
    const external: string[] = [];
    page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname.startsWith("/api/") || url.hostname === "veriq.example.com") external.push(url.href);
    });
    await page.goto("/component-preview#VQ-C041");
    const nav = page.getByRole("navigation", { name: "Preview sections" });
    await expect(nav.getByRole("heading")).toHaveText(["Browser", "Desktop"]);
    await page.getByRole("button", { name: "Sign in with browser" }).click();
    await expect(page.getByText(/No external applications/)).toHaveCount(0);
    await page.getByRole("tab", { name: "Language selector" }).click();
    const language = page.getByRole("region", { name: "English · Light" }).getByRole("button", { name: "Language" });
    await language.click();
    await page.getByRole("menuitemradio", { name: "Simplified Chinese" }).click();
    await expect(language).toHaveText("Simplified Chinese");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await nav.getByRole("link", { name: "Desktop settings" }).click();
    await page.getByRole("button", { name: "Diagnostics", exact: true }).click();
    await expect(page.getByRole("button", { name: "Diagnostics", exact: true })).toHaveAttribute(
        "aria-pressed",
        "true",
    );
    await page.getByRole("tab", { name: "Server URL input" }).click();
    await page.getByRole("textbox", { name: "Server origin" }).fill("https://veriq.example.com");
    await page.getByRole("tab", { name: "Local server selector" }).click();
    await expect(page.getByRole("option")).toHaveCount(2);
    await page.getByRole("combobox").selectOption({ index: 1 });
    await page.getByRole("tab", { name: "Diagnostic details" }).click();
    await expect(page.getByText("arm64")).toBeVisible();
    expect(external).toEqual([]);
});

test("switch tracks scale with their labels across component previews", async ({ page }) => {
    for (const [id, ratio] of [
        ["VQ-C035", 44 / 20],
        ["VQ-C130", 28 / 16],
        ["VQ-C140", 36 / 20],
        ["VQ-C162", 36 / 20],
    ] as const) {
        await page.goto(`/component-preview#${id}`);
        await expectMatrixReady(page, id);
        const frames = page.locator(`iframe[data-preview="${id}"]`);
        await expect(frames).toHaveCount(3);
        for (const sample of [page, ...(await frames.all()).map((frame) => frame.contentFrame())]) {
            const control = sample.locator(`[data-number="${id}"]`).getByRole("switch").first();
            await expect(control).toBeVisible();
            const dimensions = await control.evaluate((button, id) => {
                const track = id === "VQ-C130" ? button.firstElementChild : button;
                let label = button.previousElementSibling?.firstElementChild;
                if (id === "VQ-C035") label = button.parentElement;
                if (id === "VQ-C130") label = button.lastElementChild;
                if (!label || !track) throw new Error(`Missing switch track or label in ${id}`);
                const { width, height } = track.getBoundingClientRect();
                return { width, height, font: parseFloat(getComputedStyle(label).fontSize) };
            }, id);
            expect(dimensions.height).toBeCloseTo(dimensions.font, 1);
            expect(dimensions.width).toBeCloseTo(dimensions.font * ratio, 1);
        }
        const control = page.getByRole("switch").first();
        await control.scrollIntoViewIfNeeded();
        const expectThumbPosition = async () => {
            if (id === "VQ-C035") return; // The directory test measures the standard switch's pseudo-element.
            await expect
                .poll(() =>
                    control.evaluate((button) => {
                        const thumb = button.querySelector(".switch-thumb");
                        if (!thumb?.parentElement) throw new Error("Missing switch thumb");
                        const track = thumb.parentElement.getBoundingClientRect();
                        const rect = thumb.getBoundingClientRect();
                        const gap = button.ariaChecked === "true" ? track.right - rect.right : rect.left - track.left;
                        return Math.abs(gap - (rect.top - track.top));
                    }),
                )
                .toBeLessThan(0.1);
        };
        await expectThumbPosition();
        const checked = await control.isChecked();
        const box = requirePresent(await control.boundingBox());
        const previousWidth = id === "VQ-C035" ? 44 : 36;
        await page.mouse.click(box.x + box.width / 2 - previousWidth / 2 + 1, box.y + box.height / 2);
        await expect(control).toBeChecked({ checked: !checked });
        await expectThumbPosition();
        await control.press("Space");
        await expect(control).toBeChecked({ checked });
    }
});

test("inline citation cards fit every preview tile and leave state controls clickable", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/component-preview#VQ-C172");
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expectMatrixReady(page, "VQ-C172");
    const states = page.locator("#VQ-C172 .vq-preview-states");
    const reset = states.getByRole("button", { name: "默认", exact: true });
    for (const name of ["长片段", "已展开", "无元信息"]) {
        const state = states.getByRole("button", { name, exact: true });
        await state.press("Enter");
        await expect(state).toHaveAttribute("aria-pressed", "true");
        await expect
            .poll(() =>
                page.locator("#VQ-C172 .vq-preview-tile").evaluateAll((tiles) =>
                    tiles.map((tile) => {
                        const frame = tile.querySelector("iframe");
                        const host = (frame ? frame.contentDocument : tile)?.querySelector(".vq-library-sample");
                        const card = host?.shadowRoot?.querySelector(
                            'p:not([data-slot="inline-citation"])',
                        )?.parentElement;
                        if (!card || !host) return false;
                        const box = card.getBoundingClientRect();
                        const bounds = frame
                            ? { top: 0, left: 0, right: frame.clientWidth, bottom: frame.clientHeight }
                            : host.getBoundingClientRect();
                        return (
                            box.height > 0 &&
                            box.top >= bounds.top &&
                            box.left >= bounds.left &&
                            box.right <= bounds.right + 1 &&
                            box.bottom <= bounds.bottom + 1
                        );
                    }),
                ),
            )
            .toEqual([true, true, true, true]);
        await reset.click();
        await expect(reset).toBeFocused();
        await expect(reset).toHaveAttribute("aria-pressed", "true");
        await expect(page.locator('#VQ-C172 [data-slot="inline-citation"] button')).toHaveCount(2);
    }
    const marker = page.locator('#VQ-C172 [data-slot="inline-citation"] button').first();
    const snippet = page.locator('#VQ-C172 .vq-library-sample p:not([data-slot="inline-citation"])').first();
    const before = requirePresent(await marker.boundingBox());
    await marker.hover();
    await expect(snippet).toBeVisible();
    expect(await marker.boundingBox()).toEqual(before);
    await page.mouse.move(0, 0);
    await expect(snippet).toBeHidden();
    await states.getByRole("button").last().press("Tab");
    await expect(marker).toBeFocused();
    await expect(snippet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(snippet).toBeHidden();
    await expect(marker).toBeFocused();
});

test("embedded examples keep their own dialog, option and choice state", async ({ page }) => {
    await page.goto("/component-preview#VQ-C003");
    const variant = page.frameLocator('iframe[data-language="zh"][data-mode="dark"]');
    await variant.getByRole("button", { name: "表单弹窗" }).click();
    const dialog = variant.getByRole("dialog");
    await expect(dialog).toBeInViewport();
    await dialog.getByRole("textbox").fill("独立样例");
    await dialog.getByRole("button", { name: "保存" }).click();
    await expect(dialog).toBeHidden();
    await variant.getByRole("button", { name: "表单弹窗" }).click();
    await expect(dialog.getByRole("textbox")).toHaveValue("独立样例");
    await dialog.getByRole("button", { name: "取消" }).click();
    await expect(page.locator("iframe[data-modal]")).toHaveCount(0);
    await selectSection(page, "controls");
    const select = variant.getByRole("combobox", { name: "选择状态" });
    await expect(select).toBeVisible();
    // Bring the entire sample into view so its portaled option is clickable at 1280 × 800.
    await page.locator('iframe[data-language="zh"][data-mode="dark"]').scrollIntoViewIfNeeded();
    await select.click();
    await variant.getByRole("option", { name: "暂停" }).click();
    await expect(variant.getByRole("combobox")).toContainText("暂停");
    await expect(page.getByRole("combobox")).toContainText("Ready");
    await selectSection(page, "choices");
    const first = variant.getByRole("checkbox").first();
    await first.press("Space");
    await expect(first).not.toBeChecked();
    await expect(page.getByRole("checkbox").first()).toBeChecked();
    await page.getByRole("tab", { name: "Radio buttons" }).click();
    await variant.getByRole("radio").first().press("ArrowRight");
    await expect(variant.getByRole("radio").last()).toBeChecked();
    await page.getByRole("tab", { name: "Switch", exact: true }).click();
    await variant.getByRole("switch").press("Space");
    await expect(variant.getByRole("switch")).not.toBeChecked();
    await expect(page.getByRole("switch")).toBeChecked();
    await page.getByRole("button", { name: "Dark mode", exact: true }).click();
    await expect(page.locator('.vq-preview-tile[data-mode="light"]').first()).toHaveCSS(
        "background-color",
        "rgb(255, 255, 255)",
    );
});

test("shared breadcrumbs and tab labels align across languages and themes", async ({ page }) => {
    await page.goto("/component-preview#VQ-C047");
    const crumb = page.locator(".vq-preview-demo:not([hidden]) .vq-breadcrumb");
    await expect(crumb.locator('[aria-current="page"]')).toHaveText("Breadcrumb");
    await crumb.getByRole("link", { name: "Navigation", exact: true }).click();
    await expect(page).toHaveURL(/#navigation$/);
    await expect(page.locator('.vq-preview-nav [aria-current="location"]')).toHaveText("Breadcrumb");
    await selectSection(page, "tab-controls");
    await expect(page.locator(".vq-preview-component-id")).toHaveText("VQ-C014");
    for (const number of ["014", "038", "048", "049", "050", "051"]) {
        await page.goto("/component-preview#VQ-C" + number);
        const example = page.locator(`.vq-preview-demo[data-number="VQ-C${number}"]:visible`);
        await expectTabContentGap(example.getByRole("tablist"), example.getByRole("tabpanel"));
        await expectTabContentGap(
            page.locator(".vq-preview-section > [role=tablist]"),
            page.locator(".vq-preview-section > [role=tabpanel]:visible"),
        );
        await expect
            .poll(() =>
                page.evaluate((id) => {
                    const frames = Array.from(document.querySelectorAll<HTMLIFrameElement>("iframe[data-preview]"));
                    const docs = [document, ...frames.map((frame) => frame.contentDocument)];
                    return (
                        docs.length === 4 &&
                        docs.every((doc) => {
                            const active = doc?.querySelector(".vq-preview-demo:not([hidden])");
                            if (
                                !doc ||
                                active?.getAttribute("data-number") !== id ||
                                !active.querySelector('[role="tab"]')
                            )
                                return false;
                            const tabs = Array.from(doc.querySelectorAll<HTMLElement>('button[role="tab"]')).filter(
                                (el) => el.offsetWidth,
                            );
                            const middle = (rect: DOMRect) => rect.top + rect.height / 2;
                            return tabs.every((tab) => {
                                const label = tab.querySelector(".vq-tab-label")?.getBoundingClientRect();
                                const icon = tab.querySelector("svg")?.getBoundingClientRect();
                                const b = tab.getBoundingClientRect();
                                return (
                                    !!label &&
                                    Math.abs(middle(label) - middle(b)) < 0.51 &&
                                    (!icon || Math.abs(middle(icon) - middle(b)) < 0.51) &&
                                    Math.abs((icon ?? label).left - b.left - (b.right - label.right)) < 1 &&
                                    (!icon ||
                                        Math.abs(label.left - icon.right - (tab.closest(".vq-grid-tabs") ? 8 : 6)) <
                                            0.51)
                                );
                            });
                        })
                    );
                }, "VQ-C" + number),
            )
            .toBe(true);
    }
});

test("preview state is synchronized while drafts and host operations stay local", async ({ page }) => {
    const requests: string[] = [];
    page.on("request", (request) => {
        if (new URL(request.url()).pathname.startsWith("/api/")) requests.push(request.url());
    });
    await page.goto("/component-preview#VQ-C019");
    const state = page.getByRole("group", { name: "Preview state" });
    await state.getByRole("button", { name: "Loading" }).click();
    await expect(page.locator(".vq-analytics-plot .vq-spinner")).toBeVisible();
    const mirror = page.frameLocator('iframe[data-language="zh"][data-mode="dark"]');
    await expect(mirror.locator(".vq-analytics-plot .vq-spinner")).toBeVisible();
    await state.getByRole("button", { name: "No data" }).click();
    await expect(page.locator('.vq-analytics-message[role="status"]')).toBeVisible();
    await state.getByRole("button", { name: "Error" }).click();
    await mirror.getByRole("alert").getByRole("button").click();
    await expect(page.locator(".recharts-area-curve")).toBeVisible();
    await page.goto("/component-preview#VQ-C030");
    await state.getByRole("button", { name: "Invalid" }).click();
    await expect(mirror.locator(".vq-preview-demo:not([hidden]) input")).toHaveAttribute("aria-invalid", "true");
    await page.goto("/component-preview#VQ-C068");
    const sample = page.locator(".vq-preview-demo:not([hidden])");
    await expect(sample.locator(".vq-agent-send")).toBeDisabled();
    await sample.locator("textarea").fill("Demo only");
    await sample.locator(".vq-agent-send").click();
    await expect(sample.locator("textarea")).toHaveValue("");
    await expect(sample.locator(".vq-agent-send")).toBeDisabled();
    await state.getByRole("button", { name: "No data" }).click();
    await expect(sample.getByText("No messages yet.")).toBeVisible();
    await page.goto("/component-preview#VQ-C066");
    await sample.locator(".vq-agent-message-actions button").click();
    await expect(sample.getByRole("button", { name: "Restore example" })).toBeVisible();
    expect(requests).toEqual([]);
});

test("isolated library examples stay in the intended chapters", async ({ page }) => {
    await page.goto("/component-preview#VQ-C072");
    const sections = page.locator(".vq-preview-nav section");
    await expect(sections.first().getByRole("button", { name: "TailAdmin" })).toHaveAttribute("aria-expanded", "true");
    await expect(sections.last().getByRole("button", { name: /^Agent/ })).toHaveCount(3);
    const sample = page.locator(".vq-preview-demo:not([hidden])");
    await sample.getByRole("button", { name: "Details" }).click();
    await expect(sample.getByText("11 of 12 test cases passed.")).toBeVisible();
    await page.goto("/component-preview#VQ-C093");
    const mirror = page.frameLocator('iframe[data-language="zh"][data-mode="dark"]');
    await expect(sample.getByText("Draft persistence design")).toBeVisible();
    await expect(mirror.getByText("草稿持久化设计")).toBeVisible();
    await page.getByRole("group", { name: "Preview state" }).getByRole("button", { name: "Empty" }).click();
    await expect(sample.getByText("Draft persistence design")).toBeHidden();
    await expect(sections.last().locator('[aria-current="location"]')).toHaveText("History");
});

test("navigation, lookup, pagination and validation previews use local state", async ({ page }) => {
    const demo = page.locator(".vq-preview-demo:not([hidden])");
    await page.goto("/component-preview#VQ-C195");
    const toggle = demo.getByRole("button", { name: "Navigation" });
    await toggle.click();
    await expect(demo.getByRole("link")).toHaveCount(0);
    await toggle.click();
    await demo.getByRole("link", { name: "Tabs" }).click();
    await expect(page).toHaveURL(/#VQ-C014$/);
    await page.goto("/component-preview#VQ-C196");
    await demo.getByRole("button", { name: "Dropdown menu" }).click();
    await page.getByRole("menuitem", { name: "Details" }).click();
    await expect(page.getByRole("menuitem", { name: "Details" })).toBeHidden();
    await expect(demo.getByRole("status")).toHaveCount(0);
    await page.goto("/component-preview#VQ-C197");
    await demo.getByRole("searchbox").fill("tab");
    await expect(demo.getByRole("searchbox")).toHaveValue("tab");
    await expect(demo.getByRole("status")).toHaveCount(0);
    const states = page.getByRole("group", { name: "Preview state" });
    for (const id of [198, 199]) {
        await page.goto("/component-preview#VQ-C" + id);
        await expect(demo).toHaveAttribute("data-number", "VQ-C" + id);
        await demo.getByRole("button", { name: "2", exact: true }).click();
        await expect(demo.locator('[aria-current="page"]')).toHaveText("2");
        await states.getByRole("button", { name: "In progress" }).click();
        await expect(demo.locator("button:enabled")).toHaveCount(0);
    }
    await page.goto("/component-preview#VQ-C200");
    await states.getByRole("button", { name: "Invalid" }).click();
    await expect(demo.getByRole("textbox")).toHaveAccessibleDescription("Enter an example name.");
});

test("the Agent map uses local tiles and lets users select a stop", async ({ page, baseURL }) => {
    const origin = new URL(requirePresent(baseURL)).origin;
    const outside: string[] = [];
    page.on("request", (request) => {
        const target = new URL(request.url());
        if (target.protocol.startsWith("http") && target.origin !== origin) outside.push(target.href);
    });
    await page.goto("/component-preview#VQ-C194");
    const map = page.locator('[data-slot="geo-map"]');
    await expect(map.locator(".leaflet-tile-loaded").first()).toBeVisible({ timeout: 25_000 });
    const stop = map.locator("ol").getByRole("button", { name: /University Museum/ });
    await stop.click();
    await expect(stop).toHaveAttribute("aria-current", "true");
    await page.getByRole("group", { name: "Preview state" }).getByRole("button", { name: "No places" }).click();
    await expect(map.locator("ol li")).toHaveCount(0);
    expect(outside).toEqual([]);
});

test("two-level navigation replaces category tabs and separates table filters from breadcrumbs", async ({ page }) => {
    await page.goto("/component-preview#VQ-C047");
    const nav = page.locator(".vq-preview-nav");
    const main = page.getByRole("main");
    await expect(nav.locator('[aria-current="location"]')).toHaveText("Breadcrumb");
    await expect(nav.getByRole("link")).toHaveText(["Breadcrumb", "Sidebar group", "Dropdown menu", "Tabs"]);
    await expect(main.getByRole("tablist")).toHaveCount(0);
    const section = nav.getByRole("button", { name: "Navigation", exact: true });
    await expect(section).toHaveCSS("font-size", "12px");
    await section.click();
    await expect(section).toHaveAttribute("aria-expanded", "false");
    await expect(nav.getByRole("link")).toHaveCount(0);
    await page.getByRole("banner").getByRole("button", { name: "中文" }).click();
    await expect(nav.getByRole("heading")).toHaveText(["浏览器", "桌面端"]);
    await selectSection(page, "filters");
    await expect(nav.getByRole("link")).toHaveText(["表格", "表格筛选", "表格搜索", "标准分页"]);
    await expect(main.getByRole("tablist")).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "表格筛选" })).toHaveCSS("font-size", "12px");
    await expect(page.locator(".vq-preview-component-id")).toHaveText("VQ-C055");
    const sample = page.locator(".vq-preview-demo:not([hidden])");
    await expect(sample.getByRole("button")).toHaveCount(2);
    await expect(sample.getByRole("status")).toHaveCount(0);
    await expect(page.frameLocator('iframe[data-language="en"][data-mode="dark"]').getByRole("status")).toHaveCount(0);
    await page.getByRole("group", { name: "预览状态" }).getByRole("button", { name: "没有数据" }).click();
    await expect(sample.getByRole("status")).toBeVisible();
    await sample.getByRole("button", { name: "查看全部" }).click();
    await expect(sample.getByRole("status")).toHaveCount(0);
    await page.goBack();
    await expect(nav.locator('[aria-current="location"]')).toHaveText("面包屑");
    await expect(nav.locator('[aria-current="location"]')).toBeVisible();
});

test("translated demos preserve Chinese search, mentions, runtime messages and language switches", async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto("/component-preview#VQ-C094");
    const demo = page.locator(".vq-preview-demo:not([hidden])");
    const zh = page.frameLocator('iframe[data-language="zh"][data-mode="dark"]');
    await expect(demo.getByText("63 candidates, graded")).toBeVisible();
    await zh.locator('input[placeholder="搜索会话"]').fill("草稿");
    await expect(zh.getByText("跨会话恢复草稿", { exact: true })).toBeVisible();
    await expect(zh.getByText("已评估 63 个候选项")).toHaveCount(0);
    await page.getByRole("banner").getByRole("button", { name: "中文" }).click();
    await expect(demo.getByText("已评估 63 个候选项")).toBeVisible();
    await page.goto("/component-preview#VQ-C109");
    await demo.getByRole("textbox").fill("请 @马");
    await demo.getByText("马拉", { exact: true }).click();
    await expect(demo.getByRole("textbox")).toHaveValue("请 @马拉 ");
    await page.goto("/component-preview#VQ-C096");
    await expect(demo).toHaveAttribute("data-number", "VQ-C096");
    const states = page.locator(".vq-preview-states button");
    await states.nth(1).click();
    await expect(demo).toContainText("夜间导出任务为什么失败了？", { timeout: 25_000 });
    await expect(
        page
            .frameLocator('iframe[data-language="en"][data-mode="light"]')
            .getByText("Why did the nightly export job fail?"),
    ).toBeVisible();
    await page.goto("/component-preview#VQ-C120");
    await expect(demo).toHaveAttribute("data-number", "VQ-C120");
    await states.last().click();
    await expect(demo).toContainText("最新版本包含以下变化");
    await page.goto("/component-preview#VQ-C189");
    await expect(demo).toHaveAttribute("data-number", "VQ-C189");
    await states.nth(3).click();
    await expect(demo.frameLocator("iframe").getByText("注册表单")).toBeVisible();
});

test("four search samples omit result summaries and file controls follow each sample language", async ({ page }) => {
    await page.goto("/component-preview#VQ-C197");
    const visible = ".vq-preview-demo:not([hidden])";
    const examples = [
        page.locator(visible),
        ...["en-dark", "zh-light", "zh-dark"].map((pair) => {
            const [language, mode] = pair.split("-");
            return page.frameLocator(`iframe[data-language="${language}"][data-mode="${mode}"]`).locator(visible);
        }),
    ];
    for (const sample of examples) {
        await expect(sample.getByRole("searchbox")).toBeVisible({ timeout: 20_000 });
        await expect(sample.getByRole("status")).toHaveCount(0);
        await expect(sample).not.toContainText(/Tables|表格/);
    }
    await page.getByRole("group", { name: "Preview state" }).getByRole("button", { name: "No data" }).click();
    for (const sample of examples) await expect(sample.getByRole("status")).toBeVisible();
    await page.goto("/component-preview#VQ-C054");
    for (const [i, sample] of examples.entries()) {
        await expect(sample.locator(".vq-preview-file")).toContainText(i < 2 ? "No file chosen" : "未选择文件");
        await expect(sample.locator(".vq-preview-file")).toContainText(i < 2 ? "Choose files" : "选择文件");
    }
    await examples[2]
        .locator("input[type=file]")
        .setInputFiles({ name: "草稿.txt", mimeType: "text/plain", buffer: Buffer.from("test") });
    await expect(examples[2]).toContainText("草稿.txt");
    await expect(examples[3]).toContainText("未选择文件");
});

test("the top breadcrumb follows the sidebar, variants, language and history", async ({ page }) => {
    const trail = page.locator(".vq-breadcrumb-row .vq-breadcrumb");
    const items = trail.locator("li");
    const current = page.locator('.vq-preview-nav [aria-current="location"]');
    await page.goto("/component-preview#VQ-C047");
    await expect(items).toHaveText(["Home", "Component preview", "Browser", "Navigation", "Breadcrumb"]);
    await expect(trail.locator('[aria-current="page"]')).toHaveText("Breadcrumb");
    await selectSection(page, "buttons");
    await page.getByRole("tab", { name: "Secondary button", exact: true }).click();
    await expect(items).toHaveText(["Home", "Component preview", "Browser", "Actions", "Buttons", "Secondary button"]);
    await trail.getByRole("link", { name: "Buttons", exact: true }).click();
    await expect(items.last()).toHaveText("Primary button");
    await page.goBack();
    await expect(items.last()).toHaveText("Secondary button");
    await page.getByRole("banner").getByRole("button", { name: "中文" }).click();
    await expect(items).toHaveText(["首页", "组件预览", "浏览器", "操作按钮", "按钮", "次要按钮"]);
    await page.goto("/component-preview#VQ-C093");
    await expect(items).toHaveText(["首页", "组件预览", "桌面端", "Agent · 对话", "会话浏览", "会话列表"]);
    await expect(current).toHaveText("会话浏览");
    await page.goBack();
    await expect(current).toHaveText("按钮");
    await expect(items.last()).toHaveText("次要按钮");
    await page.goForward();
    await expect(items.last()).toHaveText("会话列表");
    await page.reload();
    await expect(items.last()).toHaveText("会话列表");
    await trail.getByRole("link", { name: "组件预览" }).click();
    await expect(page).toHaveURL(/\/component-preview$/);
    await expect(current).toHaveText("弹窗");
});

test("preview actions move keyboard focus when their trigger is removed or disabled", async ({ page }) => {
    await page.goto("/component-preview#VQ-C004");
    const preview = page.locator(".vq-preview-demo:not([hidden])");
    const remove = preview.getByRole("button", { name: "Remove example" });
    await remove.press("Enter");
    await page.getByRole("dialog").getByRole("button", { name: "Confirm" }).press("Enter");
    await expect(remove).toBeDisabled();
    const restore = preview.getByRole("button", { name: "Restore example" });
    await expect(restore).toBeFocused();
    await page.goto("/component-preview#VQ-C009");
    await expect(restore).toHaveCount(0);
    await page.goBack();
    await expect(restore).toBeVisible();
    await restore.focus();
    await page.keyboard.press("Space");
    await expect(restore).toHaveCount(0);
    await expect(remove).toBeFocused();

    await page.goto("/component-preview#VQ-C050");
    await preview.getByRole("tab", { name: "Details" }).press("Enter");
    const reset = preview.getByRole("button", { name: "Reset to overview" });
    await reset.press("Enter");
    await expect(reset).toBeDisabled();
    await expect(preview.getByRole("tab", { name: "Overview", selected: true })).toBeFocused();

    await page.goto("/component-preview#VQ-C052");
    await preview.getByRole("button", { name: "Retry" }).press("Space");
    await expect(preview.getByRole("alert")).toHaveCount(0);
    const result = preview.getByRole("status");
    await expect(result).toHaveText("The example operation is complete.");
    await expect(result).toBeFocused();
});

for (const [number, slot, label] of [
    ["VQ-C147", "background-inbox", /Audit the adapters|核查适配器差异/],
    ["VQ-C168", "memory-chips", /Prefers TypeScript|偏好 TypeScript/],
    ["VQ-C185", "canvas-split", /Close the canvas|关闭画布/],
] as const) {
    test(`${number} removes only the selected item in the active example`, async ({ page }) => {
        await page.goto(`/component-preview#${number}`);
        await expectMatrixReady(page, number);
        const sample = `[data-number="${number}"] [data-slot="${slot}"]`;
        const button = page.locator(sample).getByRole("button", { name: label });
        await button.press("Enter");
        await expect(button).toHaveCount(0);
        if (number === "VQ-C185") {
            await expect(page.locator(sample).locator('[data-slot="canvas-split-document"]')).toHaveCount(0);
            await expect(page.locator(sample).locator('[data-slot="canvas-split-thread"]')).toBeVisible();
        } else {
            await expect(page.locator(sample).getByRole("button").first()).toBeVisible();
        }
        for (let index = 0; index < 3; index++) {
            const copy = page.frameLocator("iframe[data-preview]").nth(index).locator(sample);
            await expect(copy.getByRole("button", { name: label })).toHaveCount(1);
        }
    });
}

test("the active map turn follows keyboard selection until the sample is reset", async ({ page }) => {
    await page.goto("/component-preview#VQ-C096");
    await expectMatrixReady(page, "VQ-C096");
    const turns = page.locator('[data-number="VQ-C096"] [data-slot="conversation-map"] button');
    await turns.nth(3).press("Enter");
    await expect(turns.nth(3)).toHaveAttribute("aria-current", "true");
    await turns.first().press("Space");
    await expect(turns.first()).toHaveAttribute("aria-current", "true");
    await expect(turns.nth(3)).not.toHaveAttribute("aria-current", "true");
});

test("local preview actions preserve literal searches in all three Chinese empty results", async ({ page }) => {
    test.setTimeout(90_000);
    for (const number of ["VQ-C094", "VQ-C115", "VQ-C116"]) {
        await page.goto(`/component-preview#${number}`);
        await expectMatrixReady(page, number);
        const zh = page.frameLocator('iframe[data-language="zh"][data-mode="dark"]');
        const sample = zh.locator(`[data-number="${number}"]`);
        await sample.getByRole("combobox").fill("thread");
        await expect(sample.getByRole("combobox")).toHaveValue("thread");
        await expect(sample).toContainText("“thread”");
        await expect(page.locator(`[data-number="${number}"]`).getByRole("combobox")).toHaveValue("");
    }
});

test("local preview action keeps long messages reachable and respects the reader's scroll position", async ({
    page,
}) => {
    test.setTimeout(60_000);
    await page.goto("/component-preview#VQ-C100");
    await expectMatrixReady(page, "VQ-C100");
    await page.locator("#VQ-C100 .vq-preview-states button").last().click();
    const history = page.getByRole("region", { name: "Conversation history" });
    await expect(history).toHaveCSS("overflow-y", "auto");
    await expect.poll(() => history.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
    await history.press("Home");
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(0);
    await history.press("End");
    await expect.poll(() => history.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);

    const chinese = page
        .frameLocator('iframe[data-language="zh"][data-mode="dark"]')
        .getByRole("region", { name: "会话历史" });
    await expect(chinese).toContainText("按 Home 或 End");
    await expect.poll(() => chinese.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
    await chinese.press("Home");
    await expect.poll(() => chinese.evaluate((el) => el.scrollTop)).toBe(0);
    await chinese.press("End");
    await expect.poll(() => chinese.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);

    await page.locator("#VQ-C100 .vq-preview-states button").first().click();
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await history.press("Home");
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(0);
    const jump = page.locator('[data-slot="scroll-anchor"]').getByRole("button", { name: /new message/ });
    await expect(jump).toBeVisible();
    await expect(history).toContainText("ScrollToBottom primitive", { timeout: 15_000 });
    await expect(jump).toHaveText(/^(1 new message|[2-9] new messages)$/);
    expect(await history.evaluate((el) => el.scrollTop)).toBe(0);
    await jump.press("Enter");
    await expect(jump).toHaveCount(0);
    await expect.poll(() => history.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
});

test("local preview action finds only matching excerpts and resets the hit position on edit", async ({ page }) => {
    await page.goto("/component-preview#VQ-C095");
    await expectMatrixReady(page, "VQ-C095");
    for (const language of ["en", "zh"]) {
        const en = language === "en";
        const panel = en ? page : page.frameLocator('iframe[data-language="zh"][data-mode="dark"]');
        const search = panel.locator('[data-slot="conversation-search"]');
        const field = search.getByRole("textbox");
        const next = search.getByRole("button").last();
        await next.press("Enter");
        await expect(search).toContainText("2/3");
        await field.fill("zz-no-match");
        await expect(search.getByRole("status")).toHaveText(en ? "No matches" : "没有匹配项");
        await expect(next).toBeDisabled();
        await field.fill(en ? "regression" : "回归测试");
        await expect(search).toContainText("1/1");
        await expect(search.getByRole("status")).toHaveCount(0);
        await field.fill(en ? "DRAFT" : "草稿");
        await expect(search).toContainText("1/3");
        await search.getByRole("button").first().press("Enter");
        await expect(search).toContainText("3/3");
    }
});

test("local preview action ends the simulated call in the selected panel", async ({ page }) => {
    await page.goto("/component-preview#VQ-C131");
    await expectMatrixReady(page, "VQ-C131");
    const en = page.locator('[data-number="VQ-C131"]');
    const zh = page.frameLocator('iframe[data-language="zh"][data-mode="dark"]').locator('[data-number="VQ-C131"]');
    await en.getByRole("button", { name: "End the call" }).press("Enter");
    await expect(en.getByRole("status")).toHaveText("Call ended");
    await expect(en.getByRole("button")).toHaveCount(0);
    await zh.getByRole("button", { name: "结束通话" }).click();
    await expect(zh.getByRole("status")).toHaveText("通话已结束");
});

test("local preview action inserts a selected prompt and restores command search", async ({ page }) => {
    await page.goto("/component-preview#VQ-C115");
    await expectMatrixReady(page, "VQ-C115");
    const demo = page.locator(".vq-preview-demo:not([hidden])");
    const input = demo.getByRole("combobox");
    await input.fill("changeset");
    await input.press("ArrowDown");
    await expect(demo.getByRole("option")).toHaveAttribute("aria-selected", "true");
    await input.press("Enter");
    const draft = demo.getByRole("textbox");
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue(/changeset for \{package\}/);
    await draft.press("Escape");
    await expect(input).toHaveValue("changeset");
    await page.goto("/component-preview#VQ-C116");
    await expectMatrixReady(page, "VQ-C116");
    await input.fill("thread");
    await input.press("ArrowDown");
    await input.press("Enter");
    await expect(input).toHaveValue("Search threads");
    await expect(demo.getByRole("option")).toHaveCount(1);
    await input.press("Escape");
    await expect(input).toHaveValue("");
    await expect(demo.getByRole("option")).toHaveCount(5);
});

test("regeneration remembers the selected model only in the active preview tile", async ({ page }) => {
    await page.goto("/component-preview#VQ-C107");
    await expectMatrixReady(page, "VQ-C107");
    const menu = page.locator('[data-slot="regenerate-menu"]');
    const toggle = menu.getByRole("button", { name: "Regenerate with a different model" });
    const haiku = menu.getByRole("button", { name: /Haiku/ });
    await haiku.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toBeFocused();
    await toggle.press("Enter");
    await expect(haiku).toContainText("current");
    await expect(menu.getByRole("button", { name: /Sonnet/ })).not.toContainText("current");
    const other = page.frameLocator('iframe[data-language="zh"][data-mode="dark"]');
    await expect(other.getByRole("button", { name: /Sonnet/ })).toContainText("当前");
    await haiku.press("Escape");
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("avatar hints show the full name and stay absent for the empty fallback", async ({ page, baseURL }) => {
    const blocked = await restrictPreviewReads(page, requirePresent(baseURL));
    await page.clock.install();
    await page.goto("/component-preview#VQ-C015");
    await expectMatrixReady(page, "VQ-C015");
    const samples = [page, ...[0, 1, 2].map((i) => page.frameLocator("iframe[data-preview]").nth(i))];
    const states = page.getByRole("group", { name: "Preview state" });
    for (const sample of samples) {
        const avatar = sample.locator('[data-number="VQ-C015"] .vq-avatar');
        const zh = (await sample.locator("html").getAttribute("lang"))?.startsWith("zh");
        await expect(avatar).toHaveText(zh ? "林" : "A");
        await avatar.hover();
        await expect(sample.getByRole("tooltip")).toHaveText(zh ? "林晓" : "Alex Li");
    }
    await states.getByRole("button", { name: "No data" }).click();
    for (const sample of samples) {
        const avatar = sample.locator('[data-number="VQ-C015"] .vq-avatar');
        await expect(avatar).toHaveText("?");
        await avatar.hover();
        // Advance past the shared tooltip delay before checking that no empty bubble appeared.
        await page.clock.runFor(500);
        await expect(sample.locator(".vq-tooltip")).toHaveCount(0);
        await expect(avatar).not.toHaveAttribute("aria-describedby");
    }
    await states.getByRole("button", { name: "Default" }).click();
    await page.locator('[data-number="VQ-C015"] .vq-avatar').hover();
    await expect(page.getByRole("tooltip")).toHaveText("Alex Li");
    expect(blocked).toEqual([]);
});

test("message actions copy the visible reply and retry after clipboard denial", async ({ page, baseURL }) => {
    const blocked = await restrictPreviewReads(page, requirePresent(baseURL));
    await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
                async writeText(value: string) {
                    const data = document.documentElement.dataset;
                    if (!data.replyDenied) {
                        data.replyDenied = "true";
                        throw new DOMException("Denied", "NotAllowedError");
                    }
                    data.replyCopy = value;
                },
            },
        });
    });
    await page.goto("/component-preview#VQ-C101");
    await expectMatrixReady(page, "VQ-C101");
    for (const sample of [page, ...[0, 1, 2].map((i) => page.frameLocator("iframe[data-preview]").nth(i))]) {
        const html = sample.locator("html");
        const zh = (await html.getAttribute("lang"))?.startsWith("zh");
        const reply = zh ? "三个工作区的报告都已生成。" : "Reports are ready for all three workspaces.";
        const button = sample.getByRole("button", { name: zh ? "复制回复" : "Copy response", exact: true });
        await expect(html).not.toHaveAttribute("data-reply-denied");
        await button.press("Enter");
        const error = sample.getByRole("alert");
        await expect(error).toHaveText(zh ? "无法复制，请重试" : "Could not copy. Try again");
        await expect(button).toBeFocused();
        await expect(sample.getByText(reply, { exact: true })).toBeVisible();
        await button.click();
        await expect(html).toHaveAttribute("data-reply-copy", reply);
        await expect(error).toHaveCount(0);
        await expect(sample.getByRole("button", { name: zh ? "已复制回复" : "Copied response" })).toBeVisible();
    }
    expect(blocked).toEqual([]);
});

for (const language of ["en", "zh"]) {
    test(`local composer attachments preserve drafts and stay inside one sample (${language})`, async ({
        page,
        baseURL,
    }) => {
        test.setTimeout(90_000);
        const blocked = await restrictPreviewReads(page, requirePresent(baseURL));
        let fileChoosers = 0;
        page.on("filechooser", () => fileChoosers++);
        const zh = language === "zh";
        const other = page.frameLocator('iframe[data-language="zh"][data-mode="dark"]');
        for (const number of ["VQ-C109", "VQ-C110", "VQ-C111", "VQ-C113"]) {
            await page.goto(`/component-preview#${number}`);
            await expectMatrixReady(page, number);
            const selector = `[data-number="${number}"]`;
            const sample = (zh ? other : page).locator(selector);
            const input = sample.getByRole("textbox");
            const add = sample.getByRole("button", { name: zh ? "添加附件" : /^Add (an )?attachment$/ });
            const remove = sample.getByRole("button", { name: zh ? "移除 sample.txt" : "Remove sample.txt" });
            const file = sample.getByText("sample.txt", { exact: true });
            const draft = zh ? "保留草稿" : "Keep this draft";
            if (number === "VQ-C113") {
                for (const name of zh
                    ? ["总结", "解释代码", "编写测试", "排查错误"]
                    : ["Summarize", "Explain code", "Write tests", "Find a bug"]) {
                    await sample.getByRole("button", { name, exact: true }).click();
                    await expect(input).toHaveValue(name);
                }
            }
            await input.fill(draft);
            await add.press("Enter");
            await expect(file, number).toBeVisible();
            await expect(remove).toBeFocused();
            await expect(add).toBeDisabled();
            await expect(input).toHaveValue(draft);
            await expect((zh ? page : other).locator(selector).getByText("sample.txt")).toHaveCount(0);
            await remove.press("Space");
            await expect(file).toHaveCount(0);
            await expect(add).toBeFocused();
            await expect(input).toHaveValue(draft);
            await add.click();
            await expect(file).toBeVisible();
            await remove.click();
            await expect(input).toHaveValue(draft);
            await add.click();
            await expect(file).toBeVisible();
            await input.fill("");
            await expect(sample.getByRole("button", { name: /^(Send( message)?|发送(消息)?)$/ })).toBeDisabled();
            await input.press("Enter");
            await expect(file).toBeVisible();
            await input.fill(draft);
            if (number === "VQ-C109" || number === "VQ-C111") {
                await input.fill(number === "VQ-C109" ? "@" : "/");
                await input.press("Enter");
                await expect(input).toHaveValue(number === "VQ-C109" ? /^@.+ $/ : /^\/.+ $/);
                await expect(file).toBeVisible();
                await input.fill(draft);
            }
            if (zh) await input.press("Enter");
            else await sample.getByRole("button", { name: /^Send( message)?$/ }).click();
            await expect(file).toHaveCount(0);
            await expect(input).toHaveValue("");
            await expect(add).toBeEnabled();
        }
        expect(fileChoosers).toBe(0);
        expect(blocked).toEqual([]);
    });
}

test("canvas and terminal retry copying and ignore a delayed denial", async ({ page, baseURL }) => {
    const blocked = await restrictPreviewReads(page, requirePresent(baseURL));
    await page.addInitScript(() => {
        const attempts = new Map<string, number>();
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
                async writeText(value: string) {
                    const count = (attempts.get(location.hash) ?? 0) + 1;
                    attempts.set(location.hash, count);
                    if (count === 2) {
                        await new Promise<void>((resolve) => {
                            window.addEventListener("finish-old-copy", () => resolve(), { once: true });
                        });
                    } else if (count > 2) {
                        document.documentElement.dataset.copiedValue = value;
                        return;
                    }
                    throw new DOMException("Denied", "NotAllowedError");
                },
            },
        });
    });
    for (const canvas of [true, false]) {
        const id = canvas ? "VQ-C185" : "VQ-C150";
        await page.goto(`/component-preview#${id}`);
        await expectMatrixReady(page, id);
        const tile = page.locator(`[data-number="${id}"]`);
        const lines = tile.locator(
            canvas ? '[data-slot="canvas-split-line"]' : '[data-slot="terminal-block"] div[id] > div',
        );
        await expect(lines).toHaveCount(canvas ? 4 : 5);
        const value = (await lines.allInnerTexts()).join(canvas ? "\n\n" : "\n");
        const copy = tile.getByRole("button", { name: canvas ? "Copy migration-0.14.md" : "Copy output" });
        const failure = tile.getByRole("alert");
        await copy.click();
        await expect(failure).toHaveText("Could not copy. Try again");
        await copy.press("Enter");
        await expect(failure).toHaveCount(0);
        await copy.press("Enter");
        await expect(page.locator("html")).toHaveAttribute("data-copied-value", value);
        await page.evaluate(async () => {
            window.dispatchEvent(new Event("finish-old-copy"));
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        });
        await expect(failure).toHaveCount(0);
    }
    expect(blocked).toEqual([]);
});

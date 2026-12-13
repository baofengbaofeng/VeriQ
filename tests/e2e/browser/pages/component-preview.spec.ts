import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { resizeDrawer } from "../support/resize-drawer";
import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        if (!localStorage.getItem("veriq.language")) localStorage.setItem("veriq.language", "en");
        if (!localStorage.getItem("veriq.theme")) localStorage.setItem("veriq.theme", "light");
    });
});

test("the component index uses nested keyboard tabs and stable numbered links", async ({ page }) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/component-preview");
    const nav = page.getByRole("navigation", { name: "Preview sections" });
    const links = nav.getByRole("link");
    await expect(links).toHaveCount(8);
    const symbols = await links.locator("use").evaluateAll((icons) => icons.map((icon) => icon.getAttribute("href")));
    expect(new Set(symbols).size).toBe(8);
    const header = page.getByRole("banner");
    await expect(header.getByRole("button", { name: "English", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(header.getByRole("button", { name: "中文", exact: true })).toHaveAttribute("aria-pressed", "false");
    await expect(header.locator('button use[href$="#locale-zh"]')).toBeVisible();
    await expect(header.locator('button use[href$="#locale-en"]')).toBeVisible();

    const primary = page.getByRole("tablist", { name: "Component categories" });
    await expect(primary.getByRole("tab")).toHaveText(["Dialogs", "Confirmation", "Drawers", "Tables"]);
    const dialogs = primary.getByRole("tab", { name: "Dialogs", exact: true });
    await expect(dialogs).toHaveCSS("border-bottom-width", "2px");
    await dialogs.focus();
    await dialogs.press("ArrowRight");
    const confirmation = primary.getByRole("tab", { name: "Confirmation", exact: true });
    await expect(confirmation).toBeFocused();
    await expect(dialogs).toHaveAttribute("aria-selected", "true");
    await confirmation.press("Enter");
    await expect(page.getByRole("button", { name: "Remove example", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Form dialog", exact: true })).toBeHidden();

    await primary.getByRole("tab", { name: "Tables", exact: true }).click();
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

test("Analytics chart uses the demo period track and selected surface in both themes", async ({ page }) => {
    await page.goto("/component-preview#VQ-C019");
    const chart = page.getByRole("region", { name: "Activity trend" });
    await expect(chart.getByRole("heading")).toHaveCount(0);
    await expect(chart.locator(".vq-analytics-plot")).toHaveCSS("height", "250px");
    const periods = chart.getByRole("group", { name: "Statistics period" });
    const week = periods.getByRole("button", { name: "7 days", exact: true });
    await week.click();
    await expect(week).toHaveAttribute("aria-pressed", "true");
    await expect(week).toHaveCSS("height", "32px");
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
    const numbers = Array.from({ length: 21 }, (_, index) => `VQ-C${String(index + 1).padStart(3, "0")}`);
    for (const number of numbers) {
        await page.goto(`/component-preview#${number}`);
        const link = page.getByRole("link", { name: number, exact: true });
        await expect(link).toBeVisible();
        await expect(link).toHaveAttribute("href", `/component-preview#${number}`);
    }
    await expect(page.locator(".vq-preview-component-id")).toHaveCount(numbers.length);
    await page.goBack();
    await expect(page.getByRole("link", { name: "VQ-C020", exact: true })).toBeVisible();
    await page.goto("/component-preview#VQ-C018");
    await expect(page.getByRole("link", { name: "VQ-C018", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Compare changes", exact: true })).toHaveAttribute(
        "aria-selected",
        "true",
    );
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
    await expect(lines).toHaveCSS("font-size", "12px");
    await expect(lines).toHaveCSS("font-family", /monospace/i);
    await editor.press("ControlOrMeta+a");
    await page.keyboard.insertText('{"name":"Updated example"}');
    await expect(lines).toContainText("Updated example");
    await page.getByRole("tab", { name: "Compare changes", exact: true }).click();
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
    await expect(sidebarLink).toHaveCSS("font-size", "14px");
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
    await expect(search.locator("..")).toHaveCSS("padding-left", "5px");
    await expect(search.locator("..")).toHaveCSS("padding-right", "5px");
    await page.getByRole("link", { name: "Form controls", exact: true }).click();
    await expect(combobox).toHaveCSS("font-size", "12px");
    await expect(combobox).toHaveCSS("font-family", reference);
    const select = page.getByRole("combobox", { name: "Select status" });
    for (const control of [select, combobox.locator("..")]) {
        await expect(control).toHaveCSS("height", "36px");
        await expect(control).toHaveCSS("padding-left", "5px");
        await expect(control).toHaveCSS("padding-right", "5px");
    }
    await page.getByRole("link", { name: "Tables", exact: true }).click();
    await page.getByRole("tab", { name: "Details table", exact: true }).click();
    const info = page.getByRole("table", { name: "Details table", exact: true });
    const label = info.getByRole("rowheader").first();
    await expect(label).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await label.hover();
    await expect(label).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(info.getByRole("cell").first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await page.getByRole("tab", { name: "Confirmation", exact: true }).click();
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
    await expect(nav.getByRole("link")).toHaveCount(8);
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
    await tables.click();
    await expect(page).toHaveURL(/#tables$/);
    await expect(tables).toHaveAttribute("aria-current", "location");
    await expect(page.getByRole("tab", { name: "Tables", exact: true })).toBeInViewport();
    await expect(page.getByRole("tab", { name: "Tables", exact: true })).toHaveAttribute("aria-selected", "true");
    await page.setViewportSize({ width: 1280, height: 800 });
    await nav.getByRole("link", { name: "Buttons", exact: true }).click();
    await page.getByRole("tab", { name: "Icon action", exact: true }).click();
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
    await page.getByRole("tab", { name: "Buttons", exact: true }).click();
    const disabled = page.getByRole("button", { name: "Disabled button", exact: true });
    await expect(disabled).toBeDisabled();
    await expect(disabled).toHaveCSS("cursor", "default");
    await tables.click();
    const loading = page.getByRole("table", { name: "Loading state", exact: true }).getByRole("status");
    await expect(loading).toHaveAccessibleName("Loading…");
    await expect(loading).toHaveText("");
    await expect(loading.locator("svg")).toBeVisible();
    await header.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByRole("heading", { name: "组件预览", level: 1 })).toBeVisible();
    await expect(page.getByRole("tab", { name: "表格", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await page.getByRole("tab", { name: "弹窗", exact: true }).click();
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
    async function expectDescriptionAlignment(dialog: ReturnType<typeof page.getByRole>) {
        const copy = dialog.locator(".vq-dialog-description");
        await expect(copy).toHaveCSS("text-align", "center");
        await copy.evaluate((element) => element.style.setProperty("max-inline-size", "96px"));
        await expect(copy).toHaveCSS("text-align", "start");
        await copy.evaluate((element) => element.style.removeProperty("max-inline-size"));
        await expect(copy).toHaveCSS("text-align", "center");
    }
    const feedback = page.getByRole("button", { name: "Waiting feedback", exact: true });
    await feedback.click();
    const waiting = page.getByRole("dialog", { name: "Operation feedback" });
    await expect(waiting).toBeVisible();
    await expect(waiting).toBeFocused();
    await expect(waiting.locator("h2")).toBeHidden();
    const success = page.getByRole("dialog", { name: "Operation succeeded" });
    await expect(success).toBeVisible();
    await expect(success).toBeFocused();
    await expect(success.locator("h2")).toBeVisible();
    await expect(success.locator(".vq-operation-message")).toHaveText("The example operation is complete");
    await expectDescriptionAlignment(success);
    await success.getByRole("button", { name: "OK" }).click();
    await expect(feedback).toBeFocused();

    await page.getByRole("button", { name: "Failure feedback", exact: true }).click();
    const failure = page.getByRole("dialog", { name: "Operation failed" });
    await expect(failure).toBeVisible();
    await expect(failure.locator("h2")).toBeVisible();
    await expect(failure.locator(".vq-operation-message")).toHaveText("Enter an example name, then try again");
    await expectDescriptionAlignment(failure);
    await failure.getByRole("button", { name: "OK" }).click();

    await page.getByRole("tab", { name: "Confirmation", exact: true }).click();
    await page.getByRole("button", { name: "Remove example", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "Remove example", exact: true });
    await expect(confirmation).toBeFocused();
    await expectDescriptionAlignment(confirmation);
    await confirmation.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(page.getByText("Example removed", { exact: true })).toBeVisible();

    await page.getByRole("tab", { name: "Dialogs", exact: true }).click();
    const action = page.getByRole("button", { name: "Action dialog", exact: true });
    await action.click();
    const actionDialog = page.getByRole("dialog", { name: "Action dialog" });
    await expectDescriptionAlignment(actionDialog);
    await actionDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByText("Example added to favorites", { exact: true })).toHaveCount(0);
    await action.click();
    await page.getByRole("dialog", { name: "Action dialog" }).getByRole("button", { name: "Add to favorites" }).click();
    await expect(page.getByText("Example added to favorites", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Form dialog", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Form dialog", exact: true });
    await form.getByRole("button", { name: "Save", exact: true }).click();
    const name = form.getByRole("textbox", { name: "Example name", exact: true });
    await expect(name).toHaveCSS("height", "36px");
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await name.fill("Preview draft");
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form).toBeHidden();
    await expect(page.getByText("Saved name: Preview draft", { exact: true })).toBeVisible();

    await page.getByRole("tab", { name: "Drawers", exact: true }).click();
    const opener = page.getByRole("button", { name: "Open drawer", exact: true });
    await opener.click();
    const drawer = page.getByRole("dialog", { name: "Drawer preview", exact: true });
    await expect(drawer).toHaveCSS("width", "375px");
    await expect(drawer).toBeFocused();
    const draft = drawer.getByRole("textbox", { name: "Draft note" });
    expect((await draft.boundingBox())?.height).toBeGreaterThan(36);
    await expect(draft).toHaveCSS("resize", "vertical");
    await draft.fill("Preserve this note\nIncluding the second line");
    await resizeDrawer(drawer, "wide");
    await resizeDrawer(drawer, "narrow");
    await expect(drawer).toHaveCSS("width", "375px");
    await expect(draft).toHaveValue("Preserve this note\nIncluding the second line");
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
    await page.getByRole("tab", { name: "Dialogs", exact: true }).click();
    await page.getByRole("tab", { name: "Drawers", exact: true }).click();
    await opener.click();
    await expect(draft).toHaveValue("Preserve this note\nIncluding the second line");
    await page.goBack();
    await expect(drawer).toBeHidden();
    await expect(action).toBeVisible();
    await page.goForward();
    await expect(drawer).toBeHidden();
    await opener.click();
    await expect(draft).toHaveValue("Preserve this note\nIncluding the second line");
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
    await expect(loading.getByRole("columnheader", { name: "ID" })).toBeVisible();
    await expect(empty.getByRole("status")).toHaveText("No examples yet");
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
    await expect(table.getByText("No matching examples", { exact: true })).toBeVisible();
    await area.getByRole("button", { name: "All", exact: true }).click();
    await expect(table.getByText("DEMO-01", { exact: true })).toBeVisible();
    const download = page.waitForEvent("download");
    await area.getByRole("button", { name: "Download", exact: true }).click();
    expect((await download).suggestedFilename()).toMatch(/\.csv$/u);
    await page.getByRole("link", { name: "Buttons", exact: true }).click();
    await page.getByRole("tab", { name: "Icon action", exact: true }).click();
    await page.getByRole("button", { name: "Icon action", exact: true }).click();
    await expect(page.getByText("Last action: Icon action", { exact: true })).toBeVisible();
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
    const combo = page.getByRole("combobox", { name: "Open example choices", exact: true });
    await combo.fill("DEMO-08");
    await page.getByRole("option", { name: "Synchronization 08", exact: true }).click();
    await expect(page.getByText("Selected example: DEMO-08", { exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Tabs", exact: true }).click();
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
    const status = page.getByRole("region", { name: "Status labels", exact: true });
    await expect(status.getByText("Ready", { exact: true })).toHaveAttribute("data-tone", "success");
    await expect(status.getByText("Active", { exact: true })).toHaveAttribute("data-tone", "accent");
    await status.getByRole("button", { name: "Change status", exact: true }).click();
    await expect(status.getByText("Paused", { exact: true })).toHaveAttribute("data-tone", "warning");

    await page.getByRole("link", { name: "Tables", exact: true }).click();
    await page.getByRole("tab", { name: "Searchable table", exact: true }).click();
    const area = page.getByRole("region", { name: "Searchable table", exact: true });
    const row = area.getByRole("row").filter({ hasText: "DEMO-01" });
    await row.getByRole("link", { name: "Open example DEMO-01", exact: true }).press("Enter");
    await expect(page).toHaveURL(/#status-labels$/u);
    await expect(page.getByRole("tabpanel", { name: "Status labels", exact: true })).toBeFocused();
    await expect(status.getByText("Paused", { exact: true })).toHaveAttribute("data-tone", "warning");

    await page.getByRole("link", { name: "Form controls", exact: true }).click();
    const combo = page.getByRole("combobox", { name: "Open example choices", exact: true });
    await combo.click();
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    await page.getByRole("option", { name: "Notification delivery 06", exact: true }).click();
    await expect(combo).toHaveValue("Notification delivery 06");
    await combo.click();
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(page.getByRole("option", { name: "Notification delivery 06", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(page.getByRole("option", { name: "Notification delivery 06", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(combo).toHaveValue("Notification delivery 06");

    await page.getByRole("button", { name: "Dark mode", exact: true }).click();
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByRole("combobox", { name: "打开样例选项", exact: true })).toHaveValue("消息投递 06");
    await page.getByRole("link", { name: "状态标签", exact: true }).click();
    await expect(page.getByRole("region", { name: "状态标签", exact: true }).getByText("暂停")).toHaveCSS(
        "background-color",
        "rgb(66, 51, 25)",
    );
    await page.getByRole("link", { name: "表格", exact: true }).click();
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

/**
 * The layout regression uses the browser to read actual dimensions, navigation state, and resource creation
 * results; the first run establishes an administrator through the real installation interface.
 * A single workspace serves only the creation regression; cases demonstrating font sizes access the existing
 * user list directly.
 */

import {
    chooseLanguage,
    chooseWorkspace,
    openWorkspaceMenu,
    workspaceOption,
    workspacePicker,
} from "../support/console-controls";
import { randomUUID } from "node:crypto";
import { expect, request, type Locator, type Page } from "@playwright/test";
import {
    test,
    acknowledgeOperation,
    closeResourceEditor,
    createResource,
    editorScope,
    replaceEditorJson,
    resourceCreateForm,
} from "../editor-fixture";
import { installed } from "../support/install-console";
import { withCleanup } from "../support/case-profile-cleanup";
import { installTemporaryQueryCleanup } from "../support/temporary-query-cleanup";

test.beforeEach(async ({ page }) => installed(page));
/**
 * Freeze the browser timer so the previous real menu's uninstall refocus lands after the new menu commits;
 * the old callback must not steal the new option's focus, without changing menu state, events, or product
 * wait budgets.
 */
test("reopened account menu retains focus when its previous menu returns focus", async ({ page }) => {
    await signIn(page);
    await page.goto("/agent");
    await expect(page.getByRole("heading", { name: "Test Agent", exact: true })).toBeVisible();
    const profile = page.getByRole("banner").locator(".vq-user-trigger");
    await profile.press("Enter");
    await page.getByRole("menuitem", { name: /^Language/ }).press("ArrowRight");
    await expect(page.getByRole("menuitemradio", { name: "English", exact: true })).toBeChecked();
    await page.clock.install({ time: new Date("2026-11-29T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-11-29T00:00:01Z"));
    await page.getByRole("menuitemradio", { name: "中文", exact: true }).press("Enter");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await profile.press("Enter");
    const account = page.getByRole("menuitem", { name: "账号设置", exact: true });
    await expect(profile).toHaveAttribute("aria-expanded", "true");
    await expect(account).toBeFocused();
    await page.clock.runFor(1);
    await expect(profile).toHaveAttribute("aria-expanded", "true");
    await expect(account).toBeFocused();
    await page.keyboard.press("Escape");
    await page.clock.runFor(1);
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(profile).toBeFocused();
    await profile.press("Enter");
    await page.getByRole("menuitem", { name: /^语言/ }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "English", exact: true }).press("Enter");
    await profile.press("Enter");
    await page.getByRole("menuitem", { name: "Account settings", exact: true }).press("Enter");
    await expect(page).toHaveURL(/\/account$/);
    const heading = page.getByRole("heading", { name: "Profile", level: 1, exact: true });
    await expect(heading).toBeFocused();
    await page.clock.runFor(1);
    await expect(heading).toBeFocused();
    await profile.press("Enter");
    await page.keyboard.press("Escape");
    await page.clock.runFor(1);
    await expect(profile).toBeFocused();
});

test("reopened workspace menu retains focus when its previous menu returns focus", async ({ page }) => {
    const scope = await editorScope(page, `reopened-menu-${randomUUID()}`, "/workspaces");
    const trigger = workspacePicker(page);
    await trigger.press("ArrowDown");
    const menu = page.getByRole("listbox", { name: "Select Workspace" });
    await trigger.fill(scope.key);
    await expect(menu.getByRole("option")).toHaveCount(1);
    const selected = workspaceOption(page, scope.workspaceId);
    await expect(selected).toHaveAttribute("aria-selected", "true");
    await trigger.press("ArrowDown");
    await page.clock.install({ time: new Date("2026-11-29T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-11-29T00:00:01Z"));
    await trigger.press("Enter");
    await expect(menu).toHaveCount(0);
    await trigger.press("ArrowDown");
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(menu).toBeVisible();
    await expect(trigger).toBeFocused();
    await page.clock.runFor(1);
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Escape");
    await page.clock.runFor(1);
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
});

/**
 * The browser uses the normal form to establish a session and waits for the account to load; afterwards deep
 * links can be opened directly to verify route-driven navigation state.
 */
async function signIn(page: Page) {
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Profile", exact: true })).toBeVisible();
}

/**
 * After switching viewports on the same admin page, navigation, tables, avatars, and inherited body text all
 * decrease by two pixels relative to baseline, while root text size and banner control sizes stay stable.
 */
test("console typography reduces by two pixels in the compact viewport", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page);
    await page.goto("/admin/users");
    const users = page.getByRole("link", { name: "Users", exact: true });
    const heading = page.getByRole("heading", { name: "Users", exact: true });
    const content = page.getByRole("main");
    const tableHeader = page.getByRole("table").getByRole("columnheader").first();
    const tableCell = page.getByRole("table").getByRole("cell").first();
    const directoryEmail = page.getByRole("table").locator("small").first();
    const avatar = page.getByRole("banner").locator(".vq-avatar");
    const body = page.locator("body");
    const root = page.locator("html");
    const menu = page.getByRole("button", { name: "Toggle sidebar" });
    await expect(users).toHaveCSS("font-size", "14px");
    await expect(heading).toHaveCSS("font-size", "16px");
    await expect(content).toHaveCSS("font-size", "12px");
    await expect(tableHeader).toHaveCSS("font-size", "12px");
    await expect(tableCell).toHaveCSS("font-size", "12px");
    await expect(directoryEmail).toHaveCSS("font-size", "12px");
    await expect(avatar).toHaveCSS("font-size", "13px");
    await expect(body).toHaveCSS("font-size", "16px");
    await expect(menu).toHaveCSS("width", "32px");

    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(users).toHaveCSS("font-size", "14px");
    await expect(heading).toHaveCSS("font-size", "16px");
    await expect(content).toHaveCSS("font-size", "12px");
    await expect(tableHeader).toHaveCSS("font-size", "12px");
    await expect(tableCell).toHaveCSS("font-size", "12px");

    await page.setViewportSize({ width: 1279, height: 800 });
    await expect(users).toHaveCSS("font-size", "12px");
    await expect(heading).toHaveCSS("font-size", "14px");
    await expect(content).toHaveCSS("font-size", "10px");
    await expect(tableHeader).toHaveCSS("font-size", "10px");
    await expect(tableCell).toHaveCSS("font-size", "10px");
    await expect(directoryEmail).toHaveCSS("font-size", "10px");
    await expect(avatar).toHaveCSS("font-size", "11px");
    await expect(body).toHaveCSS("font-size", "14px");
    await expect(root).toHaveCSS("font-size", "16px");
    await expect(menu).toHaveCSS("width", "32px");
});

/**
 * Zoom the source editor of a real dataset, checking that the same model still displays after the current
 * instance resizes, confirming font-size changes also cover the embedded editing area.
 */
test("compact typography updates the open JSON editor", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { workspaceId, headers } = await editorScope(page, `font-size-${randomUUID()}`);
    const response = await page.request.post(`/api/v1/workspaces/${workspaceId}/resources`, {
        headers,
        data: {
            kind: "DATASET",
            name: "Editor typography",
            key: "editor_typography",
            content: {
                kind: "DATASET",
                document: {
                    schemaVersion: "1.0",
                    columns: { label: "string" },
                    rows: [{ key: "font", values: { label: "Typography sample" } }],
                },
            },
        },
    });
    expect(response.status(), await response.text()).toBe(201);
    await page.goto("/resources/datasets");
    await chooseWorkspace(page, workspaceId);
    await page.getByRole("link", { name: "Details for Editor typography (editor_typography)" }).click();
    const detail = page.getByRole("main");
    await detail.getByRole("tab", { name: "Data (JSON)", exact: true }).click();
    const editorText = detail.locator(".vq-monaco .view-lines");
    await expect(editorText).toHaveCSS("font-size", "13px");
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(editorText).toHaveCSS("font-size", "13px");
    await page.setViewportSize({ width: 1279, height: 800 });
    await expect(editorText).toHaveCSS("font-size", "11px");
    await expect(editorText).toContainText("Typography sample");
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(editorText).toHaveCSS("font-size", "13px");
});

/**
 * Switch a real dataset form and source long enough to scroll through Chinese and English once each, measure
 * the page-top and tab coordinates, and protect the complete viewport layout.
 */
test("dataset detail keeps page headings and tabs anchored across editor modes", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const { workspaceId, headers } = await editorScope(page, `dataset-tabs-layout-${randomUUID()}`);
    const fields = Object.fromEntries(
        Array.from({ length: 13 }, (_, index) => [
            `field_${index}`,
            { type: "string", required: true, nullable: false },
        ]),
    );
    const values = Object.fromEntries(Object.keys(fields).map((name) => [name, "Sample value"]));
    const rows = Array.from({ length: 17 }, (_, index) => ({ key: `row_${index}`, values }));
    const created = await page.request.post(`/api/v1/workspaces/${workspaceId}/resources`, {
        headers,
        data: {
            kind: "DATASET",
            key: "tab_layout",
            name: "Tab layout",
            content: {
                kind: "DATASET",
                document: { schemaVersion: "2.0", shape: "TABLE", fields, source: { kind: "STATIC", rows } },
            },
        },
    });
    expect(created.status(), await created.text()).toBe(201);
    await page.goto("/resources/datasets");
    await chooseWorkspace(page, workspaceId);
    await page.getByRole("link", { name: "Details for Tab layout (tab_layout)", exact: true }).click();
    const detail = page.getByRole("main");
    const geometry = async () => ({
        title: await detail.getByRole("heading", { level: 1 }).boundingBox(),
        tabs: await detail.getByRole("tablist").boundingBox(),
        header: await page.getByRole("banner").boundingBox(),
        main: await detail.evaluate((element) => ({ width: element.clientWidth, scroll: element.scrollTop })),
        document: await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: window.scrollY })),
    });

    for (const [language, formName, jsonName] of [
        ["en", "Data (Form)", "Data (JSON)"],
        ["zh", "数据（表单）", "数据（JSON）"],
    ] as const) {
        if (language === "zh") await chooseLanguage(page, language);
        const form = detail.getByRole("tab", { name: formName, exact: true });
        const json = detail.getByRole("tab", { name: jsonName, exact: true });
        await expect(form).toHaveAttribute("aria-selected", "true");
        expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(800);
        const before = await geometry();
        await json.click();
        await expect(
            detail.getByRole("tabpanel", { name: jsonName, exact: true }).locator(".monaco-editor"),
        ).toBeVisible();
        expect(await geometry()).toEqual(before);
        await form.click();
        expect(await geometry()).toEqual(before);
    }
});

/**
 * The standalone dataset source should fill the remaining first-screen space; window height changes and the
 * pending-apply hint must not squeeze out the draft button or clear unapplied text.
 */
test("dataset JSON editor tracks viewport height and keeps draft actions visible", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await editorScope(page, `json-height-${randomUUID()}`);
    await createResource(page, "DATASET", "viewport-source");
    await page.getByRole("tab", { name: "Data (JSON)", exact: true }).click();
    const panel = page.getByRole("tabpanel", { name: "Data (JSON)", exact: true });
    const editor = panel.getByRole("textbox", { name: "JSON source", exact: true });
    const editorHost = panel.locator(".vq-monaco");
    const editorWidget = editorHost.locator(".monaco-editor");
    const actions = ["Discard JSON changes", "Apply JSON", "Save draft", "Compile and validate", "Publish version"];
    await expect(editor).toBeVisible();
    await replaceEditorJson(page, '{"retained":"Viewport draft sentinel"}');
    await expect(panel.getByText(/Unapplied JSON changes/u)).toBeVisible();
    const baseline = await editorHost.evaluate((element) => element.clientHeight);

    // Raise then restore the window, check the height delta against the actual editor node, and verify the
    // action button is fully visible at both heights.
    for (const height of [800, 1000, 800]) {
        await page.setViewportSize({ width: 1280, height });
        await expect
            .poll(async () => {
                const actual = await editorWidget.evaluate((element) => element.clientHeight);
                return Math.abs(actual - (baseline + height - 800));
            })
            .toBeLessThanOrEqual(1);
        for (const name of actions) {
            await expect(panel.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
        }
        const publish = await panel.getByRole("button", { name: "Publish version", exact: true }).boundingBox();
        if (!publish) throw new Error("Expected the final draft action");
        expect(height - publish.y - publish.height).toBeLessThan(80);
        await expect(editorWidget.locator(".view-lines")).toContainText("Viewport draft sentinel");
    }
    // Scroll more than one screen of source inside Monaco; the action pinned to the editor frame bottom
    // should keep its original viewport coordinates.
    const longSource = {
        retained: "Viewport draft sentinel",
        lines: Array.from({ length: 100 }, (_, index) => `Scroll sample ${index}`),
    };
    await replaceEditorJson(page, JSON.stringify(longSource, null, 2));
    const sourceText = editorWidget.locator(".view-lines");
    await expect(sourceText).toContainText("Scroll sample 99");
    const compile = panel.getByRole("button", { name: "Compile and validate", exact: true });
    const anchored = await compile.boundingBox();
    expect(anchored).not.toBeNull();
    const mac = await page.evaluate(() => navigator.userAgent.includes("Macintosh"));
    await page.keyboard.press(mac ? "Meta+ArrowUp" : "Control+Home");
    await expect(sourceText).toContainText("Scroll sample 0");
    expect(await compile.boundingBox()).toEqual(anchored);

    // After switching to Chinese, locate the editor area's five action buttons one by one by translated name,
    // confirming each button's full boundary stays within the current viewport.
    await chooseLanguage(page, "zh");
    const translated = page.getByRole("tabpanel", { name: "数据（JSON）", exact: true });
    for (const name of ["放弃 JSON 更改", "应用 JSON", "保存草稿", "编译校验", "发布版本"]) {
        await expect(translated.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
    }
    await expect(translated.locator(".vq-monaco .view-lines")).toContainText("Viewport draft sentinel");

    // After shrinking the window, check the editor still has enough editable height, then scroll the save
    // draft button into the viewport and confirm the operation is fully accessible.
    await page.setViewportSize({ width: 1280, height: 420 });
    const compactEditor = translated.locator(".vq-monaco .monaco-editor");
    const compactHeight = () => compactEditor.evaluate((element) => element.clientHeight);
    await expect.poll(compactHeight).toBeLessThan(300);
    expect(await compactHeight()).toBeGreaterThan(100);
    const save = translated.getByRole("button", { name: "保存草稿", exact: true });
    await save.scrollIntoViewIfNeeded();
    await expect(save).toBeInViewport({ ratio: 1 });
});

/**
 * The sidebar brand area shows a horizontal logo when expanded and keeps only a square icon when collapsed;
 * directly measure the rendered images to confirm both states come from real assets.
 */
async function expectSidebarBrand(page: Page, collapsed = false) {
    const sidebar = page.getByRole("complementary");
    const brand = sidebar.getByRole("link", { name: "VeriQ", exact: true });
    await expect(brand).toBeVisible();
    const image = brand.getByRole("img", { name: "VeriQ" });
    await expect(image).toHaveCount(1);
    const box = await image.boundingBox();
    if (!box) throw new Error("Sidebar brand has no visible bounding box");
    expect(box.height).toBe(collapsed ? 32 : 40);
    expect(box.width).toBeGreaterThanOrEqual(box.height);
}

/**
 * Directly measure all currently visible interactive elements in the banner; the new shell no longer puts
 * the brand in the banner, so only control height and viewport boundaries are checked.
 */
async function expectBannerControls(page: Page, count: number, maxHeight = 32) {
    const banner = page.getByRole("banner");
    const controls = banner.locator("a:visible, button:visible, select:visible, input:visible");
    await expect(controls).toHaveCount(count);
    const viewport = await page.evaluate(() => document.documentElement.clientWidth);
    for (const control of await controls.all()) {
        const box = await control.boundingBox();
        if (!box) throw new Error("Banner control has no visible bounding box");
        expect(box.height).toBeLessThanOrEqual(maxHeight);
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport);
    }
}

/**
 * The workspace menu lays out by the trigger's actual width and keeps a readable minimum when very narrow;
 * directly measure the overlay to cover its size after browser positioning.
 */
async function expectWorkspaceMenuWidth(page: Page, menu: Locator) {
    const trigger = await workspacePicker(page).locator("..").boundingBox();
    if (!trigger) throw new Error("Workspace trigger has no visible bounding box");
    const popup = await menu.locator("..").boundingBox();
    if (!popup) throw new Error("Workspace picker has no visible listbox popup");
    expect(popup.width).toBeGreaterThanOrEqual(trigger.width - 1);
    expect(popup.width).toBeLessThanOrEqual(384);
}

/**
 * Check the vertical centers of the workspace selection, create, and settings buttons across languages and
 * viewports, confirming the three operations stay on the same header row.
 */
async function expectWorkspaceRow(page: Page) {
    const banner = page.getByRole("banner");
    const controls = [
        workspacePicker(page),
        banner.getByRole("button", { name: /^(Add workspace|添加工作区)$/ }),
        banner.getByRole("link", { name: /^(Workspace settings|工作区设置)$/ }),
    ];
    let center: number | undefined;
    for (const control of controls) {
        const box = await control.boundingBox();
        if (!box) throw new Error("Workspace control has no visible bounds");
        center ??= box.y + box.height / 2;
        expect(box.y + box.height / 2).toBeCloseTo(center, 0);
    }
}

/**
 * The single header row height includes a 32-pixel control, 16-pixel top and bottom padding, and a 1-pixel
 * bottom border; also check sidebar width and keyboard order.
 */
test("server console follows the approved layout", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await signIn(page);
    await page.goto("/admin/users");
    const header = page.getByRole("banner");
    const profile = header.getByRole("button", { name: "Browser Administrator", exact: true });
    const hamburger = header.getByRole("button", { name: "Toggle sidebar" });
    const controls = [
        hamburger,
        workspacePicker(page),
        header.getByRole("button", { name: "Select Workspace", exact: true }),
        header.getByRole("button", { name: "Add workspace", exact: true }),
        header.getByRole("link", { name: "Workspace settings" }),
        header.getByRole("button", { name: "Test Agent" }),
        header.getByRole("button", { name: "Dark mode" }),
        header.getByRole("button", { name: "Notifications" }),
        profile,
    ];
    await expectWorkspaceRow(page);
    const viewport = await page.evaluate(() => document.documentElement.clientWidth);
    let right = 0;
    await controls[0].focus();
    for (const [index, control] of controls.entries()) {
        if (index) await page.keyboard.press("Tab");
        await expect(control).toBeFocused();
        const box = await control.boundingBox();
        if (!box) throw new Error("Header control has no visible bounding box");
        expect(box.x).toBeGreaterThanOrEqual(right);
        if (control === profile) expect(box.x - right).toBeLessThanOrEqual(8);
        right = box.x + box.width;
    }
    expect(viewport - right).toBeLessThanOrEqual(24);
    await expect(header).toHaveCSS("height", "65px");
    await expectBannerControls(page, 9);
    await expect(controls[3]).toHaveCSS("width", "32px");
    await expect(controls[4]).toHaveCSS("width", "32px");
    await expect(hamburger).toHaveAttribute("aria-expanded", "true");
    await expect(hamburger).toHaveCSS("width", "32px");
    const sidebar = page.getByRole("complementary");
    await expectSidebarBrand(page);
    expect((await sidebar.boundingBox())?.width).toBe(220);
    await hamburger.click();
    await expect(hamburger).toHaveAttribute("aria-expanded", "false");
    await expect(sidebar).toHaveAttribute("data-collapsed", "true");
    expect((await sidebar.boundingBox())?.width).toBe(90);
    await expectSidebarBrand(page, true);
    await hamburger.click();
    await expect(hamburger).toHaveAttribute("aria-expanded", "true");
    expect((await sidebar.boundingBox())?.width).toBe(220);
    await expect(sidebar.getByRole("link", { name: "Account", exact: true })).toHaveCount(0);
    const users = sidebar.getByRole("link", { name: "Users" });
    await expect(users).toHaveAttribute("aria-current", "page");
    await expect(users).toHaveCSS("font-size", "14px");
    await expect(page.getByRole("heading", { name: "Users", level: 1 })).toHaveCSS("font-size", "16px");
    const table = page.getByRole("table");
    await expect(table.getByRole("columnheader").first()).toHaveCSS("font-size", "12px");
    await expect(table.getByRole("cell").first()).toHaveCSS("font-size", "12px");
    await expect(table.getByRole("button").first()).toHaveCSS("font-size", "12px");
    await profile.click();
    const settings = page.getByRole("menuitem", { name: "Account settings" });
    const glyph = await page.getByRole("menuitem", { name: "Sign out" }).locator("svg").screenshot();
    const contrast = await page.evaluate(
        async (image) => {
            const bitmap = await createImageBitmap(await (await fetch(image)).blob());
            const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
            const context = canvas.getContext("2d");
            if (!context) throw new Error("Missing 2D context");
            context.drawImage(bitmap, 0, 0);
            const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
            const red = pixels.filter((_, index) => index % 4 === 0);
            return Math.max(...red) - Math.min(...red);
        },
        `data:image/png;base64,${glyph.toString("base64")}`,
    );
    expect(contrast).toBeGreaterThan(60);
    await settings.click();
    await expect(page.getByRole("heading", { level: 1, name: "Profile", exact: true })).toBeVisible();
});

test("compact console navigation closes on selection and exposes the current branch", async ({ page }) => {
    await page.setViewportSize({ width: 700, height: 844 });
    await signIn(page);
    await page.goto("/resources/datasets");
    const header = page.getByRole("banner");
    const actions = header.getByRole("button", { name: "Toggle application menu" });
    await expect(actions).toHaveAttribute("aria-expanded", "false");
    await expect(header.getByRole("button", { name: "Notifications" })).toBeHidden();
    await actions.click();
    await expect(actions).toHaveAttribute("aria-expanded", "true");
    await expect(header.getByText("Browser Administrator", { exact: true })).toBeVisible();
    await expect(header.getByRole("button", { name: "Notifications" })).toBeVisible();
    await expect(workspacePicker(page)).toBeVisible();
    await expect(header.getByRole("button", { name: "Add workspace" })).toBeVisible();
    await actions.click();
    await expect(actions).toHaveAttribute("aria-expanded", "false");
    await expect(header.getByRole("button", { name: "Notifications" })).toBeHidden();
    await expect(workspacePicker(page)).toBeVisible();
    const menu = page.getByRole("button", { name: "Menu", exact: true });
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await menu.click();
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    const datasets = nav.getByRole("link", { name: "Datasets", exact: true });
    await expect(datasets).toHaveAttribute("aria-current", "page");
    await nav.getByRole("button", { name: "Authoring" }).click();
    await expect(datasets).toBeHidden();
    await menu.click();
    await menu.click();
    await expect(datasets).toBeVisible();
    await nav.getByRole("link", { name: "Runtimes" }).click();
    await expect(nav).toBeHidden();
    await menu.click();
    await expect(nav.getByRole("link", { name: "Runtimes" })).toHaveAttribute("aria-current", "page");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(700);
});

test("compact console returns focus to Menu after selecting the current route", async ({ page }) => {
    await page.setViewportSize({ width: 700, height: 844 });
    await signIn(page);
    await page.goto("/resources/datasets");
    const menu = page.getByRole("button", { name: "Menu", exact: true });
    await menu.press("Enter");
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    const datasets = nav.getByRole("link", { name: "Datasets", exact: true });
    await expect(datasets).toHaveAttribute("aria-current", "page");
    await datasets.focus();
    await expect(datasets).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL("/resources/datasets");
    await expect(nav).toBeHidden();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(menu).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(datasets).toHaveAttribute("aria-current", "page");
});

/**
 * Open the real modal form in the dataset list; before confirming, keep the original node and search content;
 * after confirming, open the detail page and return through the breadcrumb.
 */
test("dataset creation opens a centered dialog without replacing the current list", async ({ page }) => {
    const { workspaceId } = await editorScope(page, `console-${randomUUID()}`);
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Datasets" }).click();
    await expect(page).toHaveURL("/resources/datasets");
    const search = page.getByRole("searchbox", { name: "Search name or key", exact: true });
    await search.fill("Console");
    const start = page.getByRole("button", { name: "New dataset", exact: true });
    const dialog = page.getByRole("dialog", { name: "New dataset", exact: true });
    const heading = page.locator("main h1");
    const initialTitle = await heading.textContent();
    const table = page.locator(".vq-library-table table");
    const originalTable = await table.elementHandle();
    if (!originalTable) throw new Error("Expected the current dataset table");
    const form = resourceCreateForm(page);
    await expect(start).toBeVisible();
    await start.press("Enter");
    await expect(dialog).toBeVisible();
    const box = await dialog.boundingBox();
    const viewport = page.viewportSize();
    if (!box || !viewport) throw new Error("Expected centered dataset form bounds");
    expect(box.x + box.width / 2).toBeCloseTo(viewport.width / 2, 0);
    expect(box.y + box.height / 2).toBeCloseTo(viewport.height / 2, 0);
    expect(box.width).toBe(Math.min(400, viewport.width - 32));
    await expect(page).toHaveURL("/resources/datasets");
    await expect(heading).toHaveText(initialTitle ?? "");
    await expect(table).toBeVisible();
    expect(await table.evaluate((current, original) => current === original, originalTable)).toBe(true);
    const name = form.getByLabel("Name", { exact: true });
    await expect(name).toBeFocused();
    await expect(form.getByRole("combobox", { name: "Kind", exact: true })).toHaveCount(0);
    await name.fill("Unsubmitted form");
    const format = form.getByRole("combobox", { name: "Dataset format", exact: true });
    await format.press("Enter");
    await expect(page.getByRole("listbox")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toBeHidden();
    await expect(format).toBeFocused();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(start).toBeFocused();
    await start.press("Enter");
    await expect(name).toHaveValue("");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
    await expect(dialog).toBeHidden();
    await expect(start).toBeFocused();
    await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", workspaceId);
    await expect(search).toHaveValue("Console");
    await start.click();
    await name.fill("Console dataset");
    await form.getByLabel("Key", { exact: true }).fill("console_data");
    const response = page.waitForResponse(
        (r) => r.url().endsWith(`/workspaces/${workspaceId}/resources`) && r.request().method() === "POST",
    );
    await form.getByRole("button", { name: "Create resource", exact: true }).click();
    const created = await response;
    expect(created.status()).toBe(201);
    expect((await created.json()).data).toMatchObject({
        kind: "DATASET",
        name: "Console dataset",
        key: "console_data",
    });
    await expect(dialog).toBeHidden();
    await acknowledgeOperation(page, "Resource created");
    const detail = page.getByRole("heading", { name: "Console dataset", exact: true, level: 1 });
    await expect(detail).toBeFocused();
    await expect(page.getByRole("main").getByRole("article")).toBeVisible();
    await closeResourceEditor(page);
    await expect(detail).toBeHidden();
    await expect(start).toBeVisible();
    await expect(page.getByRole("row", { name: /Console dataset/ })).toBeVisible();
    await expect(search).toHaveValue("Console");
    await expect(page).toHaveURL("/resources/datasets");
});

test("workspace settings omit the sample import entry", async ({ page }) => {
    await signIn(page);
    await page.goto("/workspaces");
    await expect(page.getByRole("heading", { name: "Workspaces", level: 1 })).toBeVisible();
    await expect(page.getByRole("button", { name: "Import sample workspace" })).toHaveCount(0);
    await expect(page.locator("#sample-workspace-panel")).toHaveCount(0);
});

test.describe("desktop touch console", () => {
    test.use({ hasTouch: true, viewport: { width: 1280, height: 800 } });

    test("desktop touch header stays 65px with inline controls", async ({ page }) => {
        await signIn(page);
        const header = page.getByRole("banner");
        await expect(header).toHaveCSS("height", "72px");
        await expect(header.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
        await expectBannerControls(page, 9);
    });
});

const focusColors = [
    ["light", "rgb(110, 143, 210)"],
    ["dark", "rgb(154, 181, 240)"],
] as const;

/**
 * The resource dropdown keeps the trigger background, the profile menu indicates focus with a background, and
 * the workspace text box under forced colors keeps the system highlight border.
 */
test("Web dropdowns preserve trigger fill and support keyboard focus and forced colors", async ({ page }) => {
    await editorScope(page, `focus-${randomUUID()}`, "/resources/fixtures");
    await createResource(page, "FIXTURE", "focus_fixture");
    const filter = page.getByRole("combobox", { name: "Cleanup method", exact: true });
    const theme = page.getByRole("banner").getByRole("button", { name: "Dark mode" });
    const profile = page.getByRole("button", { name: "Browser Administrator", exact: true });
    const settings = page.getByRole("menuitem", { name: "Account settings" });
    for (const [mode, fill] of focusColors) {
        if (mode === "dark") await theme.click();
        const resting = await filter.evaluate((element) => {
            const style = getComputedStyle(element);
            return { borderWidth: style.borderWidth, backgroundColor: style.backgroundColor };
        });
        await filter.press("Enter");
        await expect(page.getByRole("listbox")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(filter).toBeFocused();
        await expect(filter).toHaveCSS("border-width", resting.borderWidth);
        await expect(filter).toHaveCSS("border-color", "rgb(156, 185, 255)");
        await expect(filter).toHaveCSS("background-color", resting.backgroundColor);
        await expect(filter).toHaveCSS("outline-style", "none");
        await expect(filter).toHaveCSS("box-shadow", "none");
        await profile.press("Enter");
        await expect(settings).toBeFocused();
        await expect(settings).toHaveCSS("background-color", fill);
        await expect(settings).toHaveCSS("outline-style", "none");
        await page.keyboard.press("Escape");
    }
    await page.emulateMedia({ forcedColors: "active" });
    const highlight = await page.evaluate(() => {
        const sample = document.createElement("span");
        sample.style.color = "Highlight";
        document.body.append(sample);
        const color = getComputedStyle(sample).color;
        sample.remove();
        return color;
    });
    await page.getByRole("banner").getByRole("button", { name: "Add workspace" }).press("Enter");
    const dialog = page.getByRole("dialog", { name: "Add workspace" });
    await dialog.getByRole("button", { name: "Close" }).press("Tab");
    for (const field of [dialog.getByLabel("Key"), dialog.getByLabel("Name")]) {
        await expect(field).toBeFocused();
        await expect(field).toHaveCSS("outline-style", "none");
        await expect(field).toHaveCSS("border-color", highlight);
        await page.keyboard.press("Tab");
    }
});

test("Workspace create fields keep their default fill for pointer and keyboard focus", async ({ page }) => {
    await signIn(page);
    const header = page.getByRole("banner");
    const dialog = page.getByRole("dialog", { name: "Add workspace" });
    for (const [mode] of focusColors) {
        const fill = mode === "dark" ? "rgb(16, 24, 40)" : "rgb(255, 255, 255)";
        if (mode === "dark") await header.getByRole("button", { name: "Dark mode" }).click();
        await header.getByRole("button", { name: "Add workspace" }).press("Enter");
        await expect(dialog.getByLabel("Key")).toBeFocused();
        await page.keyboard.press("Shift+Tab");
        await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeFocused();
        for (const field of [dialog.getByLabel("Key"), dialog.getByLabel("Name")]) {
            const label = field.locator("xpath=preceding-sibling::label").locator(".vq-field-label");
            await expect(label).toHaveCSS("font-weight", "550");
            const resting = await field.evaluate((element) => {
                const style = getComputedStyle(element);
                return { borderWidth: style.borderWidth, fill: style.backgroundColor };
            });
            expect(resting.fill).toBe(fill);
            await field.click();
            for (const interaction of ["pointer", "keyboard"]) {
                if (interaction === "keyboard") {
                    await page.keyboard.press("Shift+Tab");
                    await page.keyboard.press("Tab");
                }
                await expect(field).toBeFocused();
                await expect(label).toHaveCSS("font-weight", "700");
                await expect(field).toHaveCSS("font-weight", "500");
                await expect(field).toHaveCSS("border-width", resting.borderWidth);
                await expect(field).toHaveCSS("border-color", "rgb(156, 185, 255)");
                await expect(field).toHaveCSS("outline-style", "none");
                await expect(field).toHaveCSS("box-shadow", "none");
                await expect(field).toHaveCSS("background-color", fill);
            }
        }
        const key = dialog.getByLabel("Key");
        const idleBorder = await key.evaluate((element) => getComputedStyle(element).border);
        await key.fill("9-invalid");
        await dialog.getByRole("button", { name: "Create Workspace" }).click();
        await expect(key).toBeFocused();
        expect(await key.evaluate((element) => element.matches(":user-invalid"))).toBe(true);
        await expect(key).toHaveCSS("border", idleBorder);
        await expect(key).toHaveCSS("outline-style", "none");
        await expect(key).toHaveCSS("background-color", fill);
        await dialog.getByRole("button", { name: "Cancel" }).click();
    }
});

for (const [mode, fill] of focusColors) {
    test(`Web JSON editor shows a Find border and command fill in ${mode} mode`, async ({ page }) => {
        await editorScope(page, `focus-${randomUUID()}`);
        if (mode === "dark") await page.getByRole("banner").getByRole("button", { name: "Dark mode" }).click();
        await createResource(page, "DATASET", "focus-source");
        await page.getByRole("tab", { name: "Data (JSON)", exact: true }).click();
        const editor = page.getByRole("tabpanel", { name: "Data (JSON)", exact: true }).locator(".vq-monaco");
        await editor.locator(".view-lines").click();
        await page.keyboard.press(process.platform === "darwin" ? "Meta+f" : "Control+f");
        await editor.getByRole("textbox", { name: "Find", exact: true }).click();
        const search = editor.locator(".find-widget .monaco-inputbox.synthetic-focus");
        await expect(search).toHaveCSS("outline-style", "none");
        await expect(search).toHaveCSS("background-color", mode === "dark" ? "rgb(16, 24, 40)" : "rgb(255, 255, 255)");
        await expect(search).toHaveCSS("border-color", "rgb(156, 185, 255)");
        await editor.locator(".view-lines").click();
        await page.keyboard.press("F1");
        const commands = editor.locator(".quick-input-list > .monaco-list");
        await expect(commands).toBeVisible();
        await page.keyboard.press("Tab");
        await expect(commands).toBeFocused();
        const command = commands.locator(".monaco-list-row.focused");
        await expect(command).toHaveCSS("outline-style", "none");
        await expect(command).toHaveCSS("background-color", fill);
    });
}

/**
 * Read the actual dialog bounds, verifying two-axis centering, viewport margins, and bounded width on desktop
 * and narrow screens, preventing the create form from falling back to a right drawer.
 */
async function expectCenteredCreateDialog(page: Page, dialog: Locator) {
    await expect(dialog).toBeVisible();
    const box = await dialog.boundingBox();
    const viewport = page.viewportSize();
    if (!box || !viewport) throw new Error("Missing create dialog or viewport bounds");
    expect(box.x + box.width / 2).toBeCloseTo(viewport.width / 2, 0);
    expect(box.y + box.height / 2).toBeCloseTo(viewport.height / 2, 0);
    expect(box.width).toBe(Math.min(400, viewport.width - 32));
    expect(box.y).toBeGreaterThanOrEqual(16);
    await expect(dialog).toHaveCSS("border-radius", "16px");
    const title = dialog.getByRole("heading", { name: "Add workspace" });
    await expect(title).toHaveCSS("font-size", viewport.width >= 1280 ? "16px" : "14px");
    await expect(title).toHaveCSS("font-weight", "600");
    await expect(dialog.getByLabel("Key")).toHaveCSS("height", "36px");
    await expect(dialog.getByLabel("Name")).toHaveCSS("height", "36px");
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    const create = dialog.getByRole("button", { name: "Create Workspace", exact: true });
    const cancelBox = await cancel.boundingBox();
    const createBox = await create.boundingBox();
    const nameBox = await dialog.getByLabel("Name").boundingBox();
    if (!cancelBox || !createBox || !nameBox) throw new Error("Missing form actions or field");
    expect((await title.boundingBox())?.x).toBe(nameBox.x);
    expect(cancelBox.y).toBe(createBox.y);
    expect(createBox.x - (cancelBox.x + cancelBox.width)).toBe(8);
    expect(createBox.x + createBox.width).toBeCloseTo(nameBox.x + nameBox.width, 0);
    await expect(cancel).toHaveCSS("border-style", "solid");
    expect(await cancel.evaluate((node) => getComputedStyle(node).backgroundColor)).not.toBe(
        await create.evaluate((node) => getComputedStyle(node).backgroundColor),
    );
}

test("header creates and retains an authorized workspace across navigation", async ({ page }) => {
    await signIn(page);
    const header = page.getByRole("banner");
    const selector = workspacePicker(page);
    await expect(selector).toBeVisible();
    const ids: string[] = [];
    const firstKey = `shell-${randomUUID()}`;
    for (const name of ["Alpha", "Beta"]) {
        if (name === "Beta") await page.getByRole("link", { name: "Runtimes", exact: true }).click();
        await header.getByRole("button", { name: "Add workspace" }).click();
        const dialog = page.getByRole("dialog", { name: "Add workspace" });
        await expectCenteredCreateDialog(page, dialog);
        await dialog.getByLabel("Key").fill(firstKey);
        await dialog.getByLabel("Name").fill(name);
        if (name === "Alpha") {
            await page.setViewportSize({ width: 320, height: 200 });
            await expectCenteredCreateDialog(page, dialog);
            expect(await dialog.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
            await expect(dialog.getByLabel("Key")).toHaveValue(firstKey);
            await expect(dialog.getByLabel("Name")).toBeFocused();
            await expect(dialog.getByLabel("Name")).toHaveValue(name);
        }
        if (name === "Beta") {
            const conflict = page.waitForResponse((r) => r.url().endsWith("/workspaces") && r.status() === 409);
            await dialog.getByRole("button", { name: "Create Workspace" }).click();
            await conflict;
            await acknowledgeOperation(page, /.+/, "failed");
            await expect(dialog.getByLabel("Name")).toHaveValue(name);
            await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", ids[0]);
            await dialog.getByLabel("Key").fill(`shell-${randomUUID()}`);
        }
        const response = page.waitForResponse(
            (r) => r.url().endsWith("/workspaces") && r.request().method() === "POST",
        );
        await dialog.getByRole("button", { name: "Create Workspace" }).click();
        const created = await response;
        expect(created.status()).toBe(201);
        const id: string = (await created.json()).data.id;
        ids.push(id);
        await acknowledgeOperation(page, "Workspace created");
        await expect(dialog).toBeHidden();
        await expect(selector).toHaveAttribute("data-workspace-id", id);
        if (name === "Alpha") {
            await expect(header.getByRole("button", { name: "Add workspace" })).toBeFocused();
            await page.setViewportSize({ width: 1280, height: 900 });
        }
    }
    await page.getByRole("link", { name: "Datasets", exact: true }).click();
    await expect(selector).toHaveAttribute("data-workspace-id", ids[1]);
    await expect(page.getByRole("main").locator("button.vq-workspace-picker")).toHaveCount(0);
    await page.goto(`/agent?workspaceId=${ids[0]}&planId=${randomUUID()}&view=details#conversation`);
    await expect(selector).toHaveAttribute("data-workspace-id", ids[0]);
    await expect(page.getByText("No model configured yet", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Datasets", exact: true }).click();
    await chooseWorkspace(page, ids[1]);
    await page.context().setOffline(true);
    try {
        await page.goBack();
        await expect(page.getByRole("heading", { name: "Test Agent", exact: true })).toBeVisible();
        await expect(selector).toHaveAttribute("data-workspace-id", "");
        await expect(page.getByText("No model configured yet", { exact: true })).toHaveCount(0);
        await chooseWorkspace(page, ids[1]);
        await expect(page).toHaveURL(/\/agent\?view=details#conversation$/);
    } finally {
        await page.context().setOffline(false);
    }
    await expect(page.getByText("No model configured yet", { exact: true })).toBeVisible();
    await expect(selector).toHaveAttribute("data-workspace-id", ids[1]);
    const profile = header.getByRole("button", { name: "Browser Administrator" });
    await profile.press("Enter");
    const menu = page.getByRole("menu");
    await menu.getByRole("menuitem", { name: /^Language/ }).press("ArrowRight");
    await expect(page.getByRole("menuitemradio", { name: "English" })).toBeChecked();
    await page.getByRole("menuitemradio", { name: "中文" }).press("Enter");
    await expectWorkspaceRow(page);
    const add = header.getByRole("button", { name: "添加工作区" });
    await add.press("Enter");
    const localized = page.getByRole("dialog", { name: "添加工作区" });
    await expect(localized).toHaveAccessibleDescription("一个项目对应一个工作区。成员关系控制工作区资源的访问权限。");
    await localized.getByRole("button", { name: "取消", exact: true }).click();
    await expect(add).toBeFocused();
    await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", ids[1]);
    await profile.press("Enter");
    await menu.getByRole("menuitem", { name: /^语言/ }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "English" }).press("Enter");
    await profile.press("Enter");
    await menu.getByRole("menuitem", { name: "Account settings" }).press("Enter");
    await expect(page).toHaveURL(/\/account$/);
    await expect(page.getByRole("heading", { level: 1, name: "Profile", exact: true })).toBeFocused();
    await profile.press("Enter");
    await page.keyboard.press("Escape");
    await expect(profile).toBeFocused();
    await profile.press("Enter");
    await menu.getByRole("menuitem", { name: "Sign out" }).press("Enter");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await expect(selector).toHaveCount(0);
    await expect(page.getByRole("banner")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "English" })).toBeVisible();
});

test("TailAdmin profile dimensions and theme persist through real navigation", async ({ page }) => {
    const { workspaceId, headers } = await editorScope(page, `theme-${randomUUID()}`, "/resources/fixtures");
    const title = "Archived theme conversation";
    const sessions = `/api/v1/workspaces/${workspaceId}/agent/sessions`;
    const created = await page.request.post(sessions, { headers, data: { title } });
    expect(created.status()).toBe(201);
    const archived = await page.request.delete(`${sessions}/${(await created.json()).data.id}`, { headers });
    expect(archived.status()).toBe(200);
    const banner = page.getByRole("banner");
    const theme = banner.getByRole("button", { name: "Dark mode", exact: true });
    await expect(theme).toBeVisible();
    await expect(theme).toHaveCSS("width", "32px");
    await expect(theme).toHaveCSS("height", "32px");
    await expect(theme).toHaveAttribute("aria-pressed", "false");
    const profile = banner.getByRole("button", { name: "Browser Administrator", exact: true });
    await expect(profile.locator(".vq-avatar")).toHaveCSS("width", "32px");
    await createResource(page, "FIXTURE", "theme_fixture");
    await page.getByRole("textbox", { name: "Prepare path", exact: true }).fill("/unsubmitted-resource");
    await theme.click();
    await expect(theme).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
    await expect(workspacePicker(page).locator("..")).toHaveCSS("border-color", "rgb(52, 64, 84)");
    const resourceName = page.getByRole("textbox", { name: "Prepare path", exact: true });
    await expect(resourceName).toHaveValue("/unsubmitted-resource");
    await expect(resourceName).toHaveCSS("background-color", "rgb(16, 24, 40)");
    await expect(page.getByRole("button", { name: "Save draft", exact: true })).toHaveCSS(
        "background-color",
        "rgb(70, 95, 255)",
    );
    await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", workspaceId);
    await banner.getByRole("button", { name: "Test Agent", exact: true }).click();
    const agent = page.getByRole("dialog", { name: "Test Agent", exact: true });
    await agent.getByRole("button", { name: "Full width", exact: true }).click();
    const exactTitle = page.getByText(title, { exact: true });
    const archivedRow = agent.getByRole("listitem").filter({ has: exactTitle });
    const archivedSession = archivedRow.getByRole("button").filter({ has: exactTitle });
    await archivedSession.click();
    await expect(archivedSession).toHaveAttribute("aria-pressed", "true");
    await expect(archivedRow).toHaveCSS("background-color", "rgb(35, 52, 85)");
    await agent.getByRole("button", { name: "Close", exact: true }).click();
    await expect(agent).toBeHidden();
    await closeResourceEditor(page);
    await page.goto("/agent");
    await chooseWorkspace(page, workspaceId);
    const conversations = page.getByRole("combobox", { name: "Choose a conversation", exact: true });
    await expect(conversations).toBeVisible();
    await conversations.press("Enter");
    await expect(conversations).toHaveAttribute("aria-expanded", "true");
    const controls = await conversations.getAttribute("aria-controls");
    const conversationList = page.locator(`[id="${controls}"]`);
    await expect(conversationList).toHaveAttribute("role", "listbox");
    await expect(conversationList.locator("..")).toBeVisible();
    await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
    await page.keyboard.press("Escape");
    await expect(conversations).toBeFocused();
    await expect(conversationList).toHaveCount(0);
    await profile.press("Enter");
    const menu = page.getByRole("menu");
    await expect(menu).toHaveCSS("width", "200px");
    await expect(menu).toHaveCSS("border-radius", "12px");
    await expect(menu).toHaveCSS("padding", "8px");
    for (const action of await menu.getByRole("menuitem").all()) {
        await expect(action).toHaveCSS("font-size", "12px");
        await expect(action).toHaveCSS("height", "32px");
    }
    await expect(menu).toHaveCSS("background-color", "rgb(30, 38, 53)");
    const name = menu.getByText("Browser Administrator", { exact: true });
    await expect(name).toHaveCSS("font-size", "12px");
    await expect(name).toHaveCSS("line-height", "16px");
    const email = menu.getByText("browser-admin@example.com");
    await expect(email).toBeVisible();
    await expect(email).toHaveCSS("font-size", "11px");
    await expect(email).toHaveCSS("line-height", "16px");
    const logout = menu.getByRole("menuitem", { name: "Sign out" });
    await logout.hover();
    await expect(logout).toHaveCSS("color", "rgb(253, 162, 155)");
    await expect(logout).toHaveCSS("background-color", "rgb(56, 36, 39)");
    await menu.getByRole("menuitem", { name: "Account settings" }).press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: "Profile" })).toBeFocused();
    await expect(
        page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Home" }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: "Personal information" })).toBeVisible();
    await expect(page.locator(".vq-profile-summary .vq-avatar")).toHaveCSS("width", "80px");
    await expect(page.locator(".vq-profile")).toHaveCSS("border-radius", "16px");
    await expect(page.locator(".vq-profile-card").first()).toHaveCSS("padding", "24px");
    await page.reload();
    await expect(theme).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
    await theme.click();
    await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
    await theme.click();
    await profile.click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Dark mode" })).toHaveAttribute("aria-pressed", "true");
});

test("theme still switches when browser preference storage is blocked", async ({ page }) => {
    await page.addInitScript(() => {
        Object.defineProperty(window, "localStorage", {
            get() {
                throw new DOMException("Access denied", "SecurityError");
            },
        });
    });
    await page.goto("/login");
    const theme = page.getByRole("button", { name: "Dark mode" });
    await expect(theme).toHaveAttribute("aria-pressed", "false");
    await theme.press("Enter");
    await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
    await expect(page.getByLabel("Password")).toBeVisible();
});

test("TailAdmin header sizes and nested language choices preserve the resource draft", async ({
    page: operator,
    browser,
}) => {
    test.setTimeout(480_000);
    await signIn(operator);
    const session = (await (await operator.request.get("/api/v1/auth/session")).json()).data;
    const headers = { Origin: new URL(operator.url()).origin, "X-CSRF-Token": session.csrfToken };
    const longName = `Browser Administrator${" Long display name".repeat(5)}`;
    const email = `layout-${randomUUID()}@example.com`;
    const password = "Layout long name password 123!";
    const created = await operator.request.post("/api/v1/admin/users", {
        headers,
        data: { email, displayName: longName, password, systemAdmin: true },
    });
    expect(created.status()).toBe(201);
    const ownedUser = (await created.json()).data.id;
    const ownedWorkspaces: string[] = [];
    let context: Awaited<ReturnType<typeof browser.newContext>> | undefined;
    let releaseQueries: (() => Promise<void>) | undefined;
    // Real long names and space names trigger ellipsis; the isolated context uses a newly created
    // administrator, and cleanup disables only its own user without changing shared administrator profile or
    // permissions.
    // Both body and cleanup failures preserve the original error; the ellipsis effect is not produced by
    // rewriting the DOM or loosening size assertions.
    await withCleanup(
        async () => {
            context = await browser.newContext({ baseURL: new URL(operator.url()).origin });
            const page = await context.newPage();
            releaseQueries = await installTemporaryQueryCleanup(page, new URL(operator.url()).origin);
            await page.goto("/login");
            await page.getByRole("textbox", { name: "Email" }).fill(email);
            await page.getByLabel("Password").fill(password);
            await page.getByRole("button", { name: "Sign in" }).click();
            await expect(page.locator("dl")).toBeVisible();
            const ownedSession = (await (await page.request.get("/api/v1/auth/session")).json()).data;
            const ownedHeaders = { Origin: new URL(page.url()).origin, "X-CSRF-Token": ownedSession.csrfToken };
            const key = `aaa-${randomUUID()}-${"workspace".repeat(8)}`;
            const workspace = await page.request.post("/api/v1/workspaces", {
                headers: ownedHeaders,
                data: { key, name: key },
            });
            expect(workspace.status()).toBe(201);
            const scope = { workspaceId: (await workspace.json()).data.id as string, key, headers: ownedHeaders };
            ownedWorkspaces.push(scope.workspaceId);
            const banner = page.getByRole("banner");
            await page.setViewportSize({ width: 1280, height: 900 });
            await expect(banner).toHaveCSS("height", "65px");
            const theme = banner.getByRole("button", { name: "Dark mode" });
            const user = banner.getByRole("button", { name: longName, exact: true });
            await expect(theme).toHaveCSS("border-radius", "8px");
            await expect(user.locator(".vq-avatar")).toHaveCSS("border-radius", "6px");
            await expect(user.getByText(longName, { exact: true })).toHaveCSS("font-size", "13px");
            const picker = workspacePicker(page);
            const toggle = banner.getByRole("button", { name: "Toggle application menu" });
            for (let i = 0; i < 100; i++) {
                const response = await page.request.post("/api/v1/workspaces", {
                    headers: scope.headers,
                    data: { key: `zz-${randomUUID()}`, name: `Workspace ${i}` },
                });
                expect(response.status()).toBe(201);
                ownedWorkspaces.push((await response.json()).data.id);
            }
            await page.goto("/resources/fixtures?section=assets#draft");
            await chooseWorkspace(page, scope.workspaceId);
            const width = (await picker.boundingBox())?.width;
            expect(width).toBeGreaterThan(100);
            expect(width).toBeLessThanOrEqual(182);
            await createResource(page, "FIXTURE", `layout_fixture_${randomUUID()}`);
            const draftUrl = new URL(page.url());
            draftUrl.searchParams.set("section", "assets");
            draftUrl.hash = "draft";
            await page.goto(draftUrl.href);
            const draft = page.getByRole("textbox", { name: "Prepare path", exact: true });
            const unsavedPath = "/keep-draft-across-languages";
            await draft.fill(unsavedPath);
            const draftNode = await draft.elementHandle();
            await user.press("Enter");
            await expect(page.getByRole("menu")).toBeVisible();
            await page.keyboard.press("Escape");
            await expect(page.getByRole("menu")).toHaveCount(0);
            await page.setViewportSize({ width: 1024, height: 900 });
            await expect(banner).toHaveCSS("height", "72px");
            await expect(toggle).toHaveAttribute("aria-expanded", "false");
            await expect(user).toBeHidden();
            await expect(picker).toBeVisible();
            await expect(banner.getByRole("link", { name: "Workspace settings", exact: true })).toHaveAttribute(
                "href",
                "/workspaces",
            );
            await expectBannerControls(page, 7);
            const workspaces = await openWorkspaceMenu(page);
            await expect(toggle).toHaveAttribute("aria-expanded", "true");
            await expectWorkspaceMenuWidth(page, workspaces);
            const longOption = workspaces.getByRole("option", { name: scope.key, exact: true });
            await expect(longOption).toHaveAttribute("aria-selected", "true");
            await expect(longOption).toHaveCSS("min-height", "32px");
            const optionName = longOption.getByText(scope.key, { exact: true });
            await expect(optionName).toHaveCSS("white-space", "normal");
            await expect(optionName).toHaveCSS("overflow-wrap", "anywhere");
            expect(await optionName.evaluate((element) => element.clientHeight > 18)).toBe(true);
            expect(await longOption.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);
            await longOption.scrollIntoViewIfNeeded();
            const check = longOption.locator("svg");
            await expect(check).toHaveCSS("width", "14px");
            await expect(check).toBeInViewport({ ratio: 1 });
            await expect(banner.getByRole("button", { name: "Load more", exact: true })).toBeInViewport();
            await page.keyboard.press("Escape");
            await expect(toggle).toHaveCSS("width", "32px");
            await expect(picker).toBeFocused();
            await expect(user).toBeVisible();
            await expect(banner).toHaveCSS("height", "72px");
            await expectBannerControls(page, 10);
            await expectWorkspaceRow(page);
            const themeBox = await theme.boundingBox();
            const account = await user.boundingBox();
            if (!themeBox || !account) throw new Error("Expanded header controls must have visible bounds");
            expect(account.y + account.height / 2).toBeCloseTo(themeBox.y + themeBox.height / 2, 0);
            for (const name of [picker, user.locator(".vq-user-name")]) {
                await expect(name).toHaveCSS("text-overflow", "ellipsis");
                expect(await name.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
            }
            await user.click();
            await expect(page.getByRole("menu")).toBeVisible();
            await page.keyboard.press("Escape");
            await expect(page.getByRole("menu")).toHaveCount(0);
            await toggle.click();
            await expect(toggle).toHaveAttribute("aria-expanded", "false");
            await expect(user).toBeHidden();
            await toggle.press("Enter");
            await expect(user).toBeVisible();
            await user.press("Enter");
            const language = page.getByRole("menuitem", { name: /Language/ });
            await expect(language).toContainText("EN");
            await expect(language.locator(".vq-locale-badge")).toHaveCSS("font-size", "9px");
            await expect(language.locator(".vq-locale-badge svg")).toHaveCSS("width", "12px");
            await language.press("ArrowRight");
            const english = page.getByRole("menuitemradio", { name: "English", exact: true });
            await expect(english).toBeChecked();
            await expect(english).toHaveCSS("height", "32px");
            await expect(english).toHaveCSS("font-size", "10px");
            await expect(english.locator("svg")).toHaveCSS("width", "16px");
            const submenu = english.locator('xpath=ancestor::*[@role="menu"][1]');
            await expect(submenu).toHaveCSS("width", "168px");
            const bounds = await submenu.boundingBox();
            expect(bounds?.x).toBeGreaterThanOrEqual(0);
            expect(bounds && bounds.x + bounds.width).toBeLessThanOrEqual(1024);
            await page.keyboard.press("Escape");
            await expect(language).toBeFocused();
            await expect(english).toBeHidden();
            await page.keyboard.press("Escape");
            await expect(user).toBeFocused();
            await user.click();
            await language.click();
            await page.getByRole("menuitemradio", { name: "中文", exact: true }).click();
            await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
            await expectWorkspaceRow(page);
            await expect(page.getByRole("menu")).toHaveCount(0);
            await expect(picker).toHaveAttribute("data-workspace-id", scope.workspaceId);
            await expect(page).toHaveURL(draftUrl.href);
            expect(await draftNode?.evaluate((input) => input.isConnected && (input as HTMLInputElement).value)).toBe(
                unsavedPath,
            );
            await page.setViewportSize({ width: 1280, height: 900 });
            await user.click();
            await expect(page.getByRole("menuitem", { name: /语言/ })).toContainText("ZH");
            await releaseQueries();
            releaseQueries = undefined;
            await page.getByRole("menuitem", { name: "退出登录", exact: true }).click();
            await expect(page.getByRole("heading", { name: "登录 VeriQ" })).toBeVisible();
            await expect(page.getByRole("banner")).toHaveCount(0);
            await expect(page.getByRole("complementary").getByRole("img", { name: "VeriQ" })).toBeVisible();
            await page.getByRole("button", { name: "中文" }).click();
            await page.getByRole("menuitemradio", { name: "English" }).click();
            await expect(page.getByRole("button", { name: "Dark mode" })).toBeVisible();
            await expect(page.getByRole("button", { name: "English" })).toBeVisible();
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
        },
        async () => {
            await withCleanup(
                () =>
                    withCleanup(
                        async () => releaseQueries?.(),
                        async () => {
                            await context?.close();
                        },
                    ),
                async () => {
                    await withCleanup(
                        async () => {
                            if (!ownedWorkspaces.length) return;
                            // The interface has already verified real sign-out; maintenance cleanup must
                            // create a separate blank context and sign in this case's user, never reusing the
                            // original old session.
                            // Archive only the creation receipts saved by this case, then disable its own user
                            // through the sole-Owner guard, without scanning other scenarios' workspaces.
                            const maintenance = await request.newContext({ baseURL: new URL(operator.url()).origin });
                            await withCleanup(
                                async () => {
                                    const setup = await maintenance.get("/api/v1/setup");
                                    expect(setup.status()).toBe(200);
                                    const loggedIn = await maintenance.post("/api/v1/auth/login", {
                                        headers: {
                                            Origin: headers.Origin,
                                            "X-CSRF-Token": (await setup.json()).data.csrfToken,
                                        },
                                        data: { email, password },
                                    });
                                    expect(loggedIn.status()).toBe(200);
                                    const identity = (await loggedIn.json()).data;
                                    expect(identity.user.id).toBe(ownedUser);
                                    const maintenanceHeaders = {
                                        Origin: headers.Origin,
                                        "X-CSRF-Token": identity.csrfToken,
                                    };
                                    for (const id of ownedWorkspaces) {
                                        const archived = await maintenance.delete(`/api/v1/workspaces/${id}`, {
                                            headers: maintenanceHeaders,
                                        });
                                        expect(archived.status()).toBe(200);
                                    }
                                },
                                () => maintenance.dispose(),
                            );
                        },
                        async () => {
                            const disabled = await operator.request.patch(`/api/v1/admin/users/${ownedUser}`, {
                                headers,
                                data: { disabled: true },
                            });
                            expect(disabled.status()).toBe(200);
                        },
                    );
                },
            );
        },
    );
});

test("Workspace toolbar browses paginated members and opens workspace settings", async ({ page }) => {
    test.setTimeout(240_000);
    await signIn(page);
    const header = page.getByRole("banner");
    const settings = header.getByRole("link", { name: "Workspace settings" });
    await expect(settings).toHaveAttribute("href", "/workspaces");
    await expect(
        page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Workspaces" }),
    ).toHaveCount(0);
    const session = (await (await page.request.get("/api/v1/auth/session")).json()).data;
    const headers = { Origin: new URL(page.url()).origin, "X-CSRF-Token": session.csrfToken };
    const keyPrefix = `zzzz-picker-${randomUUID()}`;
    let laterWorkspace: string | undefined;
    for (let i = 0; i < 101; i++) {
        const created = await page.request.post("/api/v1/workspaces", {
            headers,
            data: {
                key: `${keyPrefix}-${String(i).padStart(3, "0")}`,
                name: `Menu workspace ${i}`,
            },
        });
        expect(created.status()).toBe(201);
        if (i === 100) laterWorkspace = (await created.json()).data.id;
    }
    if (!laterWorkspace) throw new Error("Expected a workspace beyond the first directory page");
    await page.reload();
    await chooseWorkspace(page, laterWorkspace);
    await settings.click();
    await expect(page.getByRole("heading", { name: "Workspaces", level: 1 })).toBeVisible();
    const trigger = workspacePicker(page);
    await expect(trigger).toHaveAttribute("data-workspace-id", laterWorkspace);
    await trigger.press("ArrowDown");
    const list = header.getByRole("listbox", { name: "Select Workspace", exact: true });
    await expect(list).toBeVisible();
    await expectWorkspaceMenuWidth(page, list);
    expect((await list.boundingBox())?.height).toBeLessThanOrEqual(256);
    expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
    await expect(workspaceOption(page, laterWorkspace)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await trigger.press("ArrowDown");
    const popup = list.locator("..");
    const more = popup.getByRole("button", { name: "Load more", exact: true });
    await page.setViewportSize({ width: 1280, height: 240 });
    await expect(more).toBeInViewport({ ratio: 1 });
    expect((await list.boundingBox())?.height).toBeLessThan(240);
    await page.route(
        (url) => url.pathname === "/api/v1/workspaces" && Number(url.searchParams.get("page")) > 1,
        (r) => r.abort("failed"),
        { times: 1 },
    );
    await more.press("Enter");
    const retry = popup.getByRole("button", { name: "Retry Workspaces", exact: true });
    await expect(retry).toBeInViewport();
    await expect(retry).toHaveCSS("height", "28px");
    const options = list.getByRole("option");
    for (let action = retry; ; action = more) {
        const before = new Set(
            await options.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-workspace-id"))),
        );
        const response = page.waitForResponse((r) => {
            const url = new URL(r.url());
            return url.pathname === "/api/v1/workspaces" && Number(url.searchParams.get("page")) > 1;
        });
        await action.press("Enter");
        const fetched = await response;
        expect(fetched.status()).toBe(200);
        const data: { items: { id: string }[]; page: number; totalPages: number } = (await fetched.json()).data;
        const added = data.items.find((item) => !before.has(item.id));
        if (!added) throw new Error("Expected a new member workspace from this page");
        await expect(workspaceOption(page, added.id)).toBeVisible();
        if (data.page >= data.totalPages) break;
    }
    await expect(more).toBeHidden();
    await expect(list.getByRole("option", { selected: true })).toHaveAttribute("data-workspace-id", laterWorkspace);
    const option = options.first();
    await expect(option).toHaveCSS("height", "32px");
    await expect(option).toHaveCSS("font-size", "12px");
    await expect(option).toHaveCSS("line-height", "18px");
    const last = list.getByRole("option", { selected: false }).last();
    const id = await last.getAttribute("data-workspace-id");
    expect(id).toBeTruthy();
    expect(id).not.toBe(laterWorkspace);
    await last.press("Enter");
    await expect(trigger).toHaveAttribute("data-workspace-id", id!);
    await expect(trigger).toBeFocused();
    await page.getByRole("link", { name: "Datasets", exact: true }).click();
    await expect(page).toHaveURL("/resources/datasets");
    // The address updates before the navigation layout's focus handoff; wait until the new page's title or
    // main area receives focus, then open the workspace menu by keyboard.
    await expect(page.getByRole("heading", { name: "Dataset", level: 1, exact: true })).toBeVisible();
    await expect(page.locator("#main-content:focus, #main-content h1:focus")).toHaveCount(1);
    await trigger.press("ArrowDown");
    await expect(list).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await page.setViewportSize({ width: 700, height: 750 });
    const expander = header.getByRole("button", { name: "Toggle application menu" });
    await expect(expander).toBeVisible();
    await expect(expander).toHaveAttribute("aria-expanded", "false");
    await expander.click();
    await expect(expander).toHaveAttribute("aria-expanded", "true");
    await expect(header).toHaveCSS("height", "72px");
    const add = header.getByRole("button", { name: "Add workspace" });
    await header.getByRole("button", { name: "Dark mode" }).click();
    await add.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Add workspace" });
    await expectCenteredCreateDialog(page, dialog);
    await expect(dialog).toHaveCSS("background-color", "rgb(26, 34, 49)");
    const posts: string[] = [];
    page.on("request", (request) => {
        if (request.method() === "POST" && request.url().endsWith("/workspaces")) posts.push(request.url());
    });
    await dialog.getByLabel("Key").fill(`cancel-${randomUUID()}`);
    await dialog.getByLabel("Name").fill("Canceled workspace");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
    await expect(dialog).toBeHidden();
    await expect(add).toBeFocused();
    expect(posts).toHaveLength(0);
    await add.press("Enter");
    await expect(dialog.getByLabel("Key")).toHaveValue("");
    await dialog.getByRole("button", { name: "Create Workspace" }).focus();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(add).toBeFocused();
    await settings.press("Enter");
    await expect(page).toHaveURL(/\/workspaces$/);
    await trigger.click();
    await expect(popup).toHaveCSS("background-color", "rgb(30, 38, 53)");
    const bounds = await popup.boundingBox();
    expect(bounds?.x).toBeGreaterThanOrEqual(0);
    expect(bounds && bounds.x + bounds.width).toBeLessThanOrEqual(700);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(700);
});

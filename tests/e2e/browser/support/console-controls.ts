import { workspaceResponse } from "./control-session";
/**
 * The browser locates the workspace picker in the banner and profile menu in the sidebar; even if the page or an
 * overlay also has similar controls, the test still operates only on the signed-in shell.
 */
import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Constrain the scroll area without changing the console's supported viewport.
 */
export async function expectDirectoryColumns(table: Locator, name: number, email: number) {
    await expect(table.locator("tbody tr td:not([colspan])").first()).toBeVisible();
    const samples = await table.evaluate(
        (element, columns) => {
            const pane = element.parentElement;
            if (!pane) throw new Error("Missing directory scroll area");
            const original = pane.style.maxInlineSize;
            const initial = pane.scrollLeft;
            try {
                return ["760px", "425px", "320px"].map((width) => {
                    pane.style.maxInlineSize = width;
                    pane.scrollLeft = 0;
                    const measure = (selector: string) => {
                        const cells = element.querySelectorAll(selector);
                        const n = cells.item(columns.name).getBoundingClientRect();
                        const e = cells.item(columns.email).getBoundingClientRect();
                        return {
                            name: n.width,
                            email: e.width,
                            overlap: Math.min(n.right, e.right) - Math.max(n.left, e.left),
                        };
                    };
                    const head = measure("thead tr:first-child > th");
                    const body = measure("tbody tr:first-child > td");
                    const edges = () =>
                        [...element.querySelectorAll("tbody tr:first-child > td")]
                            .filter((cell) => getComputedStyle(cell).position === "sticky")
                            .map((cell) => cell.getBoundingClientRect().left);
                    const start = edges();
                    pane.scrollLeft = pane.scrollWidth;
                    const drift = edges().map((x, i) => Math.abs(x - start[i]));
                    return { width, head, body, drift, distance: pane.scrollLeft };
                });
            } finally {
                pane.style.maxInlineSize = original;
                pane.scrollLeft = initial;
            }
        },
        { name, email },
    );
    for (const { width, head, body, drift, distance } of samples) {
        for (const cells of [head, body]) {
            expect(cells.name, width).toBeGreaterThanOrEqual(100);
            expect(cells.email / cells.name, width).toBeCloseTo(254 / 160, 2);
            expect(cells.overlap, width).toBeLessThanOrEqual(0.5);
        }
        expect(head.name).toBeCloseTo(body.name, 1);
        expect(drift).toHaveLength(3);
        expect(Math.max(...drift)).toBeLessThanOrEqual(1);
        if (width !== "760px") expect(distance).toBeGreaterThan(0);
    }
}

/**
 * Walk from the table toolbar into the first row. The available sort, export and create controls vary by view.
 */
export async function expectTableTooltipByTab(page: Page, trigger: Locator, text: string) {
    await expect(trigger).toBeVisible();
    for (let step = 0; step < 8; step++) {
        await page.keyboard.press("Tab");
        if (await trigger.evaluate((element) => element === document.activeElement)) break;
    }
    await expect(trigger).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveText(text);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
}

/**
 * Measure the rendered gap so extra spacing inside a panel cannot hide behind its outer box.
 */
export async function expectTabContentGap(tabs: Locator, content: Locator) {
    await expect(content).toBeVisible();
    const [row, body] = await Promise.all([tabs.boundingBox(), content.boundingBox()]);
    if (!row || !body) throw new Error("Missing tabs or panel content");
    expect(body.y - row.y - row.height, content.toString()).toBeCloseTo(16, 1);
}

/**
 * Language switching also translates the accessible name of the workspace picker; the banner always contains
 * exactly one member-space directory for the current signed-in identity.
 */
export function workspacePicker(page: Page) {
    return page.getByRole("banner", { includeHidden: true }).locator('input[role="combobox"][data-workspace-id]');
}

/**
 * Directory entries carry real member identifiers, so different workspaces using the same display name can
 * still target the intended one.
 */
export function workspaceOption(page: Page, id: string) {
    return page.getByRole("option").and(page.locator(`[data-workspace-id="${id}"]`));
}

/**
 * An already expanded overlay can directly continue paging or selecting, avoiding a second click on the
 * trigger that would close the menu; operate on its content only after it becomes actually visible.
 */
export async function openWorkspaceMenu(page: Page) {
    const trigger = workspacePicker(page);
    if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
    const list = page.getByRole("banner").getByRole("listbox", { name: /^(Select Workspace|选择工作区)$/ });
    await expect(list).toBeVisible();
    return list;
}

/**
 * When a known member space is absent from the current directory page, look it up in the real menu by the
 * workspace key returned by the server, then select the corresponding identifier.
 */
export async function chooseWorkspace(page: Page, id: string) {
    const menu = await openWorkspaceMenu(page);
    const options = menu.getByRole("option");
    await expect(options.first()).toBeVisible();
    const target = workspaceOption(page, id);
    if (!(await target.count())) {
        const detail = await page.request.get("/api/v1/workspaces/" + encodeURIComponent(id));
        const workspace = await workspaceResponse(detail);
        expect(workspace.workspaceId).toBe(id);
        await workspacePicker(page).fill(workspace.key);
        await expect(target).toBeVisible();
    }
    await target.click();
    await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", id);
}

/**
 * Read the currently selected identifier from the real button in the top bar; subsequent server operations
 * for members, invitations, and resources use the same authorized workspace.
 */
export async function selectedWorkspaceId(page: Page) {
    const id = await workspacePicker(page).getAttribute("data-workspace-id");
    if (!id) throw new Error("No workspace selected");
    return id;
}

/**
 * The user name changes with the current signed-in identity, so find the personal operations entry provided
 * by the current account through the sidebar dock.
 */
export function profileButton(page: Page) {
    return page.locator(".vq-sidebar-footer button.vq-user-trigger");
}

export async function setConsoleTheme(page: Page, dark: boolean) {
    await profileButton(page).press("Enter");
    await page.getByRole("menuitem", { name: /^(Theme|主题)$/u }).press("ArrowRight");
    await page
        .getByRole("menuitemradio", { name: dark ? /^(Dark theme|深色主题)$/u : /^(Light theme|浅色主题)$/u })
        .press("Enter");
    await expect(page.locator("html")).toHaveAttribute("data-theme", dark ? "dark" : "light");
}

/**
 * Sign-out is entered from the current account's real profile menu, so the backend revoking the old session
 * and signing in again can both be observed by the browser.
 */
export async function signOut(page: Page) {
    await profileButton(page).click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
}

/**
 * Switch language through the profile menu's keyboard path, using each language option's own native name.
 */
export async function chooseLanguage(page: Page, language: "en" | "zh") {
    await profileButton(page).press("Enter");
    await page.getByRole("menuitem", { name: /^(Language|语言)/ }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: language === "zh" ? "中文" : "English", exact: true }).press("Enter");
}

/**
 * Preview, generation and result actions reserve the widest translated label plus standard button padding.
 */
export async function expectAiActionSize(action: Locator) {
    await expect(action).toBeVisible();
    await expect(action).toHaveCSS("padding-inline", "12px");
    await expect(action).toHaveCSS("height", "36px");
    const widest = await action
        .locator(".vq-ai-action-label > span")
        .evaluateAll((labels) => Math.max(...labels.map((label) => label.getBoundingClientRect().width)));
    const size = await action.evaluate((button) => ({
        inner: button.clientWidth,
        content: button.scrollWidth,
    }));
    expect(size.inner).toBe(Math.round(widest + 2 * 12));
    expect(size.content).toBeLessThanOrEqual(size.inner);
}

/**
 * Open either AI page through its sidebar group, even when the group has been collapsed.
 */
export async function openAiSection(page: Page, section: "generation-analysis" | "history") {
    const nav = page.getByRole("navigation", { name: /^(Main navigation|主要导航)$/ });
    const group = nav.getByRole("button", { name: "AI", exact: true });
    if ((await group.getAttribute("aria-expanded")) !== "true") await group.click();
    const label =
        section === "generation-analysis" ? /^(Generation & Analysis|生成与分析)$/ : /^(Call history|调用历史)$/;
    await nav.getByRole("link", { name: label }).click();
}

export async function editSource(editor: Locator, value: string) {
    await editor.focus();
    await editor.press("ControlOrMeta+a");
    await editor.press("Backspace");
    await editor.page().keyboard.insertText(value);
}

export async function searchAiReference(combobox: Locator, query: string, option: string | RegExp) {
    await combobox.click();
    await combobox.fill(query);
    await combobox.page().getByRole("listbox").getByRole("option", { name: option }).click();
}

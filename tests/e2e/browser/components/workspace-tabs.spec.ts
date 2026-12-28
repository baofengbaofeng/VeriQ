import { createWorkspace, workspaceResponse } from "../support/control-session";
/**
 * The settings page uses a real workspace and a disabled model provider to verify keyboard, browser history,
 * and server permissions, without initiating a billable model call.
 */
import { randomUUID } from "node:crypto";
import { expect, type APIResponse, type Locator, type Page } from "@playwright/test";
import { test, acknowledgeOperation, editorScope, resourceCreateForm } from "../support/editor-fixture";
import { installed } from "../support/install-console";
import { chooseLanguage, chooseWorkspace, openAiSection, setConsoleTheme } from "../support/console-controls";

/**
 * Measure the rendered brand image and navigation text, checking item by item that actual glyphs neither wrap
 * nor cross the interaction area or the sidebar's horizontal boundary.
 */
async function expectCompactSidebar(sidebar: Locator) {
    const logo = sidebar.locator(".vq-sidebar-header img:visible");
    await expect(logo).toBeVisible();
    await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    const bounds = await logo.evaluate((image) => {
        const outer = image.closest(".vq-sidebar-header")?.getBoundingClientRect();
        if (!outer) throw new Error("Sidebar logo header is missing");
        const mark = image.getBoundingClientRect();
        return { left: mark.left - outer.left, right: outer.right - mark.right };
    });
    expect(bounds.left).toBeGreaterThan(0);
    expect(Math.abs(bounds.left - bounds.right)).toBeLessThanOrEqual(1);
    await expect(sidebar).toHaveCSS("width", "220px");

    const nav = sidebar.getByRole("navigation");
    await expect(nav.getByText(/^(Menu|菜单)$/u)).toHaveCount(0);
    await expect(nav).toHaveCSS("font-size", "12px");
    await expect(sidebar.locator(".vq-user-name")).toHaveCSS("font-size", "12px");
    const labels = nav.locator(".vq-nav-item > span:visible, .vq-nav-sub:visible > span");
    expect(await labels.count()).toBeGreaterThan(15);
    const clipped = await labels.evaluateAll((items) =>
        items
            .filter((label) => {
                const item = label.closest("button, a") ?? label;
                const nav = label.closest("nav");
                if (!nav) throw new Error("Sidebar navigation label is missing its container");
                const itemBounds = item.getBoundingClientRect();
                const navBounds = nav.getBoundingClientRect();
                const text = document.createRange();
                text.selectNodeContents(label);
                const boxes = Array.from(text.getClientRects());
                const left = Math.max(itemBounds.left, navBounds.left);
                const right = Math.min(itemBounds.right, navBounds.right);
                return (
                    getComputedStyle(label).fontSize !== "12px" ||
                    boxes.length !== 1 ||
                    boxes.some((box) => box.left < left - 0.5 || box.right > right + 0.5)
                );
            })
            .map((label) => label.textContent),
    );
    expect(clipped).toEqual([]);
}

/**
 * Check the sidebar layout at two desktop viewport widths and in two languages, enter existing routes through the
 * menu, and retain the target page name and path description.
 */
test("desktop sidebar keeps its compact width and concise authoring links", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    await editorScope(page, `sidebar-${randomUUID()}`);
    await page.goto("/resources/element-catalogs");
    const sidebar = page.locator("#vq-sidebar");
    const toggle = page.getByRole("button", { name: "Toggle sidebar", exact: true });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await expectCompactSidebar(sidebar);
    await toggle.click();
    await expect(sidebar).toHaveCSS("width", "90px");
    await toggle.click();
    await page.setViewportSize({ width: 1440, height: 800 });
    await expectCompactSidebar(sidebar);
    const assertion = sidebar.getByRole("link", { name: "Assertion", exact: true });
    await expect(assertion).toHaveAttribute("href", "/resources/assertion");
    await assertion.click();
    await expect(page).toHaveURL("/resources/assertion");
    await expect(page.getByRole("heading", { name: "Assertion", exact: true })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Breadcrumb" }).locator('[aria-current="page"]')).toHaveText(
        "Assertion",
    );
    const environments = sidebar.getByRole("link", { name: "Environments", exact: true });
    await environments.click();
    await expect(page).toHaveURL("/resources/environments");
    await expect(page.getByRole("heading", { name: "Execution environments", exact: true })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Breadcrumb" }).locator('[aria-current="page"]')).toHaveText(
        "Execution environments",
    );
    await chooseLanguage(page, "zh");
    await expect(sidebar.getByRole("link", { name: "断言", exact: true })).toHaveAttribute(
        "href",
        "/resources/assertion",
    );
    await expect(sidebar.getByRole("link", { name: "环境", exact: true })).toHaveAttribute(
        "href",
        "/resources/environments",
    );
    await expect(page.getByRole("heading", { name: "执行环境", exact: true })).toBeVisible();
    await expectCompactSidebar(sidebar);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expectCompactSidebar(sidebar);
});

/**
 * Check the confirmation dialog with the workspace's actual detail writes and archive responses; after
 * closing the result, check that the name and read-only state have refreshed on the page.
 */
test("Workspace overview shows metadata, copy feedback and acknowledged changes", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    const { workspaceId, key } = await editorScope(page, `workspace-mutations-${randomUUID()}`);
    const detailsResponse = await page.request.get(`/api/v1/workspaces/${workspaceId}`);
    const { createdAt } = await workspaceResponse(detailsResponse);
    await page.goto("/workspaces");
    await chooseWorkspace(page, workspaceId);
    const basics = page.getByRole("tabpanel", { name: "Basic information" });
    const overview = basics.getByRole("region", { name: key, exact: true });
    await expect(overview.getByRole("heading", { name: key, exact: true })).toBeVisible();
    await expect(overview.getByText("Active", { exact: true })).toBeVisible();
    const workspaceIdText = overview.getByText(workspaceId, { exact: true });
    for (const width of [1280, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        await expect(workspaceIdText).toBeVisible();
        await expect(overview.getByRole("button", { name: "Copy Workspace ID", exact: true })).toBeInViewport({
            ratio: 1,
        });
        const idFits = await workspaceIdText.evaluate((element) => {
            const bounds = element.getBoundingClientRect();
            const text = document.createRange();
            text.selectNodeContents(element);
            const lines = text.getClientRects();
            const line = lines.item(0);
            return (
                lines.length === 1 && line !== null && line.left >= bounds.left - 1 && line.right <= bounds.right + 1
            );
        });
        expect(idFits, `Workspace ID fits on one line at ${width}px`).toBe(true);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    const createdText = new Intl.DateTimeFormat("sv-SE", {
        timeZone: "Asia/Shanghai",
        dateStyle: "short",
        timeStyle: "medium",
        hourCycle: "h23",
    }).format(new Date(createdAt));
    const creation = overview.locator("time");
    await expect(creation).toHaveAttribute("datetime", createdAt);
    await expect(creation).toHaveText(createdText);
    const renameButton = basics.getByRole("button", { name: "Rename Workspace", exact: true });
    const archiveButton = basics.getByRole("button", { name: "Archive Workspace", exact: true });
    await expect(basics.getByText("Archiving makes this workspace read-only.", { exact: true })).toHaveCount(0);
    const [titleBox, renameBox, keyBox, createdBox, identityBox, archiveBox, overviewBox] = await Promise.all([
        overview.getByRole("heading", { name: key, exact: true }).boundingBox(),
        renameButton.boundingBox(),
        overview.getByText("Key", { exact: true }).locator("..").boundingBox(),
        overview.getByText("Created", { exact: true }).locator("..").boundingBox(),
        overview.getByText("Workspace ID", { exact: true }).locator("..").boundingBox(),
        archiveButton.boundingBox(),
        overview.boundingBox(),
    ]);
    if (!titleBox || !renameBox || !keyBox || !createdBox || !identityBox || !archiveBox || !overviewBox) {
        throw new Error("Workspace overview controls and details must be visible");
    }
    expect(renameBox.y).toBeGreaterThan(titleBox.y + titleBox.height);
    expect(Math.abs(identityBox.y - keyBox.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(keyBox.y - createdBox.y)).toBeLessThanOrEqual(1);
    expect(keyBox.x).toBeGreaterThanOrEqual(identityBox.x + identityBox.width);
    const role = overview.getByText("My role", { exact: true }).locator("..");
    await expect(role.locator("dd")).toHaveText("Owner");
    const roleBox = await role.boundingBox();
    if (!roleBox) throw new Error("Current workspace role must be visible");
    expect(Math.abs(roleBox.y - createdBox.y)).toBeLessThanOrEqual(1);
    expect(roleBox.width).toBeLessThan(identityBox.width);
    expect(roleBox.x).toBeGreaterThanOrEqual(keyBox.x + keyBox.width);
    expect(createdBox.x).toBeGreaterThanOrEqual(roleBox.x + roleBox.width);
    await expect(overview.getByText("Key", { exact: true }).locator("..")).toHaveCSS("text-align", "center");
    await expect(role).toHaveCSS("text-align", "center");
    const createdLabel = overview.getByText("Created", { exact: true });
    await expect(createdLabel.locator("..")).toHaveCSS("text-align", "start");
    const [createdLabelBox, createdValueBox] = await Promise.all([createdLabel.boundingBox(), creation.boundingBox()]);
    if (!createdLabelBox || !createdValueBox) throw new Error("Workspace creation label and value must be visible");
    expect(Math.abs(createdLabelBox.x - createdValueBox.x)).toBeLessThanOrEqual(1);
    expect(archiveBox.y).toBeGreaterThan(overviewBox.y + overviewBox.height);
    expect(renameBox.y).toBeGreaterThan(overviewBox.y + overviewBox.height);
    expect(Math.abs(archiveBox.y - renameBox.y)).toBeLessThanOrEqual(1);
    expect(archiveBox.x).toBeGreaterThan(renameBox.x + renameBox.width);
    expect(renameBox.width).toBeGreaterThan(archiveBox.width);
    await expect(renameButton).toHaveCSS("background-color", "rgb(253, 242, 217)");
    await expect(renameButton).toHaveCSS("color", "rgb(121, 82, 14)");
    await renameButton.hover();
    await expect(renameButton).toHaveCSS("background-color", "rgb(250, 229, 169)");

    await page
        .context()
        .grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
    const copy = overview.getByRole("button", { name: "Copy Workspace ID", exact: true });
    const copyBox = await copy.boundingBox();
    const copyStatus = overview.getByRole("status");
    const checkOverviewOrder = async (region: Locator, copyId: Locator, rename: Locator) => {
        const id = region.getByText(workspaceId, { exact: true });
        await id.click();
        await expect(id).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(copyId).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(region.locator("dd").filter({ hasText: key })).toBeFocused();
        await expect(page.getByRole("tooltip")).toHaveText(key);
        await page.keyboard.press("Tab");
        await expect(rename).toBeFocused();
    };
    await checkOverviewOrder(overview, copy, renameButton);
    await expect(renameButton).toHaveCSS("background-color", "rgb(253, 242, 217)");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(copy).toBeFocused();
    await page.keyboard.press("Enter");
    const checkmark = copy.locator("svg use");
    await expect(checkmark).toHaveAttribute("href", /#check$/);
    await expect.poll(() => checkmark.evaluate((icon) => (icon as SVGUseElement).getBBox().width)).toBeGreaterThan(0);
    await expect(copyStatus).toHaveText("Workspace ID copied.");
    await expect(copyStatus).toHaveCSS("position", "absolute");
    await expect(copyStatus).toHaveCSS("width", "1px");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(workspaceId);
    await expect(copy).toBeFocused();
    expect(await copy.boundingBox()).toEqual(copyBox);
    await basics.screenshot({ path: testInfo.outputPath("workspace-overview-light-en.png") });

    await setConsoleTheme(page, true);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await chooseLanguage(page, "zh");
    const localized = page.getByRole("tabpanel", { name: "基本信息", exact: true });
    await expect(localized.getByText("有效", { exact: true })).toBeVisible();
    await expect(localized.getByRole("status")).toHaveText("工作区 ID 已复制。");
    const zhCopy = localized.getByRole("button", { name: "复制工作区 ID", exact: true });
    await expect(zhCopy.locator("svg use")).toHaveAttribute("href", /#check$/);
    const zhRename = localized.getByRole("button", { name: "重命名工作区", exact: true });
    const zhArchive = localized.getByRole("button", { name: "归档工作区", exact: true });
    const [zhRenameBox, zhArchiveBox] = await Promise.all([zhRename.boundingBox(), zhArchive.boundingBox()]);
    if (!zhRenameBox || !zhArchiveBox) throw new Error("Localized Workspace actions must be visible");
    expect(zhRenameBox.width).toBeGreaterThan(zhArchiveBox.width);
    expect(Math.abs(zhArchiveBox.y - zhRenameBox.y)).toBeLessThanOrEqual(1);
    expect(zhArchiveBox.x).toBeGreaterThan(zhRenameBox.x + zhRenameBox.width);
    await expect(zhRename).toHaveCSS("background-color", "rgb(66, 51, 25)");
    await expect(zhRename).toHaveCSS("color", "rgb(254, 223, 137)");
    await zhRename.hover();
    await expect(zhRename).toHaveCSS("background-color", "rgb(85, 67, 29)");
    await checkOverviewOrder(localized, zhCopy, zhRename);
    await expect(zhRename).toHaveCSS("background-color", "rgb(66, 51, 25)");
    await expect(localized.locator("time")).toHaveText(createdText);
    await localized.screenshot({ path: testInfo.outputPath("workspace-overview-dark-zh.png") });
    await chooseLanguage(page, "en");

    await page.evaluate(() => {
        Object.defineProperty(navigator.clipboard, "writeText", {
            configurable: true,
            value: () => Promise.reject(new DOMException("Clipboard access declined", "NotAllowedError")),
        });
    });
    await copy.press("Enter");
    await expect(copyStatus).toHaveText("Workspace ID could not be copied.");
    await expect(copyStatus).toHaveCSS("width", "1px");
    await expect(copy.locator("svg use")).toHaveCount(0);

    await renameButton.click();
    const rename = page.getByRole("dialog", { name: "Rename Workspace", exact: true });
    await rename.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(renameButton).toBeFocused();
    await renameButton.click();
    await rename.getByRole("textbox", { name: "Name", exact: true }).fill("Updated via settings");
    const renameSubmit = rename.getByRole("button", { name: "Rename Workspace", exact: true });
    await expect(renameSubmit).toHaveCSS("background-color", "rgb(70, 95, 255)");
    await renameSubmit.click();
    await acknowledgeOperation(page, "Workspace updated");
    await expect(basics.getByRole("heading", { name: "Updated via settings", exact: true })).toBeVisible();
    await archiveButton.click();
    const archive = page.getByRole("dialog", { name: "Archive Workspace", exact: true });
    await archive.getByRole("button", { name: "Archive Workspace", exact: true }).click();
    await acknowledgeOperation(page, "Workspace archived");
    await expect(basics).toContainText("Archived Workspaces are read-only.");
    await expect(basics.getByText("Archived", { exact: true })).toBeVisible();
    await expect(basics.getByRole("button", { name: "Rename Workspace", exact: true })).toHaveCount(0);
    await expect(archiveButton).toHaveCount(0);
    // Renaming the workspace also changes its region's accessible name.
    const archived = basics.getByRole("region", { name: "Updated via settings", exact: true });
    await expect(archived.getByText(workspaceId, { exact: true })).toBeVisible();
    await expect(archived.getByRole("button", { name: "Copy Workspace ID", exact: true })).toBeFocused();
});

/**
 * When the rename result is confirmed and details updated, deliberately delay the workspace directory
 * read-back, checking the archive entry state and keyboard focus after the refresh ends.
 */
test("Workspace archive waits for the acknowledged rename to finish refreshing", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    const { workspaceId } = await editorScope(page, `workspace-archive-refresh-${randomUUID()}`, null);
    await page.goto("/workspaces");
    await chooseWorkspace(page, workspaceId);

    const basics = page.getByRole("tabpanel", { name: "Basic information" });
    const renameButton = basics.getByRole("button", { name: "Rename Workspace", exact: true });
    const archiveButton = basics.getByRole("button", { name: "Archive Workspace", exact: true });
    await renameButton.click();
    const rename = page.getByRole("dialog", { name: "Rename Workspace", exact: true });
    await rename.getByRole("textbox", { name: "Name", exact: true }).fill("Updated while refreshing");

    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    await page.route(
        (url) => url.pathname === "/api/v1/workspaces",
        async (route) => {
            if (route.request().method() === "GET") {
                readStarted.resolve();
                await releaseRead.promise;
            }
            await route.continue();
        },
    );
    try {
        await rename.getByRole("button", { name: "Rename Workspace", exact: true }).click();
        await acknowledgeOperation(page, "Workspace updated");
        await expect(basics.getByRole("heading", { name: "Updated while refreshing", exact: true })).toBeVisible();
        await readStarted.promise;
        await expect(renameButton).toBeFocused();
        await expect(archiveButton).toBeDisabled();
    } finally {
        releaseRead.resolve();
    }

    await expect(archiveButton).toBeEnabled();
    await archiveButton.press("Enter");
    const archive = page.getByRole("dialog", { name: "Archive Workspace", exact: true });
    await expect(archive).toBeVisible();
    await archive.getByRole("button", { name: "Cancel", exact: true }).press("Escape");
    await expect(archive).toBeHidden();
    await expect(archiveButton).toBeFocused();
});

/**
 * At the minimum supported desktop width, check the two tables' toolbar and menu font sizes, exit the nested
 * menu by keyboard, and check that focus returns level by level.
 */
test("Workspace lists group tools and keyboard filters in both languages", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    const { workspaceId } = await editorScope(page, `workspace-toolbar-${randomUUID()}`);
    await page.goto("/workspaces?tab=members");
    await chooseWorkspace(page, workspaceId);
    for (const { language, panelName, prefix, controls, toolbars } of [
        {
            language: "en",
            panelName: "Members",
            prefix: "Help for",
            controls: ["Rows per page", "Filter", "All", "Sort", "Download"],
            toolbars: [
                ["Search users", "Role", "Membership", "Account status", "System administrator"],
                ["Search email", "Role", "Status"],
            ],
        },
        {
            language: "zh",
            panelName: "成员",
            prefix: "字段帮助",
            controls: ["每页条数", "筛选", "查看全部", "排序", "下载"],
            toolbars: [
                ["搜索用户", "角色", "成员状态", "账号状态", "系统管理员"],
                ["搜索邮箱", "角色", "状态"],
            ],
        },
    ] as const) {
        await chooseLanguage(page, language);
        const panel = page.getByRole("tabpanel", { name: panelName, exact: true }).first();
        for (const [index, [search, ...filters]] of toolbars.entries()) {
            const section = index === 0 ? panelName : language === "en" ? "Invitations" : "邀请";
            await panel.getByRole("tab", { name: section, exact: true }).click();
            const searchbox = page.getByRole("searchbox", { name: search, exact: true });
            const toolbar = panel.locator(".vq-data-table-toolbar").filter({ has: searchbox });
            if (index === 0) {
                const membership = panel.getByRole("columnheader", {
                    name: language === "en" ? "Membership" : "成员状态",
                    exact: true,
                });
                await expect(membership).toHaveCSS("text-align", "center");
                const column = await membership.evaluate((cell: HTMLTableCellElement) => cell.cellIndex);
                const cell = panel.getByRole("table").getByRole("row").nth(1).locator("td, th").nth(column);
                await expect(cell).toHaveCSS("text-align", "center");
            }
            const [sizeName, filterName, resetName, sortName, downloadName] = controls;
            const pageSize = toolbar.getByRole("combobox", { name: sizeName, exact: true });
            const filter = toolbar.getByRole("button", { name: filterName, exact: true });
            const reset = toolbar.getByRole("button", { name: resetName, exact: true });
            const sort = toolbar.getByRole("button", { name: sortName, exact: true });
            const download = toolbar.getByRole("button", { name: downloadName, exact: true });
            await expect(toolbar.locator(".vq-data-table-controls").getByRole("searchbox")).toBeVisible();
            await expect(searchbox).toHaveAttribute("placeholder", search);
            await expect(toolbar.getByText(search, { exact: true })).toBeHidden();
            await expect(toolbar.getByRole("button", { name: new RegExp(`^${prefix} `) })).toHaveCount(0);
            await expect(filter).toBeVisible();
            const positions = await Promise.all(
                [pageSize, searchbox, filter, reset, sort, download].map((control) => control.boundingBox()),
            );
            for (let index = 1; index < positions.length; index++) {
                const previous = positions[index - 1];
                const next = positions[index];
                if (!previous || !next) throw new Error("Missing visible Workspace table action");
                expect(next.x).toBeGreaterThan(previous.x + previous.width);
                expect(Math.abs(previous.y + previous.height / 2 - next.y - next.height / 2)).toBeLessThanOrEqual(1);
            }
            const fontSize = await searchbox.evaluate((node) => getComputedStyle(node).fontSize);
            const iconOffset = await download.evaluate((button) => {
                const icon = button.querySelector("svg")?.getBoundingClientRect();
                const label = Array.from(button.childNodes).find((child) => child.nodeType === Node.TEXT_NODE);
                if (!icon || !label) throw new Error("Missing a download icon or label");
                const range = document.createRange();
                range.selectNodeContents(label);
                const text = range.getBoundingClientRect();
                return {
                    center: Math.abs(icon.y + icon.height / 2 - text.y - text.height / 2),
                    gap: text.x - icon.right,
                };
            });
            expect(iconOffset.center).toBeLessThanOrEqual(2);
            expect(iconOffset.gap).toBeGreaterThanOrEqual(4);
            await expect(panel.locator(".vq-data-table-filters")).toHaveCount(0);
            await filter.press("Enter");
            const menu = page.getByRole("menu", { name: filterName, exact: true });
            if (language === "en" && search === "Search users") {
                await expect(menu).toBeVisible();
                await page.screenshot({ path: testInfo.outputPath("members-filter-menu.png") });
            }
            for (const name of filters) {
                const control = menu.getByRole("menuitem", { name, exact: true });
                await expect(control).toHaveCSS("font-size", fontSize);

                await control.press("ArrowRight");
                const submenu = page.getByRole("menu", { name, exact: true });
                const options = submenu.getByRole("menuitemcheckbox").or(submenu.getByRole("menuitemradio"));
                await expect(options.first()).toBeVisible();
                for (const option of await options.all()) {
                    await expect(option).toHaveCSS("font-size", fontSize);
                }
                await page.keyboard.press("Escape");
                await expect(submenu).toBeHidden();
                await expect(control).toBeFocused();
            }
            await page.keyboard.press("Escape");
            await expect(menu).toBeHidden();
            await expect(filter).toBeFocused();
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
    }
});

/**
 * Observe only the two workspace identity summary endpoints, avoiding mistaking normal resource or member
 * requests on the same route for a sensitive panel already mounted in the background.
 */
function observeIdentityRequests(page: Page) {
    const paths: string[] = [];
    page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (/^\/api\/v1\/workspaces\/[^/]+\/(credentials|auth-adapters)$/.test(pathname)) paths.push(pathname);
    });
    return paths;
}

/**
 * Refreshing the execution environment as an ordinary resource page does not request the credential summary;
 * only after moving from the draft identity entry to workspace settings is the database authentication
 * configuration loaded.
 * After closing the tab owning the sensitive form and entering again, any previously unsubmitted token in the
 * browser must be cleared.
 */
test("execution environments link to Workspace authentication and credentials", async ({ page }) => {
    test.setTimeout(90_000);
    await installed(page);
    const { workspaceId } = await editorScope(page, `identity-route-${randomUUID()}`);
    const identityRequests = observeIdentityRequests(page);
    await page.goto("/resources/environments");
    await expect(page.getByRole("heading", { name: "Execution environments", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Environments", exact: true })).toHaveAttribute(
        "href",
        "/resources/environments",
    );
    await chooseWorkspace(page, workspaceId);
    await page.getByRole("button", { name: "New execution environment", exact: true }).click();
    const form = resourceCreateForm(page);
    await form.getByLabel("Key", { exact: true }).fill("identity-environment");
    await form.getByLabel("Name", { exact: true }).fill("Identity environment");
    const created = page.waitForResponse(
        (response) =>
            new URL(response.url()).pathname === `/api/v1/workspaces/${workspaceId}/resources` &&
            response.request().method() === "POST",
    );
    await form.getByRole("button", { name: "Create resource" }).click();
    const response = await created;
    expect(response.status()).toBe(201);
    const { id } = await response.json();
    const detailPath = `/resources/environments/${id}?workspaceId=${workspaceId}`;
    await acknowledgeOperation(page, "Resource created");
    const authLink = page.getByRole("link", { name: "Manage authentication and credentials" });
    await expect(authLink).toBeVisible();
    expect(identityRequests).toEqual([]);
    await page.getByRole("link", { name: "Environments", exact: true }).click();
    const details = page.getByRole("link", {
        name: "Manage Identity environment (IDENTITY-ENVIRONMENT)",
        exact: true,
    });
    await expect(details).toHaveAttribute("href", detailPath);
    await details.click();
    await expect(page).toHaveURL(detailPath);
    await page.reload();
    await expect(authLink).toBeVisible();
    await expect(page).toHaveURL(detailPath);
    expect(identityRequests).toEqual([]);
    const authenticationPath = `/workspaces?tab=auth-credentials&workspaceId=${workspaceId}`;
    await expect(authLink).toHaveAttribute("href", authenticationPath);
    await authLink.click();
    await expect(page).toHaveURL(authenticationPath);
    const panel = page.getByRole("tabpanel", { name: "Authentication and credentials" });
    const credentialTab = panel.getByRole("tab", { name: "Credential versions" });
    const adapterTable = panel.getByRole("table", { name: "Authentication adapter versions" });
    const emptyAdapters = adapterTable.getByRole("cell", { name: "No data", exact: true });
    const credentialTable = panel.getByRole("table", { name: "Credential version list", exact: true });
    const emptyCredentials = credentialTable.getByRole("cell", { name: "No data", exact: true });
    await expect(emptyAdapters).toHaveCSS("text-align", "center");
    await credentialTab.click();
    await expect(emptyCredentials).toHaveCSS("text-align", "center");
    expect(identityRequests).toContain(`/api/v1/workspaces/${workspaceId}/credentials`);
    expect(identityRequests).toContain(`/api/v1/workspaces/${workspaceId}/auth-adapters`);
    const token = panel.getByLabel("Bearer token");
    await token.fill("navigation-fixture-only");
    await page.getByRole("tab", { name: "Members" }).click();
    await expect(token).toHaveCount(0);
    await expect(page).toHaveURL("/workspaces?tab=members");
    await page.goBack();
    await credentialTab.click();
    await expect(token).toHaveValue("");
    identityRequests.length = 0;
    await page.reload();
    await expect(emptyAdapters).toBeVisible();
    await credentialTab.click();
    await expect(emptyCredentials).toBeVisible();
    expect(new Set(identityRequests)).toEqual(
        new Set([`/api/v1/workspaces/${workspaceId}/credentials`, `/api/v1/workspaces/${workspaceId}/auth-adapters`]),
    );
    const memberTab = page.getByRole("tablist", { name: "Workspace settings" }).getByRole("tab", { name: "Members" });
    const authenticationTab = page.getByRole("tab", { name: "Authentication and credentials" });
    await memberTab.click();
    await expect(memberTab).toHaveAttribute("aria-selected", "true");
    const attachments = page.getByRole("tab", { name: "Attachment library", exact: true });
    await memberTab.press("ArrowRight");
    await expect(attachments).toBeFocused();
    await attachments.press("ArrowRight");
    await expect(authenticationTab).toBeFocused();
    await authenticationTab.press("Enter");
    await expect(page).toHaveURL("/workspaces?tab=auth-credentials");
    await expect(authenticationTab).toBeFocused();
    await expect(emptyAdapters).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
    const requested = identityRequests.length;
    await page.goto("/workspaces?tab=auth-credentials&workspaceId=missing");
    await expect(page.getByRole("alert")).toContainText("Invalid Workspace link.");
    await expect(panel).toHaveCount(0);
    expect(identityRequests).toHaveLength(requested);
});

/**
 * Establish a read-only member with a real invitation, open the identity tab directly and then refresh,
 * confirming neither entry initiates authentication or credential-summary requests.
 */
test("Workspace viewers can open the credential tab without loading identity summaries", async ({ page, browser }) => {
    test.setTimeout(90_000);
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `identity-viewer-${randomUUID()}`);
    const privateWorkspace = await createWorkspace(page.request, headers, {
        key: `identity-private-${randomUUID()}`,
        name: "Private identity Workspace",
    });
    const privateId: string = privateWorkspace.workspaceId;
    const provider = await page.request.post(`/api/v1/workspaces/${workspaceId}/ai/providers`, {
        headers,
        data: {
            name: "Visible provider",
            adapter: "OPENAI_COMPATIBLE",
            baseURL: "https://api.openai.com/v1",
            model: "viewer-fixture",
            apiKey: "offline-viewer-fixture-key",
            enabled: false,
            monthlyBudgetUsd: 1,
            inputUsdPerMillion: 1,
            outputUsdPerMillion: 2,
            maxOutputTokens: 1024,
            maxRequestUsd: 0.5,
        },
    });
    expect(provider.status()).toBe(201);
    const email = `identity-viewer-${randomUUID()}@example.com`;
    const password = "Identity viewer password 123!";
    const invite = await page.request.post(`/api/v1/workspaces/${workspaceId}/invitations`, {
        headers,
        data: { email, role: "VIEWER", sendEmail: false },
    });
    expect(invite.status()).toBe(201);
    const invitation: string = (await invite.json()).invitationUrl;
    const context = await browser.newContext();
    try {
        const viewer = await context.newPage();
        await viewer.goto(invitation);
        await viewer.getByLabel("Create a new account").check();
        await viewer.getByLabel("Display name").fill("Identity test viewer");
        await viewer.getByLabel("Password").fill(password);
        await viewer.getByRole("button", { name: "Accept invitation" }).click();
        const accepted = viewer.getByRole("dialog", { name: "Operation succeeded", exact: true });
        await expect(accepted).toContainText("Invitation accepted");
        await accepted.getByRole("button", { name: "OK" }).click();
        await expect(viewer.getByRole("status")).toContainText("Invitation accepted");
        await viewer.goto(new URL("/login", invitation).href);
        await viewer.getByRole("textbox", { name: "Email" }).fill(email);
        await viewer.getByLabel("Password").fill(password);
        await viewer.getByRole("button", { name: "Sign in" }).click();
        await expect(viewer.locator("dl")).toBeVisible();
        const path = new URL("/workspaces?tab=auth-credentials", viewer.url()).href;
        const requests = observeIdentityRequests(viewer);
        await viewer.goto(path);
        const panel = viewer.getByRole("tabpanel", { name: "Authentication and credentials" });
        await expect(panel).toContainText("Environment management permission is required to view these versions.");
        await expect(panel.getByRole("button", { name: "Save credential version" })).toHaveCount(0);
        await viewer.reload();
        await expect(panel).toBeVisible();
        await viewer.goto(`${path}&workspaceId=${privateId}`);
        await expect(viewer.getByRole("main").getByRole("alert")).toBeVisible();
        await expect(panel).toHaveCount(0);
        expect(requests).toEqual([]);
        await viewer.goto(new URL("/workspaces", viewer.url()).href);
        const basics = viewer.getByRole("tabpanel", { name: "Basic information", exact: true });
        await expect(basics.getByText(workspaceId, { exact: true })).toBeVisible();
        await expect(basics.getByRole("button", { name: "Copy Workspace ID", exact: true })).toBeEnabled();
        await expect(basics.getByRole("button", { name: "Rename Workspace", exact: true })).toHaveCount(0);
        await expect(basics.getByRole("button", { name: "Archive Workspace", exact: true })).toHaveCount(0);
        await viewer.goto(new URL(`/workspaces?tab=ai-providers&workspaceId=${workspaceId}`, viewer.url()).href);
        const providers = viewer.getByRole("tabpanel", { name: "AI providers" });
        await expect(providers.getByRole("cell", { name: "Visible provider" })).toBeVisible();
        await expect(providers.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
        const search = providers.getByRole("searchbox", { name: "Search providers", exact: true });
        await search.fill("absent provider");
        await expect(
            providers.getByRole("cell", {
                name: "No data",
                exact: true,
            }),
        ).toBeVisible();
    } finally {
        await context.close();
    }
});

test("workspace attachment history preserves earlier uploads and cleans up unused versions", async ({ page }) => {
    await installed(page);
    await editorScope(page, `files-${randomUUID()}`, "/workspaces?tab=attachments");
    await page.getByRole("tab", { name: "Attachment library", exact: true }).click();
    const table = page.getByRole("table", { name: "Attachment library", exact: true });
    const row = table.getByRole("row").filter({ hasText: "example.txt" });
    for (const [label, value] of [
        ["Upload attachment", "first"],
        ["Upload new version", "second"],
    ] as const) {
        await (value === "first" ? page : row).getByRole("button", { name: label, exact: true }).click();
        const dialog = page.getByRole("dialog", { name: label, exact: true });
        await dialog.locator('input[type="file"]').setInputFiles({
            name: "example.txt",
            mimeType: "text/plain",
            buffer: Buffer.from(value),
        });
        await expect(dialog.getByRole("button", { name: "Attachment preview" })).toHaveCount(0);
        await dialog.getByRole("button", { name: label, exact: true }).click();
        await acknowledgeOperation(page, "File uploaded");
        await expect(row).toHaveCount(1);
    }
    await expect(row.getByText("V2", { exact: true })).toBeVisible();
    const showHistory = row.getByRole("button", { name: "Version history" });
    await showHistory.click();
    const history = page.getByRole("dialog", { name: "Version history" });
    const original = history.getByRole("row").filter({ hasText: "V1" });
    const preview = original.getByRole("button", { name: "Attachment preview" });
    await preview.click();
    const viewer = page.getByRole("dialog", { name: "example.txt", exact: true });
    await expect(viewer).toContainText("first");
    await viewer.getByRole("button", { name: "Maximize", exact: true }).click();
    await expect(viewer).toHaveAttribute("data-full", "true");
    await viewer.getByRole("button", { name: "Restore", exact: true }).press("Enter");
    await expect(viewer).toHaveAttribute("data-full", "false");
    await expect(viewer).toContainText("first");
    await page.keyboard.press("Escape");
    await expect(viewer).toBeHidden();
    await expect(preview).toBeFocused();
    const download = page.waitForEvent("download");
    await original.getByRole("link", { name: "Download", exact: true }).click();
    const stream = await (await download).createReadStream();
    let content = "";
    for await (const chunk of stream) content += chunk.toString();
    expect(content).toBe("first");
    await history.getByRole("button", { name: "Close", exact: true }).click();
    await expect(showHistory).toBeFocused();
    const latest = row.getByRole("button", { name: "Attachment preview" });
    await latest.press("Enter");
    await expect(viewer).toContainText("second");
    await expect(viewer).not.toContainText("first");
    await viewer.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await expect(latest).toBeFocused();
    await expect(row.getByText("V2", { exact: true })).toBeVisible();
    const cleanup = "Clean up unused file";
    await row.getByRole("button", { name: cleanup }).click();
    await page.getByRole("dialog", { name: cleanup }).getByRole("button", { name: cleanup }).click();
    await acknowledgeOperation(page, "Unused file removed");
    await expect(table.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
});

/**
 * Use the workspace settings directory, write forms, and confirmation dialog to maintain a disabled provider,
 * and verify that the separate AI page consumes only the same saved configuration.
 * Keyboard and browser-history checks use a supported desktop width; after switching workspaces, only
 * server-saved fields may be retained.
 */
test("workspace settings tabs isolate member management and provider configuration", async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    const scope = await editorScope(page, `tabs-${randomUUID()}`);
    const other = await createWorkspace(page.request, scope.headers, {
        name: "Second settings space",
        key: `tabs-${randomUUID()}`,
    });
    const otherId: string = other.workspaceId;
    await page.goto("/workspaces?view=compact#settings");
    await chooseWorkspace(page, scope.workspaceId);
    const tabs = page.getByRole("tablist", { name: "Workspace settings" });
    await expect(tabs.getByRole("tab")).toHaveText([
        "Basic information",
        "Members",
        "Attachment library",
        "Authentication and credentials",
        "AI providers",
        "Agent settings",
        "Role permissions",
        "Evidence sources",
    ]);
    const basic = tabs.getByRole("tab", { name: "Basic information" });
    const members = tabs.getByRole("tab", { name: "Members" });
    const ai = tabs.getByRole("tab", { name: "AI providers" });
    await expect(basic).toHaveAttribute("aria-selected", "true");
    await expect(
        page.getByRole("tabpanel", { name: "Basic information" }).getByRole("button", { name: "Rename Workspace" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Invite a member" })).toHaveCount(0);
    await expect(basic).toHaveCSS("border-bottom-color", "rgb(70, 95, 255)");
    await expect(basic).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(members).toHaveCSS("border-bottom-color", "rgba(0, 0, 0, 0)");
    await basic.press("ArrowRight");
    await expect(members).toBeFocused();
    await expect(basic).toHaveAttribute("aria-selected", "true");
    await expect(members).toHaveCSS("outline-style", "none");
    await expect(members).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await members.press("Enter");
    await expect(page).toHaveURL(/view=compact&tab=members#settings$/);
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    await expect(
        page.getByRole("tabpanel", { name: "Members" }).getByRole("button", { name: "Invite a member" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Rename Workspace" })).toHaveCount(0);
    // Activate three real tabs in a row within the same browser task; when route commits are delayed, the
    // last selection must still write to the address and the actual panel.
    await tabs.evaluate((list) => {
        const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
        for (const label of ["Basic information", "AI providers", "Members"]) {
            const button = buttons.find((candidate) => candidate.textContent === label);
            if (!button) throw new Error("Expected a workspace settings tab");
            button.click();
        }
    });
    await expect(page).toHaveURL(/view=compact&tab=members#settings$/);
    await expect(members).toHaveAttribute("aria-selected", "true");
    const requests: string[] = [];
    page.on("request", (r) => requests.push(new URL(r.url()).pathname));
    await ai.click();
    await expect(ai).toHaveAttribute("aria-selected", "true");
    const panel = page.getByRole("tabpanel", { name: "AI providers" });
    const newProvider = panel.getByRole("button", { name: "New provider", exact: true });
    const providerForm = page.locator(".vq-ai-form");
    const nameField = providerForm.getByRole("textbox", { name: "Name", exact: true });
    const adapterField = providerForm.getByRole("combobox", { name: "Adapter", exact: true });
    const secretField = providerForm.getByLabel("Write-only API key");
    const save = providerForm.getByRole("button", { name: "Save provider" });
    const operationResult = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    const providerPath = `/api/v1/workspaces/${scope.workspaceId}/ai/providers`;
    const table = panel.getByRole("table");
    const providerRow = (name: string) =>
        table.getByRole("row").filter({ has: page.getByRole("cell", { name, exact: true }) });
    await newProvider.click();
    await expect(page.getByRole("dialog", { name: "New provider", exact: true })).toBeVisible();
    await expect(nameField).toHaveAccessibleDescription(
        "Use a name that identifies this configuration in the provider list.",
    );
    await expect(secretField).toHaveAccessibleDescription(
        "Enter the API key issued by the provider. It is write-only.",
    );
    await expect(secretField).toHaveAttribute("required", "");
    await expect(adapterField).toHaveAttribute("aria-required", "true");
    await expect(adapterField).toHaveText(/OPENAI_COMPATIBLE/);
    await adapterField.click();
    await page.getByRole("option", { name: "ANTHROPIC", exact: true }).click();
    await expect(adapterField).toHaveText(/ANTHROPIC/);
    await adapterField.click();
    await page.getByRole("option", { name: "OPENAI_COMPATIBLE", exact: true }).click();
    await nameField.fill("Disabled UI provider");
    await providerForm.getByRole("textbox", { name: "Model", exact: true }).fill("disabled-fixture");
    await secretField.fill("disabled-ui-test-key");
    await providerForm.getByLabel("Monthly budget USD").fill("7");
    const created = page.waitForResponse(
        (response) => new URL(response.url()).pathname === providerPath && response.request().method() === "POST",
    );
    await save.click();
    const createdResponse = await created;
    expect(createdResponse.status()).toBe(201);
    await operationResult.getByRole("button", { name: "OK" }).click();
    const originalId: string = (await createdResponse.json()).id;
    const original = providerRow("Disabled UI provider");
    await expect(providerForm.getByRole("button", { name: "Test connection" })).toBeDisabled();
    await expect(secretField).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(original.getByRole("cell", { name: "Disabled", exact: true })).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Budget", exact: true })).toBeVisible();
    await expect(panel.getByText("Call history", { exact: true })).toHaveCount(0);
    expect(requests).toContain(providerPath);
    expect(requests).not.toContain(`${providerPath}/${originalId}/connection-tests`);
    expect(requests).not.toContain(`/api/v1/workspaces/${scope.workspaceId}/ai/generations`);
    expect(requests).not.toContain(`/api/v1/workspaces/${scope.workspaceId}/resources`);
    await page.goBack();
    await expect(members).toHaveAttribute("aria-selected", "true");
    await page.goForward();
    await expect(ai).toHaveAttribute("aria-selected", "true");
    await ai.press("Home");
    await expect(basic).toBeFocused();
    await expect(ai).toHaveAttribute("aria-selected", "true");
    await setConsoleTheme(page, true);
    await expect(ai).toHaveCSS("border-bottom-color", "rgb(117, 146, 255)");
    await expect(ai).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(basic).toHaveCSS("border-bottom-color", "rgba(0, 0, 0, 0)");
    await expect(tabs).toHaveCSS("height", "36px");
    for (const button of await tabs.getByRole("tab").all()) {
        await expect(button).toHaveCSS("height", "36px");
        await expect(button).toHaveCSS("font-size", "12px");
        await expect(button.locator("svg")).toHaveCSS("width", "16px");
        await expect(button).toBeInViewport({ ratio: 1 });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
    await original.getByRole("button", { name: "Edit · Disabled UI provider", exact: true }).click();
    await secretField.fill("unsubmitted-fixture-key");
    await page.keyboard.press("Escape");
    await chooseWorkspace(page, otherId);
    await expect(panel.getByText("No data", { exact: false })).toBeVisible();
    await expect(original).toHaveCount(0);
    await expect(secretField).toHaveCount(0);
    await chooseWorkspace(page, scope.workspaceId);
    await expect(original).toBeVisible();
    await original.getByRole("button", { name: "Edit · Disabled UI provider", exact: true }).click();
    await expect(secretField).toHaveValue("");
    await page.keyboard.press("Escape");
    const aiPicker = page.getByRole("combobox", { name: "Provider", exact: true });
    /*
     * Verify the selected item by the original identifier corresponding to the server list, then verify that
     * the trigger shows the same name and the dropdown option is genuinely selected.
     */
    const expectSelectedProvider = async (id: string, name: string) => {
        const listed = await page.request.get(providerPath);
        expect(listed.status()).toBe(200);
        const items: { id: string; name: string; enabled: boolean }[] = (await listed.json()).items;
        expect(items.map((item) => [item.id, item.name, item.enabled])).toEqual([[id, name, false]]);
        const label = `${name} Disabled`;
        await expect(aiPicker).toContainText(`${name} · Disabled`);
        await aiPicker.click();
        const selected = page.getByRole("option", { name: label, exact: true });
        await expect(selected).toHaveAttribute("aria-selected", "true");
        await expect(selected).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(page.getByRole("listbox")).toHaveCount(0);
        await expect(aiPicker).toBeFocused();
    };
    await openAiSection(page, "history");
    await expect(page.getByRole("region", { name: "Call history" })).toBeVisible();
    await openAiSection(page, "generation-analysis");
    await expectSelectedProvider(originalId, "Disabled UI provider");
    await page.getByRole("link", { name: "Workspace settings", exact: true }).click();
    await ai.click();
    await original.getByRole("button", { name: "Edit · Disabled UI provider", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Edit · Disabled UI provider", exact: true })).toBeVisible();
    await expect(nameField).toHaveValue("Disabled UI provider");
    await expect(secretField).toHaveValue("");
    await nameField.fill("Updated UI provider");
    const updated = page.waitForResponse(
        (response) =>
            new URL(response.url()).pathname === `${providerPath}/${originalId}` &&
            response.request().method() === "PUT",
    );
    await save.click();
    expect((await updated).status()).toBe(200);
    await operationResult.getByRole("button", { name: "OK" }).click();
    await page.keyboard.press("Escape");
    const edited = providerRow("Updated UI provider");
    await expect(edited).toBeVisible();
    await expect(original).toHaveCount(0);
    await newProvider.click();
    await expect(nameField).toHaveValue("");
    await nameField.fill("Remaining UI provider");
    await providerForm.getByRole("textbox", { name: "Model", exact: true }).fill("disabled-fixture");
    await secretField.fill("remaining-ui-test-key");
    await providerForm.getByLabel("Monthly budget USD").fill("4");
    const added = page.waitForResponse(
        (response) => new URL(response.url()).pathname === providerPath && response.request().method() === "POST",
    );
    await save.click();
    const addedResponse = await added;
    expect(addedResponse.status()).toBe(201);
    await operationResult.getByRole("button", { name: "OK" }).click();
    const remainingId: string = (await addedResponse.json()).id;
    await page.keyboard.press("Escape");
    const remaining = providerRow("Remaining UI provider");
    await expect(remaining).toBeVisible();
    await edited.getByRole("button", { name: "Edit · Updated UI provider", exact: true }).click();
    const deleteProvider = providerForm.getByRole("button", { name: "Delete provider", exact: true });
    await expect(deleteProvider).toBeEnabled();
    await deleteProvider.click();
    const dialog = page.getByRole("dialog", { name: "Delete provider", exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(nameField).toHaveValue("Updated UI provider");

    // Preserve the real response of the server list and delay when the browser receives it, to check that
    // the original edited object still shows during delete confirmation and duplicate submission is blocked.
    // After the new directory loads, the deleted record's form should clear, and the AI page reselects the
    // only available saved item from the remaining directory.
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
        release = resolve;
    });
    let captured!: (response: APIResponse) => void;
    const capturedResponse = new Promise<APIResponse>((resolve) => {
        captured = resolve;
    });
    await page.route(
        (url) =>
            url.pathname === providerPath &&
            url.searchParams.get("page") === "1" &&
            url.searchParams.get("size") === "10",
        async (route) => {
            const response = await route.fetch();
            captured(response);
            await barrier;
            await route.fulfill({ response });
        },
        { times: 1 },
    );
    try {
        await deleteProvider.click();
        const confirm = dialog.getByRole("button", { name: "Delete provider", exact: true });
        const removed = page.waitForResponse(
            (response) =>
                new URL(response.url()).pathname === `${providerPath}/${originalId}` &&
                response.request().method() === "DELETE",
        );
        await confirm.click();
        expect((await removed).status()).toBe(200);
        const refreshed = await capturedResponse;
        expect(refreshed.status()).toBe(200);
        const providers: { id: string }[] = (await refreshed.json()).items;
        expect(providers.map(({ id }) => id)).toEqual([remainingId]);
        await expect(page.locator(".vq-operation-result")).toHaveAttribute("data-result", "pending");
        await expect(
            page.locator(".vq-ai-form").getByRole("button", { name: "Delete provider", includeHidden: true }),
        ).toBeDisabled();
        // When the confirmation dialog is open the background is still painted but hidden from the
        // accessibility tree; here only background text and field values are read, and background controls
        // are not operated.
        await expect(page.getByText("Updated UI provider", { exact: true })).toBeVisible();
        await expect(page.locator(".vq-ai-form").getByLabel(/^\*?\s*Name$/)).toHaveValue("Updated UI provider");
    } finally {
        release();
    }
    await expect(dialog).toBeHidden();
    await operationResult.getByRole("button", { name: "OK" }).click();
    await expect(nameField).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(edited).toHaveCount(0);
    await expect(remaining.getByRole("cell", { name: /Available 4(?:\.0+)?$/ })).toBeVisible();
    await openAiSection(page, "generation-analysis");
    await expectSelectedProvider(remainingId, "Remaining UI provider");
});

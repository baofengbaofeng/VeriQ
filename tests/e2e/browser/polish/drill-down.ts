import type { Locator, Page } from "@playwright/test";

const stepGroups = [
    ["observer", /^(监听器|Observers)$/],
    ["before", /^(前置断言|Before assertions)$/],
    ["after", /^(后置断言|After assertions)$/],
    ["extraction", /^(变量提取|Extractions)$/],
] as const;
const menus = [
    ["filter", /^(筛选|Filter)$/i],
    ["sort", /^(排序|Sort)$/i],
] as const;

export const stepStates = ["step", "observer-types", ...stepGroups.map(([key]) => key)];
export const menuStates = menus.map(([key]) => key);
const schemas = [
    ["input-schema", /^(输入 Schema|Input schema)$/],
    ["output-schema", /^(输出 Schema|Output schema)$/],
] as const;
export const schemaStates = schemas.map(([key]) => key);

// Explicit openers only. In particular, never activate a submit or confirmation inside a dialog.
const editorDialogs: Record<string, [string, RegExp][]> = {
    "/resources/element-catalogs": [
        ["add-element", /^(添加元素|Add element)$/],
        ["edit-element", /^(编辑元素|Edit element)$/],
        ["remove-element", /^(移除元素|Remove element)$/],
    ],
    "/resources/datasets": [
        ["add-field", /^(添加字段|Add field)$/],
        ["edit-field", /^(编辑字段|Edit field)$/],
        ["remove-field", /^(删除字段|Remove field)$/],
        ["add-row", /^(添加行|Add row)$/],
        ["remove-row", /^(删除行|Remove row)$/],
    ],
    "/resources/suites": [
        ["add-case", /^(新增用例|Add case)$/],
        ["edit-case", /^(编辑第 1 条用例|Edit case 1)$/],
        ["remove-case", /^(移除第 1 条用例|Remove case 1)$/],
    ],
    "/resources/environments": [
        ["add-role", /新增业务角色|Add business role/],
        ["remove-role", /^(移除 |Remove )/],
    ],
};
const filterDialogs = new Set([
    "/quality/manual-tests",
    "/quality/test-defects",
    "/reports/audit",
    "/admin/audit",
    "/ai/history",
    "/reports",
]);

export function dialogsFor(path: string) {
    if (path.endsWith("/:id")) {
        const base = path.slice(0, -4);
        if (base === "/resources/cases" || base === "/resources/flows")
            return [["remove-step", /^(移除步骤 |Remove step )/]] as [string, RegExp][];
        return editorDialogs[base] ?? [];
    }
    if (filterDialogs.has(path)) return [["filter-dialog", /^(筛选|Filter)$/]] as [string, RegExp][];
    return [];
}

// HTTP datasets expose mapping fields but no editable rows. Match the list's summary columns,
// never a name containing "Static table", and keep the selected link stable if the list reorders.
export async function staticDatasetLink(page: Page, workspace: string) {
    const links = page
        .locator("main tbody > tr:visible")
        .filter({
            has: page.locator('td[data-column-id="datasetFormat"]', {
                hasText: /^(静态表格|静态树|Static table|Static tree)$/,
            }),
        })
        .filter({ has: page.locator('td[data-column-id="datasetFields"]', { hasText: /^[1-9]\d*$/ }) })
        .filter({
            has: page.locator('td[data-column-id="datasetSize"]', {
                hasText: /^[1-9][\d,]* (行|个节点|rows?|nodes?)$/,
            }),
        })
        .locator('a[href^="/resources/datasets/"]');
    const hrefs = await links.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")));
    for (const href of hrefs) {
        if (!href) continue;
        const target = new URL(href, page.url());
        const scope = target.searchParams.getAll("workspaceId");
        if (
            !/^\/resources\/datasets\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(target.pathname) ||
            scope.length !== 1 ||
            scope[0] !== workspace
        )
            continue;
        return links.and(page.locator("a[href=" + JSON.stringify(href) + "]")).first();
    }
}

export async function inspectDialogs(page: Page, path: string, visit: Visit) {
    for (const [key, name] of dialogsFor(path)) {
        const main = page.locator("main");
        const scope =
            key === "remove-role" ? main.getByRole("table", { name: /业务角色身份|Business role identities/ }) : main;
        const opener = scope.getByRole("button", { name }).first();
        // The dataset dialogs share their exact title with the opener. A skipped action must not
        // dismiss an existing sheet, or measure it as the child after an opening timeout.
        const dialog =
            path === "/resources/datasets/:id" ? page.getByRole("dialog", { name }) : page.getByRole("dialog").last();
        const opened = await visit(key, async () => {
            if (await opener.isDisabled({ timeout: 4000 })) throw Error("disabled-opener");
            await opener.press("Enter", { timeout: 6000 });
            await dialog.getByRole("heading").first().waitFor({ timeout: 5000 });
        });
        if (opened !== false || (await dialog.isVisible())) await escapeTo(page, dialog, opener);
    }
}

type Visit = (state: string, open: () => Promise<void>) => Promise<void | false>;
async function escapeTo(page: Page, overlay: Locator, opener: Locator) {
    await page.keyboard.press("Escape");
    await overlay.waitFor({ state: "hidden", timeout: 4000 });
    await opener.evaluate(
        (el) =>
            new Promise<void>((resolve, reject) => {
                const start = performance.now();
                function check() {
                    if (document.activeElement === el) resolve();
                    else if (performance.now() - start > 1000) reject(new Error("focus-return"));
                    else requestAnimationFrame(check);
                }
                check();
            }),
    );
}

export async function inspectMenus(page: Page, visit: Visit) {
    for (const [key, name] of menus) {
        const button = page.locator("main .vq-data-table-toolbar").getByRole("button", { name }).first();
        const menu = page.locator(".vq-table-filter-menu").first();
        await visit(key, async () => {
            await button.press("Enter", { timeout: 3000 });
            await menu.waitFor({ timeout: 3000 });
        });
        await escapeTo(page, menu, button);
    }
}

export async function inspectSchemas(page: Page, visit: Visit) {
    const buttons = page
        .locator("main .vq-fixture-form .vq-resource-list-heading")
        .getByRole("button", { name: /^(编辑 Schema|Edit schema)$/ });
    for (const [index, [key, name]] of schemas.entries()) {
        const opener = buttons.nth(index);
        const dialog = page.getByRole("dialog", { name });
        await visit(key, async () => {
            await opener.press("Enter", { timeout: 4000 });
            await dialog.locator(".vq-dialog-intro").waitFor({ timeout: 4000 });
            await dialog.locator(".monaco-editor").first().waitFor({ timeout: 10000 });
        });
        await escapeTo(page, dialog, opener);
    }
}

export async function inspectStep(page: Page, visit: Visit) {
    const opener = page.getByRole("button", { name: /^(编辑步骤 |Edit step )/ }).first();
    const drawer = page.locator(".vq-case-step-form");
    await visit("step", async () => {
        await opener.click({ timeout: 4000 });
        await drawer.waitFor({ timeout: 4000 });
    });
    for (const [key, name] of stepGroups) {
        const group = drawer.locator(".vq-case-step-item-flow").filter({ has: page.getByRole("heading", { name }) });
        const create = group.locator(".vq-resource-list-heading button");
        const form = page.locator(".vq-case-step-item-form");
        const types = form.locator(".vq-fixture-member-table tfoot .vq-select-trigger");
        await visit(key, async () => {
            await create.click({ timeout: 4000 });
            await form.waitFor({ timeout: 4000 });
            if (key === "observer") await types.nth(1).waitFor({ timeout: 4000 });
        });
        if (key === "observer") {
            const list = page.getByRole("listbox");
            await visit("observer-types", async () => {
                await types.first().click({ timeout: 4000 });
                await list.getByRole("option").first().waitFor({ timeout: 4000 });
            });
            await escapeTo(page, list, types.first());
        }
        await escapeTo(page, form, create);
    }
    await escapeTo(page, drawer, opener);
}

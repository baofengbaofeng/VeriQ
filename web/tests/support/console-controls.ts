/**
 * 浏览器从真实横幅定位全局工作区和个人菜单，即使页面或弹层也有同类控件，测试仍只操作登录外壳。
 */
import { expect, type Page } from "@playwright/test";

/**
 * 语言切换也会翻译工作区选择器的无障碍名称，横幅内始终只有这一处当前登录身份的成员空间目录。
 */
export function workspacePicker(page: Page) {
    return page.getByRole("banner", { includeHidden: true }).getByRole("combobox", { includeHidden: true });
}

/**
 * 目录项具有真实成员标识，因此不同工作区使用相同显示名时仍能选中目标。
 */
export function workspaceOption(page: Page, id: string) {
    return page.getByRole("option").and(page.locator(`[data-workspace-id="${id}"]`));
}

/**
 * 已经展开的浮层可直接继续分页或选择，避免再次点击触发器反而关闭菜单；等待实际可见后才操作其内容。
 */
export async function openWorkspaceMenu(page: Page) {
    const more = page.getByRole("banner").locator('.vq-header-more[aria-expanded="false"]');
    if (await more.isVisible()) await more.click();
    const trigger = workspacePicker(page);
    if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
    const list = page.getByRole("banner").getByRole("listbox", { name: /^(Select Workspace|选择工作区)$/ });
    await expect(list).toBeVisible();
    return list;
}

/**
 * 已知成员空间未出现在当前目录页时，按服务器返回的工作区键在真实菜单中查找，再选中对应标识。
 */
export async function chooseWorkspace(page: Page, id: string) {
    const menu = await openWorkspaceMenu(page);
    const options = menu.getByRole("option");
    await expect(options.first()).toBeVisible();
    const target = workspaceOption(page, id);
    if (!(await target.count())) {
        const detail = await page.request.get("/api/v1/workspaces/" + encodeURIComponent(id));
        expect(detail.status()).toBe(200);
        await workspacePicker(page).fill((await detail.json()).data.key);
        await expect(target).toBeVisible();
    }
    await target.click();
    await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", id);
}

/**
 * 从顶栏的真实按钮获取当前已选标识，后续成员、邀请和资源的服务端操作使用同一个授权工作区。
 */
export async function selectedWorkspaceId(page: Page) {
    const id = await workspacePicker(page).getAttribute("data-workspace-id");
    if (!id) throw new Error("No workspace selected");
    return id;
}

/**
 * 用户名随当前登录身份变化，因此通过横幅中独立的个人菜单触发器找到当前账户提供的个人操作入口。
 */
export function profileButton(page: Page) {
    return page.getByRole("banner").locator("button.vq-user-trigger");
}

/**
 * 登出操作从当前账户的真实个人菜单进入，使后端撤销旧会话和重新登录的过程都可被浏览器观察。
 */
export async function signOut(page: Page) {
    await profileButton(page).click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
}

/**
 * 通过个人菜单的键盘路径切换语言，使用两个语言选项各自的原名。
 */
export async function chooseLanguage(page: Page, language: "en" | "zh") {
    await profileButton(page).press("Enter");
    await page.getByRole("menuitem", { name: /^(Language|语言)/ }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: language === "zh" ? "中文" : "English", exact: true }).press("Enter");
}

/**
 * 从可访问的筛选按钮打开单选菜单，并点击当前可见的选择项，覆盖筛选栏真实的选值与焦点路径。
 */
export async function chooseListFilter(page: Page, label: string, option: string) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.getByRole("menuitemradio", { name: option, exact: true }).click();
}

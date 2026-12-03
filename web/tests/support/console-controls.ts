/**
 * The browser locates the global workspace and profile menu from the real banner; even if the page or an
 * overlay also has similar controls, the test still operates only on the signed-in shell.
 */
import { expect, type Page } from "@playwright/test";

/**
 * Language switching also translates the accessible name of the workspace picker; the banner always contains
 * exactly one member-space directory for the current signed-in identity.
 */
export function workspacePicker(page: Page) {
    return page.getByRole("banner", { includeHidden: true }).getByRole("combobox", { includeHidden: true });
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
    const more = page.getByRole("banner").locator('.vq-header-more[aria-expanded="false"]');
    if (await more.isVisible()) await more.click();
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
        expect(detail.status()).toBe(200);
        await workspacePicker(page).fill((await detail.json()).data.key);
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
 * by the current account through the separate profile menu trigger in the banner.
 */
export function profileButton(page: Page) {
    return page.getByRole("banner").locator("button.vq-user-trigger");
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
 * Open a radio menu from the accessible filter button and click the currently visible option, covering the
 * filter bar's real selection and focus path.
 */
export async function chooseListFilter(page: Page, label: string, option: string) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.getByRole("menuitemradio", { name: option, exact: true }).click();
}

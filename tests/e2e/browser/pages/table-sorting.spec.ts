import { loginSession, currentSession } from "../support/control-session";
import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "../../support/interactive-test";
import { installed } from "../support/install-console";
import { chooseLanguage, profileButton, setConsoleTheme } from "../support/console-controls";
import { consoleFixture } from "../support/mock-console";

async function signIn(page: Page, baseURL?: string, email = "browser-admin@example.com") {
    const setup = await page.request.get("/api/v1/setup");
    await loginSession(page.request, new URL(baseURL ?? setup.url()).origin, {
        email,
        password: "Browser password 123!",
    });
    await page.goto("/admin/users");
}

test("ordered preferences follow the employee into a fresh browser context", async ({ page, browser, baseURL }) => {
    await installed(page, baseURL);
    await signIn(page, baseURL);
    const currentSort = async () => (await (await page.request.get("/api/v1/account/preferences")).json()).sorts.users;
    await page.getByRole("button", { name: "Sort", exact: true }).click();
    for (const [field, direction] of [
        ["Enabled status", "Ascending"],
        ["Created", "Descending"],
    ]) {
        const item = page.getByRole("menuitem", { name: field, exact: true });
        await item.focus();
        await item.press("ArrowRight");
        const option = page.getByRole("menuitemradio", { name: direction, exact: true });
        await option.click();
        await expect(option).toBeChecked();
        await option.press("ArrowLeft");
    }
    const expected = "disabled:asc,createdAt:desc";
    await expect.poll(currentSort).toBe(expected);
    const second = await browser.newPage({ baseURL });
    try {
        const list = second.waitForRequest((r) => new URL(r.url()).pathname === "/api/v1/admin/users");
        await signIn(second, baseURL);
        expect(new URL((await list).url()).searchParams.get("sort")).toBe(expected);
        await second.getByRole("button", { name: "Sort", exact: true }).click();
        await second.getByRole("menuitem", { name: "Default sorting" }).click();
        await expect.poll(currentSort).toBeUndefined();
    } finally {
        await second.close();
    }
});

test("display preferences follow the employee without browser storage", async ({ page, baseURL, browser }) => {
    await installed(page, baseURL);
    await signIn(page, baseURL);
    const { headers } = await currentSession(page.request);
    const email = "preferences-" + randomUUID() + "@example.test";
    const created = await page.request.post("/api/v1/admin/users", {
        headers,
        data: { email, displayName: "Preference owner", password: "Browser password 123!", systemAdmin: false },
    });
    expect(created.status()).toBe(201);
    const first = await browser.newPage({ baseURL });
    const second = await browser.newPage({ baseURL });
    try {
        await signIn(first, baseURL, email);
        const account = first.getByRole("button", { name: "Preference owner", exact: true });
        await account.click();
        await first.getByRole("menuitem", { name: "Time zone", exact: true }).hover();
        await first.getByRole("searchbox", { name: "Search time zones" }).fill("tokyo");
        await first.getByRole("menuitemradio", { name: "Asia/Tokyo" }).click();
        await account.click();
        await first.getByRole("menuitem", { name: "Theme", exact: true }).hover();
        await first.getByRole("menuitemradio", { name: "Dark theme" }).click();
        await account.click();
        await first.getByRole("menuitem", { name: "Language", exact: true }).hover();
        await first.getByRole("menuitemradio", { name: "中文" }).click();
        await expect
            .poll(async () => await (await first.request.get("/api/v1/account/preferences")).json())
            .toMatchObject({ timeZone: "Asia/Tokyo", language: "zh", theme: "dark" });
        await signIn(second, baseURL, email);
        await expect(second.locator("html")).toHaveAttribute("lang", "zh-CN");
        await expect(second.locator("html")).toHaveAttribute("data-theme", "dark");
        await second.getByRole("button", { name: "Preference owner", exact: true }).click();
        await second.getByRole("menuitem", { name: "时区", exact: true }).hover();
        await expect(second.getByRole("menuitemradio", { name: "Asia/Tokyo" })).toBeChecked();
    } finally {
        await first.close();
        await second.close();
    }
});

test("preference recovery keeps the header aligned and retries only outstanding choices", async ({ page }) => {
    await consoleFixture(page);
    const writes: unknown[] = [];
    let release = () => {};
    const pause = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route("**/api/v1/account/preferences", async (route) => {
        if (route.request().method() !== "PATCH") return route.fulfill({ json: { sorts: {}, theme: "light" } });
        writes.push(route.request().postDataJSON());
        if (writes.length < 3) {
            return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Try again" } });
        }
        if (writes.length === 4) await pause;
        return route.fulfill({ json: { sorts: {}, theme: "light", language: "zh" } });
    });
    await page.goto("/admin/users");
    const header = page.getByRole("banner");
    const warning = page.getByRole("alert").filter({ hasText: /Could not sync preferences|偏好同步失败/u });
    await setConsoleTheme(page, true);
    await expect(warning).toBeVisible();
    await expect.poll(async () => (await header.boundingBox())?.y).toBe(0);
    await expect(page.getByRole("main").getByRole("alert")).toHaveCount(1);
    await chooseLanguage(page, "zh");
    await expect(warning).toContainText("偏好同步失败");
    await setConsoleTheme(page, false);
    await expect.poll(() => writes).toEqual([{ theme: "dark" }, { language: "zh" }, { theme: "light" }]);
    const retry = warning.getByRole("button", { name: "重试", exact: true });
    try {
        await retry.press("Enter");
        await expect.poll(() => writes.length).toBe(4);
        await expect(retry).toBeDisabled();
        expect(writes[3]).toEqual({ language: "zh" });
    } finally {
        release();
    }
    await expect(warning).toHaveCount(0);
    await expect(page.getByRole("main")).toBeFocused();
    await expect(profileButton(page)).toBeInViewport();
    expect(writes).toHaveLength(4);
});

test("preference recovery clears the superseded sort without replaying a failed initial read", async ({ page }) => {
    await consoleFixture(page);
    const writes: unknown[] = [];
    await page.route("**/api/v1/account/preferences", async (route) => {
        const request = route.request();
        if (request.method() === "PATCH") writes.push(request.postDataJSON());
        if (request.method() === "GET" || writes.length === 1) {
            return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Later" } });
        }
        return route.fulfill({ json: { sorts: {} } });
    });
    await page.goto("/admin/users");
    const main = page.getByRole("main");
    const warning = main.getByRole("alert");
    await expect(warning).toContainText("Some preferences could not be loaded");
    await expect(warning.getByRole("button")).toHaveCount(0);
    const sort = main.getByRole("button", { name: "Sort", exact: true });
    await sort.click();
    await page.getByRole("menuitem", { name: "Enabled status" }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "Ascending" }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(warning).toContainText("Could not sync preferences");
    await sort.click();
    await page.getByRole("menuitem", { name: "Default sorting" }).click();
    await expect(warning).toContainText("Some preferences could not be loaded");
    await expect(warning.getByRole("button")).toHaveCount(0);
    expect(writes).toEqual([
        { tableSort: { table: "users", sort: "disabled:asc" } },
        { tableSort: { table: "users", sort: "" } },
    ]);
});

test("preference recovery replaces an unavailable time zone without losing language or theme", async ({ page }) => {
    await consoleFixture(page);
    const writes: unknown[] = [];
    await page.route("**/api/v1/account/preferences", (route) => {
        if (route.request().method() === "PATCH") writes.push(route.request().postDataJSON());
        return route.fulfill({
            json: { sorts: {}, language: "en", theme: "dark", timeZone: writes.length ? "Asia/Tokyo" : "Demo/Retired" },
        });
    });
    await page.goto("/account");
    const warning = page.getByRole("main").getByRole("alert").filter({ hasText: "Some preferences" });
    await expect(warning).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await profileButton(page).press("Enter");
    await page.getByRole("menuitem", { name: "Time zone", exact: true }).press("ArrowRight");
    await page.getByRole("searchbox", { name: "Search time zones" }).fill("tokyo");
    await page.getByRole("menuitemradio", { name: "Asia/Tokyo" }).press("Enter");
    await expect(warning).toHaveCount(0);
    expect(writes).toEqual([{ timeZone: "Asia/Tokyo" }]);
    await page.reload();
    await expect(profileButton(page)).toBeVisible();
    await expect(warning).toHaveCount(0);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
});

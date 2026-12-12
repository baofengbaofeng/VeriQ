import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { installed } from "../support/install-console";

async function signIn(page: Page, baseURL?: string, email = "browser-admin@example.com") {
    const setup = await page.request.get("/api/v1/setup");
    const login = await page.request.post("/api/v1/auth/login", {
        headers: {
            Origin: new URL(baseURL ?? setup.url()).origin,
            "X-CSRF-Token": (await setup.json()).data.csrfToken,
        },
        data: { email, password: "Browser password 123!" },
    });
    expect(login.status()).toBe(200);
    await page.goto("/admin/users");
}

test("ordered preferences follow the employee into a fresh browser context", async ({ page, browser, baseURL }) => {
    await installed(page, baseURL);
    await signIn(page, baseURL);
    const currentSort = async () =>
        (await (await page.request.get("/api/v1/account/preferences")).json()).data.sorts.users;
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
    const session = await page.request.get("/api/v1/auth/session");
    const email = "preferences-" + randomUUID() + "@example.test";
    const created = await page.request.post("/api/v1/admin/users", {
        headers: {
            Origin: new URL(baseURL ?? session.url()).origin,
            "X-CSRF-Token": (await session.json()).data.csrfToken,
        },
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
            .poll(async () => (await (await first.request.get("/api/v1/account/preferences")).json()).data)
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

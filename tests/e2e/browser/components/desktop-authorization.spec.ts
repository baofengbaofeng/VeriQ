import { expect, test } from "../../support/interactive-test";
import { consoleFixture, user } from "../support/mock-console";

const challenge = "a".repeat(43);
const state = "b".repeat(32);
const login = `/login#desktopChallenge=${challenge}&state=${state}&port=50123`;

for (const language of ["zh", "en"] as const) {
    const zh = language === "zh";
    test(`desktop approval, retry and browser handoff (${language})`, async ({ page }) => {
        await consoleFixture(page, language);
        const theme = zh ? "light" : "dark";
        await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), theme);
        let attempts = 0;
        const pending = Promise.withResolvers<void>();
        await page.route("**/api/v1/desktop/authorize", async (route) => {
            expect(route.request().method()).toBe("POST");
            expect(route.request().postDataJSON()).toEqual({ challenge });
            if (++attempts === 1) {
                await pending.promise;
                return route.fulfill({ json: { code: "invalid" } });
            }
            return route.fulfill({ json: { code: "c".repeat(32) } });
        });
        await page.route("http://127.0.0.1:50123/callback?*", async (route) => {
            const url = new URL(route.request().url());
            expect([...url.searchParams]).toEqual([
                ["code", "c".repeat(32)],
                ["state", state],
            ]);
            return route.fulfill({ contentType: "text/html", body: "<p>Callback</p>" });
        });
        await page.goto(login);
        await expect(page.getByText(user.email, { exact: true })).toBeVisible();
        const approve = page.getByRole("button", { name: zh ? "授权桌面端" : "Authorize desktop" });
        const cancel = page.getByRole("button", { name: zh ? "取消" : "Cancel", exact: true });
        await expect(approve).toBeVisible();
        expect(attempts).toBe(0);
        await approve.press("Enter");
        await expect(approve).toHaveAttribute("aria-busy", "true");
        await expect(cancel).toBeDisabled();
        pending.resolve();
        await expect(page.getByRole("alert")).toContainText(zh ? "重试" : "try again");
        await approve.click();
        await expect(page).toHaveURL(new RegExp(`/callback\\?.*#${language}-${theme}$`));
        expect(attempts).toBe(2);
    });
}
test("cancelling desktop sign-in returns to the account without authorizing", async ({ page }) => {
    await consoleFixture(page);
    let calls = 0;
    await page.route("**/api/v1/desktop/authorize", (route) => {
        calls++;
        return route.abort();
    });
    await page.goto(login);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page).toHaveURL(/\/account(?:\?|$)/);
    expect(calls).toBe(0);
});

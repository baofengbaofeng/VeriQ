import { test, expect } from "../../support/interactive-test";
import { consoleFixture } from "../support/mock-console";
import { inspect } from "./inspect";
import { guestPages, publicPages } from "./workspace";

for (const [language, theme] of [
    ["zh", "light"],
    ["en", "dark"],
]) {
    test("public and recovery pages · " + language + " " + theme, async ({ page }, info) => {
        await consoleFixture(page, language);
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        await page.route("**/api/v1/setup", (route) =>
            route.fulfill({ json: { initialized: new URL(page.url()).pathname !== "/setup" } }),
        );
        await page.route("**/api/v1/me", (route) =>
            guestPages.includes(new URL(page.url()).pathname)
                ? route.fulfill({ status: 401, json: { code: "AUTHENTICATION_REQUIRED" } })
                : route.fallback(),
        );
        await page.goto("/");
        await expect(page).toHaveURL(/\/account(?:[?#]|$)/);
        for (const path of [...publicPages, "/unregistered-polish-path"]) {
            await page.goto(path);
            await expect(page.locator("h1,form,[role=alert]").filter({ visible: true }).first()).toBeVisible();
            await page.evaluate(() => document.fonts.ready.then(() => true));
            expect.soft(new URL(page.url()).pathname).toBe(path);
            const sample = await inspect(page);
            await info.attach(path, { body: JSON.stringify(sample), contentType: "application/json" });
            expect.soft(sample.issues, path).toEqual([]);
            expect.soft(sample.violations, path).toEqual([]);
        }
    });
}

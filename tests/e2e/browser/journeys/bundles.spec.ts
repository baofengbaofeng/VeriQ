import { installed } from "../support/install-console";
import { test, expect } from "../../support/interactive-test";

test("MVP exposes connected runtime only", async ({ page }) => {
    await installed(page);
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toBeVisible();
    await expect(page.getByRole("link", { name: "Runtimes", exact: true })).toBeVisible();
    await expect(page.locator('a[href="/bundles"]')).toHaveCount(0);
    await page.goto("/bundles");
    await expect(page.getByRole("heading", { name: "Page not found", exact: true })).toBeVisible();
});

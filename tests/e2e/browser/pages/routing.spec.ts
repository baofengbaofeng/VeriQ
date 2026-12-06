import { expect, test } from "@playwright/test";

test("root opens sign-in for a guest and an unknown route shows recovery", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL(/\/login$/);
    await page.goto("/unregistered-e2e-path");
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    await page.getByRole("link", { name: "Return to VeriQ" }).click();
    await expect(page).toHaveURL(/\/login$/);
});

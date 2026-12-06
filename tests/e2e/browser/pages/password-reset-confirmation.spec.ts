import { expect, test } from "@playwright/test";

test("a direct reset confirmation without a token cannot submit a password", async ({ page }) => {
    await page.goto("/reset/confirm");
    await expect(page.getByRole("heading", { name: "Choose a new password" })).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("missing its token");
    await expect(page.getByRole("button", { name: "Update password" })).toHaveCount(0);
    await page.getByRole("link", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/login$/);
});

import { expect, test } from "../../support/interactive-test";
import { consoleFixture } from "../support/mock-console";

test("a consumed reset link drops the password field and focuses sign-in", async ({ page }) => {
    await consoleFixture(page);
    await page.goto("/reset/confirm#token=" + crypto.randomUUID());
    const password = page.locator('input[name="newPassword"]');
    await password.fill(crypto.randomUUID());
    await page.getByRole("button", { name: "Update password" }).click();
    const receipt = page.getByRole("dialog", { name: "Operation succeeded" });
    await receipt.getByRole("button", { name: "OK" }).click();
    await expect(password).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Sign in" })).toBeFocused();
    await page.goto("/reset/confirm#token=" + crypto.randomUUID());
    await expect(password).toBeEmpty();
});

test("a new reset link in the same tab replaces the form and clears its fragment", async ({ page }) => {
    await consoleFixture(page);
    await page.goto("/reset/confirm");
    await expect(page.getByRole("alert")).toContainText("missing its token");
    const password = page.locator('input[name="newPassword"]');
    for (let i = 0; i < 2; i++) {
        await page.goto("/reset/confirm#token=" + crypto.randomUUID());
        await expect(password).toBeVisible();
        await expect(password).toBeEmpty();
        await expect.poll(() => new URL(page.url()).hash.length).toBe(0);
        await password.fill(crypto.randomUUID());
    }
    await page.reload();
    await expect(page.getByRole("alert")).toContainText("missing its token");
});

test("a direct reset confirmation without a token cannot submit a password", async ({ page }) => {
    await page.goto("/reset/confirm");
    await expect(page.getByRole("heading", { name: "Choose a new password" })).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("missing its token");
    await expect(page.getByRole("button", { name: "Update password" })).toHaveCount(0);
    await page.getByRole("link", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/login$/);
});

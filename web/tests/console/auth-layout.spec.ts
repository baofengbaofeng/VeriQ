/**
 * Authentication page layout regression: the sign-in page should be an independent full-screen split with a
 * dark brand panel on the left and a theme/language tool row at the top right, no longer showing the app
 * banner; narrow screens hide the left column.
 * Observe with the real installation state, constructing no permission or report responses.
 */

import { expect, test } from "@playwright/test";
import { installed } from "../support/install-console";

test.beforeEach(async ({ page }) => installed(page));

/**
 * After initialization the sign-in page presents an independent split: no role=banner, the left complementary
 * brand panel contains the VeriQ image, the top right keeps theme and language toggles, and form fields remain
 * accessible.
 */
test("sign-in page renders the standalone split layout", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await expect(page.getByRole("banner")).toHaveCount(0);
    const panel = page.getByRole("complementary");
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("img", { name: "VeriQ" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Dark mode" })).toBeVisible();
    await expect(page.getByRole("button", { name: "English" })).toBeVisible();
    const email = page.getByRole("textbox", { name: "Email", exact: true });
    const password = page.locator('input[type="password"][name="password"]');
    await expect(email).toHaveJSProperty("required", true);
    await expect(password).toHaveAccessibleName("Password");
    await expect(password).toHaveJSProperty("required", true);
    const emailGuidance = "Enter the email address used to sign in to VeriQ.";
    await expect(email).toHaveAccessibleDescription(emailGuidance);
    await expect(password).toHaveAccessibleDescription("Enter the password you currently use to sign in.");
    const hint = page.getByText(emailGuidance, { exact: true });
    await expect(hint).toHaveCSS("font-size", "10px");
    const [inputBox, hintBox] = await Promise.all([email.boundingBox(), hint.boundingBox()]);
    if (!inputBox || !hintBox) throw new Error("Expected visible sign-in field with guidance");
    expect(hintBox.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height);
});

/**
 * Narrow screens hide the left brand panel, keeping only the centered form and the top-right tool row,
 * ensuring the sign-in form is fully operable on small screens.
 */
test("sign-in page hides the brand panel on narrow viewports", async ({ page }) => {
    await page.setViewportSize({ width: 700, height: 844 });
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await expect(page.getByRole("complementary")).toBeHidden();
    await expect(page.getByRole("button", { name: "Dark mode" })).toBeVisible();
});

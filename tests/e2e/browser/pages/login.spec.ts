/**
 * Authentication page layout regression: the sign-in page should be an independent full-screen split with a
 * theme-aware brand panel on the left and a theme/language tool row at the bottom right, no longer showing the app
 * banner; narrow screens hide the left column.
 * Observe with the real installation state, constructing no permission or report responses.
 */

import { expect, test } from "../../support/interactive-test";
import { installed } from "../support/install-console";

test.beforeEach(async ({ page }) => installed(page));

/**
 * After initialization the sign-in page presents an independent split: no role=banner, the left complementary
 * brand panel contains the VeriQ image, the bottom right keeps theme and language toggles, and form fields remain
 * accessible.
 */
test("sign-in page renders the standalone split layout", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await expect(page.getByLabel("Password")).toHaveAttribute("autocomplete", "current-password");
    await expect(page.getByRole("banner")).toHaveCount(0);
    const panel = page.getByRole("complementary");
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("img", { name: "VeriQ" })).toBeVisible();
    const tagline = panel.locator(".vq-auth-tagline");
    await expect(page.locator(".vq-breadcrumb-row")).toHaveCount(0);
    const logo = panel.getByRole("img", { name: "VeriQ" });
    await expect(logo).toHaveAttribute("src", /logo-light/);
    for (const element of [logo, tagline]) {
        const rect = await element.boundingBox();
        expect(rect && rect.x + rect.width / 2).toBeCloseTo(320, 0);
    }
    const theme = page.getByRole("button", { name: "Dark mode" });
    await expect(theme).toHaveCSS("width", "56px");
    const language = page.getByRole("button", { name: "English", exact: true });
    await expect(language).toHaveCSS("height", "56px");
    await expect(language).toHaveCSS("width", "56px");
    await expect(language).toHaveCSS("border-radius", "100px");
    await expect(language.locator("svg")).toBeVisible();
    expect((await language.boundingBox())?.y).toBe((await theme.boundingBox())?.y);
    await expect(tagline).toHaveCSS("font-size", "16px");
    await theme.click();
    await expect(logo).toHaveAttribute("src", /logo-dark/);
    await theme.click();
    await expect(tagline).toHaveText("Reproducible verification, reliable software quality.");
    await expect(page).toHaveTitle(`VeriQ · ${(await tagline.textContent()) ?? ""}`);
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "中文" }).click();
    await expect(tagline).toHaveText("用可复现的验证，支撑软件质量。");
    await expect(page).toHaveTitle(`VeriQ · ${(await tagline.textContent()) ?? ""}`);
    await page.reload();
    await expect(page).toHaveTitle("VeriQ · 用可复现的验证，支撑软件质量。");
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "English" }).click();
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
    await expect(hint).toHaveCSS("font-size", "12px");
    const [inputBox, hintBox] = await Promise.all([email.boundingBox(), hint.boundingBox()]);
    if (!inputBox || !hintBox) throw new Error("Expected visible sign-in field with guidance");
    expect(hintBox.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height);
});

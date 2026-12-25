/**
 * The browser accesses each menu and guest page from the real sign-in entry, verifying that breadcrumbs are
 * navigable, change with path and language, and are presented uniformly on the content canvas.
 */
import { test } from "../support/editor-fixture";
import { expect, type Page } from "@playwright/test";
import { installed } from "../support/install-console";
import { profileButton, setConsoleTheme } from "../support/console-controls";

/**
 * Check the accessible navigation and current item, with the SVG only for visual identification; the home
 * page remains an in-site link, and the whole path is not merged into a non-clickable label.
 */
async function expectBreadcrumb(page: Page, current: string, label = "Breadcrumb", home = "Home") {
    const breadcrumb = page.getByRole("navigation", { name: label, exact: true });
    await expect(breadcrumb).toHaveCount(1);
    await expect(page.getByRole("main").getByRole("navigation", { name: label, exact: true })).toBeVisible();
    await expect(breadcrumb.locator('[aria-current="page"]')).toHaveText(current);
    const homeLink = breadcrumb.getByRole("link", { name: home, exact: true });
    await expect(homeLink).toHaveAttribute("href", "/");
    await expect(homeLink.locator('svg[aria-hidden="true"]')).toHaveCSS("width", "16px");
    await expect(breadcrumb.locator("ol")).toHaveCSS("font-size", "12px");
    return breadcrumb;
}

/**
 * After opening personal settings by keyboard, read the main heading's clipping state, focus, and profile-card
 * spacing, confirming that the breadcrumb still shows the current page name.
 */
test("the profile breadcrumb remains visible without a second heading row", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL("/account");
    await page.goto("/admin/users");
    await profileButton(page).press("Enter");
    await page.getByRole("menuitem", { name: "Account settings", exact: true }).press("Enter");
    await expect(page).toHaveURL("/account");
    const breadcrumb = await expectBreadcrumb(page, "Profile");
    const heading = page.getByRole("heading", { name: "Profile", exact: true, level: 1 });
    await expect(heading).not.toBeFocused();
    await expect(heading).toHaveCSS("clip", "rect(0px, 0px, 0px, 0px)");
    const profile = page.locator(".vq-profile");
    await expect(profile).toBeVisible();
    const tabs = page.getByRole("tablist", { name: "Account settings" });
    await expect(tabs.getByRole("tab")).toHaveText(["Profile", "My skills"]);
    const [breadcrumbBox, profileBox] = await Promise.all([breadcrumb.boundingBox(), tabs.boundingBox()]);
    if (!breadcrumbBox || !profileBox) throw new Error("Expected visible breadcrumb and profile");
    expect(profileBox.y - breadcrumbBox.y - breadcrumbBox.height).toBeCloseTo(12, 1);
});

test("all console routes share the icon breadcrumb below the header", async ({ page }) => {
    test.setTimeout(90_000);
    await installed(page);
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL("/account");
    await expectBreadcrumb(page, "Profile");

    /**
     * Verify direct access with real addresses, covering ordinary pages, resource submenus, and invitation and
     * error pages without an independent sidebar entry.
     */
    const routes = [
        ["/admin/users", "Users"],
        ["/admin/config", "Runtime configuration"],
        ["/workspaces?tab=members", "Workspace settings"],
        ["/runtimes", "Runtimes"],
        ["/resources/element-catalogs", "Element catalogs"],
        ["/resources/datasets", "Datasets"],
        ["/resources/fixtures", "Fixtures"],
        ["/resources/assertion", "Assertion"],
        ["/resources/environments", "Execution environments"],
        ["/resources/flows", "Flows"],
        ["/resources/cases", "Cases"],
        ["/resources/suites", "Suites"],
        ["/ai/generation-analysis", "Generation & Analysis"],
        ["/ai/history", "Call history"],
        ["/ai", "Page not found"],
        ["/reports", "Reports"],
        ["/execution-plans", "Plans"],
        ["/invitations/accept", "Accept Workspace invitation"],
        ["/resources/assertion-templates", "Page not found"],
        ["/missing-page", "Page not found"],
    ];
    for (const [path, name] of routes) {
        await page.goto(path);
        if (name === "Page not found") {
            await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
            await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toHaveCount(0);
        } else await expectBreadcrumb(page, name);
    }

    await page.goto("/resources/datasets");
    const breadcrumb = await expectBreadcrumb(page, "Datasets");
    await expect(breadcrumb.getByText("Test design", { exact: true })).toBeVisible();
    await expect(breadcrumb.getByRole("link")).toHaveCount(1);
    await expect(breadcrumb.locator('li > svg[aria-hidden="true"]').first()).toHaveCSS("width", "16px");
    await expect(breadcrumb).toHaveCSS("background-color", "rgb(249, 250, 251)");
    const banner = page.getByRole("banner");
    const headerBox = await banner.boundingBox();
    const breadcrumbBox = await breadcrumb.boundingBox();
    if (!headerBox || !breadcrumbBox) throw new Error("Breadcrumb and header must have visible bounds");
    expect(breadcrumbBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Fixtures" }).click();
    await expectBreadcrumb(page, "Fixtures");
    await page.goBack();
    await expectBreadcrumb(page, "Datasets");
    await setConsoleTheme(page, true);
    await expect(breadcrumb).toHaveCSS("background-color", "rgb(16, 24, 40)");
    await expect(breadcrumb.locator('[aria-current="page"]')).toHaveCSS("color", "rgb(242, 244, 247)");
    await profileButton(page).click();
    await page.getByRole("menuitem", { name: /Language/ }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "中文" }).click();
    const localized = await expectBreadcrumb(page, "数据集", "面包屑导航", "首页");
    await localized.getByRole("link", { name: "首页", exact: true }).click();
    await expect(page).toHaveURL("/account");
    await expectBreadcrumb(page, "个人资料", "面包屑导航", "首页");
});

test("public auth pages keep the console menu private and omit breadcrumb and help", async ({ page }) => {
    await installed(page);
    for (const [path, name] of [
        ["/login", "Sign in to VeriQ"],
        ["/setup", "Set up VeriQ"],
        ["/reset", "Reset your password"],
        ["/reset/confirm", "Choose a new password"],
    ]) {
        await page.goto(path);
        await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
        await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toHaveCount(0);
        await expect(page.locator(".vq-breadcrumb-row")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Help", exact: true })).toHaveCount(0);
        await expect(page.getByRole("navigation", { name: "Main navigation" })).toHaveCount(0);
        const language = page.getByRole("button", { name: "English", exact: true });
        await expect(language).toHaveCSS("width", "56px");
        await expect(language).toHaveCSS("height", "56px");
        await expect(language).toHaveCSS("border-radius", "100px");
        await expect(language.locator("svg")).toBeVisible();
    }
    await page.goto("/invitations/accept");
    await expectBreadcrumb(page, "Accept Workspace invitation");
    await expect(page.getByRole("navigation", { name: "Main navigation" })).toHaveCount(0);
});

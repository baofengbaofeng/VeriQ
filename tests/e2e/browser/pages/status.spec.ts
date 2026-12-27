import { expect, test } from "../../support/interactive-test";

for (const theme of ["light", "dark"]) {
    test(`status pages use shared typography in ${theme} mode`, async ({ page }) => {
        await page.addInitScript((theme) => {
            localStorage.setItem("veriq.theme", theme);
            localStorage.setItem("veriq.language", theme === "dark" ? "en" : "zh-CN");
        }, theme);
        for (const route of ["404", "500", "503", "maintenance", "coming-soon"]) {
            await page.goto("/errors/" + route);
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
            const content = page.locator(".vq-status-page");
            for (const selector of ["h1", "p", ".vq-status-page-action", "footer"]) {
                await expect(content.locator(selector)).toHaveCSS("font-size", "12px");
            }
            await expect(content.locator(".vq-status-page-action")).toHaveCSS("box-shadow", "none");
            await expect(content.locator(".vq-status-page-action")).toHaveCSS("height", "36px");
            await expect(content.locator(".vq-status-page-action")).toHaveCSS("padding-left", "12px");
            await expect(content.locator(".vq-status-page-action")).toHaveCSS("padding-right", "12px");
            await expect(content.locator(".vq-status-page-action")).toHaveCSS("text-decoration-line", "none");
        }
    });
}

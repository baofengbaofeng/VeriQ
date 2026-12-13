import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import { chooseLanguage, setConsoleTheme } from "../support/console-controls";
import { closeResourceEditor, createResource, editorScope, test } from "../support/editor-fixture";
import { installed } from "../support/install-console";

const catalog: { pages: { id: string; route: string }[] }[] = JSON.parse(
    readFileSync(new URL("../../../../guides/browser/catalog.json", import.meta.url), "utf8"),
);

function guideFrame(page: Page) {
    return page.frameLocator(".vq-page-guide-frame");
}

test("guest help follows the rendered page and never includes the navigation token", async ({ page }) => {
    await installed(page);
    await page.goto("/reset/confirm?token=guide-private-fixture");
    const help = page.getByRole("button", { name: "Help", exact: true });
    const breadcrumbRow = page.getByRole("navigation", { name: "Breadcrumb" }).locator("..");
    await expect(breadcrumbRow.getByRole("button", { name: "Help", exact: true })).toBeVisible();
    await expect(help.locator('svg[aria-hidden="true"]')).toBeVisible();
    await expect(help).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await help.click();
    const drawer = page.getByRole("dialog", { name: "Choose a new password", exact: true });
    const frame = guideFrame(page);
    await expect(drawer).toBeVisible();
    await expect(frame.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(frame.locator("html")).toHaveAttribute("lang", "en");
    await expect(frame.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(drawer.locator("iframe")).toHaveAttribute(
        "src",
        "/guides/browser/password-reset-confirmation.html?lang=en&theme=light",
    );
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(help).toBeFocused();
    await page.goto("/login");
    await help.click();
    await expect(guideFrame(page).getByRole("heading", { name: "Sign in to VeriQ", level: 1 })).toBeVisible();
    await expect(guideFrame(page).locator("article:visible")).toContainText("Each browser tab");
    await expect(page).toHaveTitle("VeriQ · Reproducible verification, reliable software quality.");
});

test("list and resource detail help follow console preferences and open the matching guide directory", async ({
    page,
}) => {
    await installed(page);
    const key = `guide-${randomUUID()}`;
    const { workspaceId } = await editorScope(page, key, "/resources/cases");
    await page.getByRole("button", { name: "Help", exact: true }).click();
    await expect(guideFrame(page).getByRole("heading", { name: "Cases", level: 1 })).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    const resource = await createResource(page, "CASE", key);
    await closeResourceEditor(page);
    await chooseLanguage(page, "zh");
    await setConsoleTheme(page, true);
    await page.goto(`/resources/cases/${resource.id}?workspaceId=${workspaceId}`);
    await expect(page).toHaveTitle(`VeriQ · ${key} · 用可复现的验证，支撑软件质量。`);
    await page.getByRole("button", { name: "帮助", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "用例详情", exact: true });
    const frame = guideFrame(page);
    await expect(drawer).toBeVisible();
    await expect(frame.getByRole("heading", { name: "用例详情", level: 1 })).toBeVisible();
    await expect(frame.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(frame.locator("html")).toHaveCSS("color-scheme", "dark");
    await expect(drawer.locator("iframe")).toHaveAttribute(
        "src",
        "/guides/browser/case-details.html?lang=zh&theme=dark",
    );

    const newTab = page.waitForEvent("popup");
    await drawer.getByRole("link", { name: "查看全部指南", exact: true }).click();
    const directory = await newTab;
    const contents = directory.getByRole("navigation", { name: "指南目录" });
    const article = directory.frameLocator("#guide-frame");
    await expect(contents.getByRole("link", { name: "用例详情", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(contents.getByRole("link")).toHaveCount(
        catalog.reduce((count, group) => count + group.pages.length, 0),
    );
    await expect(article.getByRole("heading", { name: "用例详情", level: 1 })).toBeVisible();
    await contents.getByRole("link", { name: "调用历史", exact: true }).click();
    await expect(article.getByRole("heading", { name: "调用历史", level: 1 })).toBeVisible();
    await directory.getByRole("link", { name: "English", exact: true }).click();
    await expect(article.getByRole("heading", { name: "Call history", level: 1 })).toBeVisible();
    await expect(page).toHaveTitle(`VeriQ · ${key} · 用可复现的验证，支撑软件质量。`);
    await directory.getByRole("link", { name: "Light mode", exact: true }).click();
    await expect(article.locator("html")).toHaveCSS("color-scheme", "light");
});

test("the browser guide catalog links only to complete bilingual articles", async ({ request }) => {
    const articles = catalog.flatMap((group) => group.pages);
    expect(new Set(articles.map(({ id }) => id)).size).toBe(articles.length);
    expect(new Set(articles.map(({ route }) => route)).size).toBe(articles.length);
    await Promise.all(
        articles.map(async ({ id }) => {
            const resource = await request.get(`/guides/browser/${id}.html`);
            expect(resource.ok(), id).toBe(true);
            expect(resource.headers()["content-type"]).toContain("text/html");
            const html = await resource.text();
            expect(html).toMatch(/<article lang="en">/);
            expect(html).toMatch(/<article lang="zh-CN">/);
        }),
    );
    expect((await request.get("/guides/browser/not-listed.html")).status()).toBe(404);
});

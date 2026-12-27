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

test("the full Web guide keeps its location and selected article in sync", async ({ page }) => {
    await page.goto("/guides/index.html?page=case-details&lang=zh&theme=dark");
    const sidebar = page.locator("#guide-contents");
    const current = sidebar.locator('[aria-current="page"]');
    const article = page.frameLocator("#guide-frame");
    await expect(sidebar.locator("h2 svg")).toHaveCount(catalog.length);
    await expect(sidebar.getByRole("link")).toHaveCount(catalog.flatMap((group) => group.pages).length);
    await expect(page.locator("#guide-group")).toHaveText("测试设计");
    await expect(page.locator("#guide-page")).toHaveText("用例详情");
    await expect(current).toBeInViewport();
    await expect(article.locator("html")).toHaveAttribute("data-guide-view", "full");
    const history = sidebar.getByRole("link", { name: "调用历史", exact: true });
    await history.focus();
    await history.press("Enter");
    await expect(page.locator("#guide-group")).toHaveText("AI");
    await expect(page.locator("#guide-page")).toHaveText("调用历史");
    await expect(current).toHaveText("调用历史");
    await page.getByRole("link", { name: "English", exact: true }).click();
    await page.getByRole("link", { name: "Light mode", exact: true }).click();
    await expect(current).toHaveText("Call history");
    await expect(current).toBeInViewport();
    await expect(page.locator("#guide-page")).toHaveText("Call history");
    await expect(article.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(article.getByRole("heading", { level: 1, name: "Call history" })).toBeVisible();
    await page.goBack();
    await expect(current).toHaveText("Call history");
    await expect(article.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.goBack();
    await expect(current).toHaveText("调用历史");
    await expect(article.getByRole("heading", { level: 1, name: "调用历史" })).toBeVisible();
    await page.goBack();
    await expect(current).toHaveText("用例详情");
    await expect(article.getByRole("heading", { level: 1, name: "用例详情" })).toBeVisible();
    await page.goto("/guides/browser/ai-history.html?lang=en&theme=light");
    await expect(page.locator("html")).not.toHaveAttribute("data-guide-view", "full");
    await expect(page.locator(".guide-header, #guide-contents")).toHaveCount(0);
});

test("guest pages keep reset tokens out of the standalone guides", async ({ page }) => {
    await installed(page);
    const token = "guide-private-fixture";
    const guideRequests: string[] = [];
    page.on("request", (request) => {
        if (new URL(request.url()).pathname.startsWith("/guides/")) guideRequests.push(request.url());
    });
    await page.goto("/reset/confirm?token=" + token);
    await expect(page.getByRole("heading", { name: "Choose a new password" })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Help", exact: true })).toHaveCount(0);
    await expect(page.locator(".vq-page-guide-frame")).toHaveCount(0);
    await page.getByRole("link", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page).toHaveTitle("VeriQ · Reproducible verification, reliable software quality.");
    await expect(page.getByRole("button", { name: "Help", exact: true })).toHaveCount(0);
    expect(guideRequests).toEqual([]);
    for (const [article, title] of [
        ["password-reset-confirmation", "Choose a new password"],
        ["login", "Sign in to VeriQ"],
    ]) {
        await page.goto("/guides/browser/" + article + ".html?lang=en&theme=light");
        await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute("lang", "en");
        await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    }
    await expect(page.locator("article:visible")).toContainText("Each browser tab");
    expect(guideRequests.join(" ")).not.toContain(token);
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
    await directory.close();
    await expect(frame.locator("html")).toHaveAttribute("data-theme", "dark");
    await drawer.getByRole("link", { name: "查看全部指南", exact: true }).press("Escape");
    await expect(drawer).toBeHidden();
    await expect(page.getByRole("button", { name: "帮助", exact: true })).toBeFocused();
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

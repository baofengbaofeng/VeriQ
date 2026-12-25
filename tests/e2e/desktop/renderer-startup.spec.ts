import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

async function packagedRenderer(page: Page) {
    const desktop = new URL("../../../apps/desktop/", import.meta.url);
    const config = JSON.parse(await readFile(new URL("src-tauri/tauri.conf.json", desktop), "utf8"));
    const csp: string = config.app.security.csp;
    expect(csp).not.toMatch(/'(?:unsafe|trusted-types)-eval'/);
    const dist = new URL(config.build.frontendDist + "/", new URL("src-tauri/", desktop));
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("http://tauri.localhost/**", async (route) => {
        const path = new URL(route.request().url()).pathname.slice(1) || "index.html";
        const file = new URL(path, dist);
        if (!file.href.startsWith(dist.href)) return route.abort();
        await route.fulfill({ path: fileURLToPath(file), headers: { "Content-Security-Policy": csp } });
    });
    return { errors, dist };
}

// Run the final chunks, including the lazy import after the Tauri bridge is installed.
// The source fixture alone does not exercise the CSP or the renderer bundler's dependency graph.
test("packaged desktop reaches an interactive login under the native script policy", async ({ page }) => {
    const { errors } = await packagedRenderer(page);
    await page.addInitScript(() => {
        Object.defineProperty(window, "__TAURI_INTERNALS__", {
            value: {
                async invoke(command: string) {
                    if (command === "desktop_state") return { origin: "http://127.0.0.1:8888", tray: false };
                    throw new Error("Unexpected desktop command " + command);
                },
            },
        });
    });
    await page.goto("http://tauri.localhost/");
    const login = page.getByRole("button", { name: /Sign in with browser|使用浏览器登录/ });
    await expect.poll(async () => errors[0] ?? (await login.isVisible()), { timeout: 15000 }).toBe(true);
    await expect(login).toBeEnabled();
    const language = page.locator(".vq-auth-tools .vq-language-toggle");
    await expect(language).toHaveCSS("width", "56px");
    await expect(language.locator("svg")).toBeVisible();
    await page.getByRole("button", { name: /Desktop tools|本机工具/ }).click();
    await expect(page.locator(".desktop-shell main")).toBeVisible();
    expect(errors).toEqual([]);
});

// The desktop bundle contains both its own chapters and the Web guides copied at build time.
test("the packaged guide switches language and theme and serves every article in the drawer", async ({ page }) => {
    test.setTimeout(90000);
    const { errors, dist } = await packagedRenderer(page);
    const base = "http://tauri.localhost/guides/desktop/";
    const files = new URL("guides/desktop/", dist);
    const catalog: { pages: { id: string; title: Record<"zh" | "en", string> }[] } = JSON.parse(
        await readFile(new URL("catalog.json", files), "utf8"),
    );
    const pages = catalog.flatMap((group) => group.pages);
    await page.goto(base + "index.html?lang=en&theme=light");
    const links = page.locator("#guide-contents a");
    await expect(links).toHaveCount(pages.length);
    await links.last().click();
    const selected = page.locator("#guide-contents a[aria-current=page]");
    const last = pages[pages.length - 1]!;
    await expect(selected).toHaveText(last.title.en);
    await page.locator("#guide-language").click();
    await expect(selected).toHaveText(last.title.zh);
    await page.locator("#guide-theme").click();
    await expect(page.frameLocator("#guide-frame").locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator("#guide-frame")).toHaveAttribute("title", last.title.zh);
    await page.setViewportSize({ width: 425, height: 800 });
    for (const { id } of pages) {
        const source = id.startsWith("web-") ? "browser/" + id.slice(4) : "desktop/" + id;
        const expected = await readFile(new URL("../../../guides/" + source + ".html", import.meta.url), "utf8");
        expect(await readFile(new URL(id + ".html", files), "utf8"), id).toBe(expected);
        for (const [lang, theme] of [
            ["zh", "dark"],
            ["en", "light"],
        ]) {
            await page.goto(base + id + ".html?lang=" + lang + "&theme=" + theme);
            const article = page.locator("article:visible");
            await expect(article).toHaveAttribute("lang", lang === "zh" ? "zh-CN" : "en");
            await expect(article.getByRole("heading", { level: 1 })).toBeVisible();
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
            expect(await page.evaluate(() => document.documentElement.scrollWidth), id).toBeLessThanOrEqual(425);
        }
    }
    expect(errors).toEqual([]);
});

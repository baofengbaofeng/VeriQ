import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "../support/interactive-test";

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
    // Chromium cannot resolve the native guide scheme. Check the real drawer transitions here
    // and exercise the packaged files and directory navigation independently below.
    const help = page.getByRole("button", { name: /^(Help|帮助)$/ });
    await help.press("Enter");
    const drawer = page.getByRole("dialog");
    const frame = drawer.locator("iframe.desktop-guide-frame");
    await expect(frame).toHaveAttribute(
        "src",
        /^veriq:\/\/guide\/desktop\/overview\.html\?lang=(en|zh)&theme=(light|dark)$/,
    );
    const article = new URL((await frame.getAttribute("src")) ?? "");
    await drawer.getByRole("button", { name: /^(View all guides|查看全部指南)$/ }).click();
    const index = new URL("index.html", article);
    index.searchParams.set("page", "overview");
    for (const [key, value] of article.searchParams) index.searchParams.set(key, value);
    await expect(frame).toHaveAttribute("src", index.href);
    await drawer.getByRole("button", { name: /^(Overview|工作台)$/ }).press("Enter");
    await expect(frame).toHaveAttribute("src", article.href);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(help).toBeFocused();
    expect(errors).toEqual([]);
});

// The desktop bundle contains both its own chapters and the Web guides copied at build time.
test("the packaged guide switches language and theme and serves every article in the drawer", async ({ page }) => {
    test.setTimeout(90000);
    const { errors, dist } = await packagedRenderer(page);
    const base = "http://tauri.localhost/guides/desktop/";
    const files = new URL("guides/desktop/", dist);
    const catalog: { pages: { id: string; title: Record<"zh" | "en", string> }[] }[] = JSON.parse(
        await readFile(new URL("catalog.json", files), "utf8"),
    );
    const pages = catalog.flatMap((group) => group.pages);
    await page.goto(base + "index.html?lang=en&theme=light");
    const links = page.locator("#guide-contents a");
    await expect(links).toHaveCount(pages.length);
    await links.last().click();
    const selected = page.locator("#guide-contents a[aria-current=page]");
    const last = pages.at(-1);
    if (!last) throw new Error("Desktop guide catalog is empty");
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
        ] as const) {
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

// Start the built renderer, including the production transport and operation catalog. Only Tauri's invoke boundary
// is controlled here. Returning an approved card from a synthetic HTTP handler would bypass the desktop policy.
async function packagedConversation(page: Page, capability: "LOCAL_RETENTION" | "WORKSPACE_MEMBERS") {
    const { errors } = await packagedRenderer(page);
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const sessionId = "99999999-9999-4999-8999-999999999999";
    const turnId = "88888888-8888-4888-8888-888888888888";
    const createdAt = "2026-01-01T00:00:00Z";
    const origin = "https://review.example.test";
    const user = {
        id: "22222222-2222-4222-8222-222222222222",
        email: "review@example.test",
        displayName: "Review",
        disabled: false,
        systemAdmin: false,
    };
    const workspace = {
        id: workspaceId,
        key: "review",
        name: "Review",
        revision: 1,
        archived: false,
        role: "OWNER",
        createdAt,
    };
    const agent = {
        workspaceId,
        node: "fixture",
        pid: 1,
        online: false,
        historyCount: 0,
        bundleCount: 0,
        device: { id: "33333333-3333-4333-8333-333333333333", workspaceId },
        browser: { available: true, source: "fixture", version: "158" },
    };
    const session = { id: sessionId, title: "Review", archived: false, createdAt };
    const card = { type: "OPEN_WORKSPACE_FORM", capability, workspaceId };
    const turn = {
        id: turnId,
        text: "Check settings",
        reply: "Review required",
        status: "COMPLETED",
        workspaceForm: card,
        createdAt,
        steps: [],
    };
    const rows = (...items: unknown[]) => ({ items, page: 1, size: 10, totalPages: 1, total: items.length });
    const reads: unknown[] = [];
    let pending = Promise.withResolvers<unknown>();
    type Request = { operation: string; query?: { q?: string } };
    await page.exposeFunction("invokeHost", (name: string, args?: { command?: Request }) => {
        if (name === "desktop_state")
            return { user: { user }, workspace, agent, origin, tray: true, sourceWorkbench: false, version: "test" };
        if (name === "account") return user;
        if (name === "preferences") return { sorts: {} };
        if (name === "workspaces") return rows(workspace);
        if (name === "workspace_detail" || name === "select_workspace") return workspace;
        const command = args?.command;
        if (name === "cloud_request" && command) {
            switch (command.operation) {
                case "getAgentSession":
                    return session;
                case "getAgentSettings":
                    return { providerStatus: "READY", supportsImages: true };
                case "listAgentSessions":
                    return rows(session);
                case "listAgentTurns":
                    return rows(turn);
                case "getAgentWorkspaceForm":
                    reads.push(command);
                    return pending.promise;
                case "listNotifications":
                    return { ...rows(), unreadCount: 0 };
                case "acknowledgeNotificationAgentReply":
                    return {};
                case "listMembers":
                    return command.query?.q === "missing"
                        ? rows()
                        : rows({
                              userId: "55555555-5555-4555-8555-555555555555",
                              email: "member.long.address@example.test",
                              displayName: "Member with a long display name",
                              role: "EXECUTOR",
                              status: "ACTIVE",
                              revision: 1,
                          });
                case "listAgentTasks":
                case "listInvitations":
                    return rows();
            }
        }
        const reason = `Unexpected host request ${name} ${command?.operation ?? ""}`;
        errors.push(reason);
        throw new Error(reason);
    });
    await page.addInitScript((mode) => {
        localStorage.setItem(mode, "agent");
        Object.defineProperty(window, "__TAURI_INTERNALS__", {
            value: { invoke: Reflect.get(window, "invokeHost") },
        });
    }, `veriq.mode.${origin}/${user.id}`);
    await page.goto("http://tauri.localhost/");
    const expected = { operation: "getAgentWorkspaceForm", params: { workspaceId, sessionId, turnId } };
    return {
        card,
        errors,
        reads,
        expected,
        next: () => (pending = Promise.withResolvers<unknown>()),
    };
}

async function reviewMemberList(page: Page) {
    const table = page.getByRole("table", { name: "Members", exact: true });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const edit = button("Edit membership");
    await expect(edit).toBeEnabled();
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    const checkColumns = async () => {
        const layout = await table.evaluate((element) => {
            const [number, email, name, role, status, actions] = Array.from(element.querySelectorAll("thead th"));
            if (!number || !email || !name || !role || !status || !actions)
                throw new Error("Incomplete member table headings");
            const box = (node: Element) => node.getBoundingClientRect();
            const label = document.createRange();
            label.selectNodeContents(name);
            return {
                ratio: box(email).width / box(name).width,
                nameEnd: label.getBoundingClientRect().right,
                roleStart: box(role).left,
                numberStart: box(number).left,
                emailStart: box(email).left,
                actionsEnd: box(actions).right,
                statusStart: box(status).left,
            };
        });
        expect(layout.nameEnd).toBeLessThanOrEqual(layout.roleStart);
        expect(layout.ratio).toBeCloseTo(254 / 160, 3);
        return layout;
    };
    await checkColumns();
    // The native window supports widths down to 1000px. Keep the rail visible while forcing table scrolling.
    await page.setViewportSize({ width: 1200, height: 800 });
    const split = await checkColumns();
    const viewport = page.locator(".table-scroll").filter({ has: table });
    await viewport.hover();
    await page.mouse.wheel(900, 0);
    await expect.poll(() => viewport.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    const moved = await checkColumns();
    expect(moved.statusStart).toBeLessThan(split.statusStart);
    for (const edge of ["numberStart", "emailStart", "actionsEnd"] as const)
        expect(Math.abs(moved[edge] - split[edge])).toBeLessThan(1);
    await edit.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Edit membership" });
    await expect(dialog).toContainText("member.long.address@example.test");
    await expect(button("Save member")).toBeDisabled();
    await button("Cancel").press("Enter");
    await expect(edit).toBeFocused();
    await page.setViewportSize({ width: 1280, height: 800 });
    await button("Expand page").press("Enter");
    await expect(button("Split view")).toBeVisible();
    await checkColumns();
    await button("Split view").press("Enter");
    await expect(button("Expand page")).toBeVisible();
    const search = page.getByRole("searchbox", { name: "Search users" });
    await search.fill("missing");
    await search.press("Enter");
    await expect(table.getByRole("cell", { name: "No data" })).toBeVisible();
    await checkColumns();
}

for (const entry of ["tools", "retention", "members"] as const) {
    test(`packaged Agent checks the saved workspace form before opening it (${entry})`, async ({ page }) => {
        const tools = entry === "tools";
        const members = entry === "members";
        const { card, errors, reads, expected, next } = await packagedConversation(
            page,
            members ? "WORKSPACE_MEMBERS" : "LOCAL_RETENTION",
        );
        if (tools) {
            await page.getByRole("button", { name: "Desktop tools", exact: true }).press("Enter");
            await page.locator(".desktop-sidebar").getByRole("button", { name: "Agent", exact: true }).press("Enter");
        }
        const trigger = page.getByRole(tools ? "button" : "link", {
            name: members ? "Manage workspace members and roles" : "Review this device’s retention settings",
        });
        const denied = page.getByRole("alert").filter({ hasText: "Unable to open the form" });
        const close = page.getByRole("button", { name: tools ? "Close form" : "Close page", exact: true });
        for (const result of ["denied", "changed", "approved"] as const) {
            const request = next();
            const count = reads.length;
            await trigger.press("Enter");
            await expect.poll(() => reads.length).toBe(count + 1);
            expect(reads[count]).toEqual(expected);
            await expect(trigger).toBeDisabled();
            await expect(close).toHaveCount(0);
            await expect(denied).toHaveCount(0);
            if (result === "denied") request.reject(new Error("HOST_HTTP_403 WORKSPACE_DENIED"));
            else if (result === "changed") request.resolve({ ...card, capability: "AI_PROVIDERS" });
            else request.resolve(card);
            if (result !== "approved") {
                await expect(denied).toBeVisible();
                await expect(trigger).toBeEnabled();
                await expect(close).toHaveCount(0);
            }
        }
        await expect(close).toBeVisible();
        if (tools) await expect(close).toBeFocused();
        if (members) {
            await reviewMemberList(page);
        } else {
            await expect(page.getByRole("spinbutton", { name: "Successful raw evidence days" })).toHaveValue("14");
            await expect(page.getByRole("spinbutton", { name: "Other raw evidence days" })).toHaveValue("30");
        }
        await close.press("Enter");
        await expect(trigger).toBeFocused();
        await expect(close).toHaveCount(0);
        expect(reads).toHaveLength(3);
        expect(errors).toEqual([]);
    });
}

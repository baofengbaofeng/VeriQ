import { requirePresent } from "../../../packages/contracts/src/required.ts";
import { test, expect, _electron } from "../../../apps/desktop/tests/fixtures";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startOAuthIssuer } from "../../../apps/desktop/tests/support/oauth-issuer";

/**
 * The real local Electron starts host authorization through the isolated preload, and the authorization browser
 * navigation is driven by an HTTP server exclusive to the test; PKCE and signature verification are not replaced.
 */
for (const language of ["zh", "en"] as const) {
    test(`desktop browser sign-in protects credentials (${language})`, async () => {
        const id = "66666666-6666-4666-8666-666666666666";
        const sessionId = "77777777-7777-4777-8777-777777777777";
        const base = "/api/v1/workspaces/" + id;
        const createdAt = "2026-12-01T00:00:00Z";
        const workspace = { id, name: "Release checks", key: "release", role: "OWNER", archived: false, createdAt };
        const session = { id: sessionId, workspaceId: id, title: "Release review", createdAt, archived: false };
        let writes = 0;
        const other = {
            ...workspace,
            id: "99999999-9999-4999-8999-999999999999",
            key: "second",
            name: "Second workspace",
        };
        const otherBase = "/api/v1/workspaces/" + other.id;
        let created = false;
        const turnPath = base + "/agent/sessions/" + sessionId + "/turns";
        const turn = {
            id: "88888888-8888-4888-8888-888888888888",
            text: "Review execution report",
            createdAt,
            routing: { domains: ["EXECUTION_REPORT"] },
        };
        let running = false;
        let completed = false;
        const end = { ...turn, status: "COMPLETED", reply: "[Review account](/account)" };
        let finish: (() => void) | undefined;
        const issuer = await startOAuthIssuer("normal", async (req, res, url) => {
            const path = url.pathname;
            if (
                !path.startsWith("/api/v1/workspaces") &&
                !path.startsWith("/api/v1/notifications") &&
                path !== "/api/v1/account/sessions"
            )
                return false;
            expect(req.headers.authorization).toBe("Bearer access-refreshed");
            expect(req.headers.cookie).toBeUndefined();
            const page = (items: unknown[]) => ({
                items,
                page: 1,
                size: 25,
                total: items.length,
                totalPages: items.length ? 1 : 0,
            });
            const reply = (data: unknown) => res.end(JSON.stringify({ data }));
            if (path === "/api/v1/workspaces" && req.method === "POST") {
                expect(JSON.parse(Buffer.concat(await req.toArray()).toString())).toEqual({
                    key: other.key,
                    name: other.name,
                });
                expect(created).toBe(false);
                created = true;
                reply(other);
            } else if (path === "/api/v1/workspaces") reply(page(created ? [workspace, other] : [workspace]));
            else if (path === otherBase && created) reply(other);
            else if (path === otherBase + "/agent/settings") reply({ providerStatus: "UNCONFIGURED" });
            else if (path === base) reply(workspace);
            else if (path === base + "/agent/settings") reply({ providerStatus: "READY", resolvedProviderId: id });
            else if (path === base + "/agent/sessions" && req.method === "POST") {
                expect(JSON.parse(Buffer.concat(await req.toArray()).toString())).toEqual({});
                writes++;
                reply(session);
            } else if (path === base + "/agent/sessions")
                reply(page(writes && url.searchParams.get("archived") !== "true" ? [session] : []));
            else if (path === base + "/agent/sessions/" + sessionId) reply(session);
            else if (path === turnPath + "/stream") {
                expect(req.method).toBe("POST");
                expect(JSON.parse(Buffer.concat(await req.toArray()).toString()).text).toBe(turn.text);
                res.writeHead(200, { "Content-Type": "text/event-stream" });
                const send = (event: string, data: unknown) =>
                    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
                running = true;
                send("start", { ...turn, status: "RUNNING" });
                send("specialist", { domain: "EXECUTION_REPORT", status: "RUNNING" });
                finish = () => {
                    completed = true;
                    send("specialist", { domain: "EXECUTION_REPORT", status: "SUCCEEDED" });
                    send("done", end);
                    res.end();
                };
            } else if (path === turnPath)
                reply(page(completed ? [end] : running ? [{ ...turn, status: "RUNNING" }] : []));
            else if (path === turnPath + "/" + turn.id) reply(completed ? end : { ...turn, status: "RUNNING" });
            else if (path === "/api/v1/notifications") reply({ ...page([]), unreadCount: 0, readThrough: "0" });
            else if (path === "/api/v1/notifications/stream")
                res.writeHead(200, { "Content-Type": "text/event-stream" }).end();
            else reply(page([]));
            return true;
        });
        const profile = await mkdtemp(join(tmpdir(), "veriq-oauth-gui-"));
        const electron = await _electron.launch({
            args: [resolve("out-source/main/index.js")],
            executablePath: process.env.VERIQ_TEST_ELECTRON,
            chromiumSandbox: true,
            env: {
                ...process.env,
                VERIQ_DESKTOP_PROFILE: profile,
                VERIQ_SOURCE_CONTROL_ORIGIN: issuer.origin,
                VERIQ_SOURCE_CONTROL_ORIGINS: "http://127.0.0.1:5173",
            },
        });
        try {
            await electron.evaluate(({ shell }) => {
                shell.openExternal = async (url: string) => {
                    await fetch(url);
                };
            });
            const page = await electron.firstWindow();
            await page.getByRole("combobox").first().selectOption(language);
            await expect(page.getByRole("button", { name: /使用浏览器登录|Sign in with browser/ })).toBeVisible();
            await expect(page.locator('input[type="password"], .desktop-sidebar, .desktop-header')).toHaveCount(0);
            await expect(page.locator(".vq-auth-logo")).toBeVisible();
            const tagline = (await page.locator(".vq-auth-tagline").textContent()) ?? "";
            await expect(page).toHaveTitle(`VeriQ · ${tagline}`);
            await expect(page.locator(".vq-auth-card h1")).toBeVisible();
            await page.locator(".vq-theme-toggle[aria-pressed]").click();
            await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
            await page.locator(".vq-theme-toggle[aria-pressed]").click();
            await page.screenshot({ path: test.info().outputPath("desktop-login.png") });
            const settingsLabel = language === "zh" ? "客户端设置" : "Desktop settings";
            const settings = page.getByRole("dialog", { name: settingsLabel });
            const changeOrigin = async (next: string) => {
                await settings.getByRole("combobox").selectOption(next);
                await settings.getByRole("button", { name: /^(保存|Save)$/ }).click();
                await page.getByRole("button", { name: /^(确定|OK)$/ }).click();
                await expect
                    .poll(() => page.evaluate(() => window.veriq.state().then((state) => state.origin)))
                    .toBe(next);
            };
            const opener = page.getByRole("button", { name: settingsLabel, exact: true });
            await opener.click();
            await expect(settings.getByRole("combobox")).toHaveValue(issuer.origin);
            await page.screenshot({ path: test.info().outputPath("settings.png") });
            await settings.getByRole("button", { name: /^(诊断|Diagnostics)$/ }).click();
            await expect(settings).toContainText("electron");
            await page.keyboard.press("Escape");
            await expect(opener).toBeFocused();
            await expect(page.evaluate(() => window.veriq.configure("https://untrusted.example", ""))).rejects.toThrow(
                "SOURCE_WORKBENCH_LOCAL_ONLY",
            );
            await opener.click();
            await changeOrigin("http://127.0.0.1:5173");
            await opener.click();
            await changeOrigin(issuer.origin);
            const fromMenu = async () => {
                await page.locator(".vq-user-trigger").click();
                await page.getByRole("menuitem", { name: settingsLabel }).click();
                await expect(settings.getByRole("combobox")).toHaveValue(issuer.origin);
                await page.keyboard.press("Escape");
                await expect(page.locator(".vq-user-trigger")).toBeFocused();
            };
            await page.getByRole("button", { name: /本机工具|Desktop tools/ }).click();
            await expect(page.locator(".desktop-sidebar")).toBeVisible();
            await page.getByRole("button", { name: /返回登录|Back to sign in/ }).click();
            await page.getByRole("button", { name: /使用浏览器登录|Sign in with browser/ }).click();
            await expect(page.getByRole("dialog")).toBeVisible();
            await expect(page.getByRole("dialog")).toContainText(/已登录|Signed in/, { timeout: 30000 });
            const state = await page.evaluate(() => window.veriq.state());
            expect(state.user?.user.email).toBe("employee@example.com");
            expect(JSON.stringify(state)).not.toMatch(/access-refreshed|refresh-rotated|csrfToken/);
            expect(issuer.counters().refreshes).toBe(1);
            await page.screenshot({ path: test.info().outputPath("oauth-signed-in.png"), fullPage: true });
            await page
                .getByRole("dialog")
                .getByRole("button", { name: /确定|OK/ })
                .click();
            await expect(page.getByRole("button", { name: "Release checks" })).toBeVisible();
            await expect(page).toHaveTitle(`VeriQ · ${tagline}`);
            await fromMenu();
            await page.getByRole("button", { name: /开始新对话|Start a conversation/ }).click();
            await expect(page.getByRole("button", { name: "Release review" })).toBeVisible();
            expect(writes).toBe(1);
            const message = page.getByRole("textbox", { name: /^(消息|Message)$/ });
            await message.fill(turn.text);
            await message.press("Enter");
            const rail = page.locator(".vq-desktop-tasks");
            await expect(rail.getByText(/^(执行报告|Execution report)$/)).toBeVisible();
            await expect(rail.locator('[data-state="RUNNING"]')).toBeVisible();
            requirePresent(finish)();
            await expect(rail.locator('[data-state="SUCCEEDED"]')).toBeVisible();
            await page.getByRole("link", { name: "Review account" }).click();
            const detail = page.locator(".vq-desktop-page");
            await expect(detail).toBeVisible();
            await detail.getByRole("button", { name: /^(帮助|Help)$/ }).click();
            const frame = page.locator("iframe.desktop-guide-frame");
            await expect(frame).toHaveAttribute("src", /guide\/desktop\/web-account.html/);
            await expect(frame.contentFrame().locator("article:visible h1")).toBeVisible();
            await page.keyboard.press("Escape");
            await expect(frame).toHaveCount(0);
            await page.getByRole("button", { name: /^(关闭页面|Close page)$/ }).click();
            await expect(detail).toHaveCount(0);
            const theme = language === "zh" ? "dark" : "light";
            await page.evaluate((value) => {
                document.documentElement.dataset.theme = value;
            }, theme);
            const help = page.locator(".vq-sidebar-footer").getByRole("button", { name: /^(帮助|Help)$/ });
            await help.click();
            await expect(frame).toHaveAttribute(
                "src",
                new RegExp("veriq://guide/desktop/test-agent.html[?]lang=" + language),
            );
            await expect(frame).toHaveAttribute("src", new RegExp("theme=" + theme));
            const article = frame.contentFrame().locator("article:visible");
            await expect(article.locator("h1")).toContainText("Agent");
            await expect(article).toContainText(
                language === "zh" ? "窗口标题保持不变" : "Switching workspaces leaves the title unchanged",
            );
            expect(
                await requirePresent(page.frames().find((item) => item.url().startsWith("veriq://guide/"))).evaluate(
                    () => "veriq" in window,
                ),
            ).toBe(false);
            await page.getByRole("link", { name: /查看全部指南|View all guides/ }).click();
            await expect(frame.contentFrame().locator('a[href*="page=web-account"]')).toBeVisible();
            await page.keyboard.press("Escape");
            await page.getByRole("button", { name: /网页模式|Web mode/ }).click();
            await expect(page.locator(".vq-header")).toBeVisible();
            await expect(page).toHaveTitle(`VeriQ · ${tagline}`);
            await fromMenu();
            await help.click();
            await expect(frame).toHaveAttribute("src", /guide\/desktop\/web-account.html/);
            await expect(frame.contentFrame().locator("article:visible h1")).toBeVisible();
            await page.keyboard.press("Escape");
            await page.getByRole("button", { name: /Agent 模式|Agent mode/ }).click();
            await expect(page.getByRole("button", { name: "Release review" })).toBeVisible();
            expect(writes).toBe(1);
            await expect(page.locator(".vq-agent-thread-title")).toHaveText("Release review");
            // Write through the same Web form, then re-read the directory through the employee host.
            await page.getByRole("button", { name: /网页模式|Web mode/ }).click();
            await page.getByRole("button", { name: /^(添加工作区|Add workspace)$/ }).click();
            await page.locator("#workspace-key").fill(other.key);
            await page.locator("#workspace-name").fill(other.name);
            await page.getByRole("button", { name: /^(创建工作区|Create Workspace)$/ }).click();
            await page
                .getByRole("dialog")
                .getByRole("button", { name: /^(确定|OK)$/ })
                .click();
            await expect
                .poll(() => page.evaluate(async () => (await window.veriq.state()).workspace?.id))
                .toBe(other.id);
            expect(created).toBe(true);
            await page.getByRole("button", { name: /Agent 模式|Agent mode/ }).click();
            await expect(page.getByRole("button", { name: other.name })).toHaveAttribute("aria-expanded", "true");
            await expect(page.getByRole("button", { name: session.title })).toHaveCount(0);
            await page.getByRole("button", { name: workspace.name }).click();
            await expect(page.getByRole("button", { name: session.title })).toBeVisible();
            expect(writes).toBe(1);
            await page.evaluate(() => window.veriq.logout());
            expect(issuer.counters().revoked).toBe(1);
            expect((await page.evaluate(() => window.veriq.state())).user).toBeUndefined();
        } finally {
            await electron.close();
            await issuer.close();
            await rm(profile, { recursive: true, force: true });
        }
    });
}

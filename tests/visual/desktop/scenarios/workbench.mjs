import { deviceFixture } from "./renderer.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const routes = ["overview", "resources", "recording", "reports", "ai", "conversation"];
const settingsName = /^(Desktop settings|客户端设置)$/;
const signInName = /^(Sign in with browser|使用浏览器登录)$/;

async function windowSession(options, profile, origin, run) {
    const { root, playwright, clock, environment } = options;
    const home = await mkdtemp(join(tmpdir(), "veriq-visual-"));
    const { width, height, scale } = profile;
    let app;
    try {
        app = await playwright._electron.launch({
            executablePath:
                process.env.VERIQ_TEST_ELECTRON ?? createRequire(join(root, "desktop/package.json"))("electron"),
            args: [
                join(root, "desktop/out-source/main/index.js"),
                `--force-device-scale-factor=${scale}`,
                "--disable-gpu",
                "--password-store=gnome-libsecret",
            ],
            cwd: join(root, "desktop"),
            env: {
                ...process.env,
                HOME: home,
                TZ: "UTC",
                XDG_CURRENT_DESKTOP: "KDE",
                VERIQ_DESKTOP_PROFILE: join(home, "source"),
                VERIQ_SOURCE_CONTROL_ORIGIN: origin,
                VERIQ_SOURCE_CONTROL_ORIGINS: "",
            },
            timeout: 60000,
        });
        const page = await app.firstWindow({ timeout: 60000 });
        page.setDefaultTimeout(30000);
        page.on("pageerror", (error) => console.error(error.message));
        environment.browser = await app.evaluate(
            ({ BrowserWindow }, size) => {
                BrowserWindow.getAllWindows()[0].setContentSize(...size);
                return { electron: process.versions.electron, chromium: process.versions.chrome };
            },
            [width, height],
        );
        await page.getByRole("button", { name: signInName }).waitFor();
        await page.clock.setFixedTime(new Date(clock));
        await page.evaluate(({ language, theme }) => {
            localStorage.setItem("veriq.language", language);
            localStorage.setItem("veriq.theme", theme);
        }, profile);
        await page.reload();
        await page.getByRole("button", { name: signInName }).waitFor();
        await run(app, page);
    } finally {
        await app?.close();
        await rm(home, { force: true, recursive: true });
    }
}

async function exerciseTray(app, page) {
    assert(await page.evaluate(async () => (await window.veriq.state()).tray));
    await page.getByRole("button", { name: "Minimize window" }).click();
    await app.evaluate(async ({ BrowserWindow, Menu }) => {
        const window = BrowserWindow.getAllWindows()[0];
        if (window.isVisible()) throw Error("Expected hide to tray");
        const open = Menu.getApplicationMenu().items[0].submenu.items[0];
        open.click();
        if (!window.isVisible()) throw Error("Open must show the workbench");
    });
}

async function offline(options, profile) {
    const { capture, profiles, environment } = options;
    await windowSession(options, profile, "http://127.0.0.1:5173", async (app, page) => {
        await capture(page, profile, "login", "Launch isolated source workbench");
        const opener = page.getByRole("button", { name: settingsName });
        const settings = page.getByRole("dialog", { name: settingsName });
        await opener.press("Enter");
        await settings.waitFor();
        await capture(page, profile, "connection", "Open desktop settings with Enter");
        if (profile === profiles[0]) {
            await settings.getByRole("button", { name: "Diagnostics", exact: true }).click();
            await settings
                .getByText(/electron/i)
                .first()
                .waitFor();
            await capture(page, profile, "diagnostics", "Select diagnostics");
        }
        await page.keyboard.press("Escape");
        await settings.waitFor({ state: "hidden" });
        await page.waitForFunction(() => document.activeElement?.getAttribute("aria-haspopup") === "dialog");
        assert(await opener.evaluate((node) => document.activeElement === node));
        if (profile !== profiles[0]) return;
        await page.getByRole("button", { name: "Desktop tools" }).click();
        const buttons = page.locator(".desktop-sidebar nav button");
        assert.equal(await buttons.count(), routes.length);
        for (const [index, route] of routes.entries()) {
            const button = buttons.nth(index);
            await button.click();
            await page
                .locator(".desktop-header")
                .getByText(await button.textContent(), { exact: true })
                .waitFor();
            await capture(page, profile, route, `Open offline desktop tools tab ${route}`);
        }
        await exerciseTray(app, page);
        environment.lifecycle = ["hide to tray", "restore with Open menu"];
        await page.getByRole("button", { name: "Back to sign in" }).click();
        await page.getByRole("button", { name: signInName }).waitFor();
    });
}

/** Exercise real main/preload IPC, redirect and PKCE with the existing loopback OAuth issuer. */
async function signedIn(options, profile) {
    const { capture, root } = options;
    const require = createRequire(join(root, "desktop/package.json"));
    const { startOAuthIssuer } = require("tsx/cjs/api").require(
        "./tests/support/oauth-issuer.ts",
        join(root, "desktop/package.json"),
    );
    const workspace = {
        id: "66666666-6666-4666-8666-666666666666",
        name: "Release checks",
        key: "release",
        role: "OWNER",
        archived: false,
        createdAt: "2026-12-01T00:00:00Z",
    };
    const issuer = await startOAuthIssuer("normal", async (_request, response, { pathname }) => {
        if (!/^\/api\/v1\/(workspaces|notifications|account\/sessions)/.test(pathname)) return false;
        const items = pathname === "/api/v1/workspaces" ? [workspace] : [];
        const page = { items, page: 1, size: 10, total: items.length, totalPages: items.length };
        if (pathname.endsWith("/notifications/stream")) response.writeHead(204).end();
        else {
            let data = page;
            if (pathname.endsWith(workspace.id)) data = workspace;
            if (pathname.endsWith("/agent/settings")) data = { providerStatus: "UNCONFIGURED" };
            if (pathname.endsWith("/notifications")) data = { ...page, unreadCount: 0, readThrough: "0" };
            response.end(JSON.stringify({ data }));
        }
        return true;
    });
    try {
        await windowSession(options, profile, issuer.origin, async (app, page) => {
            await app.evaluate(({ shell }, origin) => {
                shell.openExternal = async (url) => {
                    if (new URL(url).origin !== origin) throw Error("Unexpected OAuth URL");
                    await fetch(url);
                };
            }, issuer.origin);
            await page.getByRole("button", { name: signInName }).click();
            const dialog = page.getByRole("dialog");
            await dialog
                .getByText(/Signed in/)
                .first()
                .waitFor();
            await dialog.getByRole("button", { name: "OK", exact: true }).click();
            await page.getByRole("button", { name: "Release checks" }).waitFor();
            await capture(page, profile, "signed-in", "Complete browser OAuth into Agent");
            await page.locator(".vq-sidebar-footer").getByRole("button", { name: "Help", exact: true }).click();
            const frame = page.locator("iframe.desktop-guide-frame");
            await frame.contentFrame().locator("article:visible h1").waitFor();
            await capture(page, profile, "help", "Open local Agent guide");
            await page.keyboard.press("Escape");
            await frame.waitFor({ state: "hidden" });
            await page.getByRole("button", { name: "Web mode" }).click();
            await page.locator(".vq-header").waitFor();
            await capture(page, profile, "web-mode", "Switch to employee console");
        });
    } finally {
        await issuer.close();
    }
}

export async function captureDesktop(options) {
    for (const profile of options.profiles) await offline(options, profile);
    await signedIn(options, options.profiles[0]);
    await deviceFixture(options);
}

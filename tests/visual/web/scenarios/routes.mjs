import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";

const origin = "http://127.0.0.1:5173";
const guest = ["/setup", "/login", "/reset", "/reset/confirm"];
const workspace = {
    id: "00000000-0000-4000-8000-000000000098",
    name: "Release checks",
    key: "release",
    role: "OWNER",
    archived: false,
    createdAt: "2026-10-12T10:00:00Z",
};
const user = {
    id: "00000000-0000-4000-8000-000000000099",
    email: "employee@example.test",
    displayName: "Test employee",
    systemAdmin: true,
    disabled: false,
    createdAt: workspace.createdAt,
};
const runtime = {
    id: "00000000-0000-4000-8000-000000000097",
    workspaceId: workspace.id,
    name: "QA Linux",
    location: "CONNECTED_LOCAL",
    ownerType: "USER",
    ownerId: user.id,
    status: "OFFLINE",
    trustStatus: "USER_REGISTERED",
    lastSeenAt: "2026-12-02T10:14:00Z",
    sharedWithWorkspace: false,
    sharedWithUserIds: [],
    allowCredentialDelivery: false,
    canManage: true,
    capabilities: { os: "linux", arch: "x64", engineVersion: "0.1", browsers: ["chromium"] },
};
const paged = (items = []) => ({ items, page: 1, size: 10, total: items.length, totalPages: +!!items.length });
const base = `/workspaces/${workspace.id}`;
const data = {
    "/auth/session": { user, csrfToken: "fixture" },
    "/account": user,
    "/workspaces": paged([workspace]),
    [`${base}/quality/dashboard`]: {
        days: 30,
        startDay: "2026-11-03",
        asOf: "2026-12-02T10:00:00Z",
        runs: { total: 0, finished: 0, passed: 0, failed: 0, unstable: 0 },
        manual: { total: 0, passed: 0, failed: 0, blocked: 0 },
        defects: { total: 0, open: 0, inProgress: 0, readyForRetest: 0, closed: 0 },
        requirements: { total: 0, linked: 0 },
        trend: [],
    },
    [base]: workspace,
    [`${base}/runtimes`]: paged([runtime]),
    [`${base}/runtimes/${runtime.id}`]: runtime,
    "/notifications": { ...paged(), unreadCount: 0, readThrough: "0", deliveryThrough: "0", deliveryRevision: "0" },
};
// Use the original employee and device under the control API response format.
function controlResponse(path, current) {
    const membership = {
        workspaceId: workspace.id,
        name: workspace.name,
        role: workspace.role,
        key: workspace.key,
        createdAt: workspace.createdAt,
        revision: 1,
    };
    const list = (item) => ({ items: [item], page: 1, size: 10, total: 1 });
    if (path === "/me") {
        if (guest.includes(current)) return { status: 401, json: { code: "AUTHENTICATION_REQUIRED" } };
        return {
            json: {
                accountId: user.id,
                displayName: user.displayName,
                systemAdmin: user.systemAdmin,
                email: user.email,
                createdAt: user.createdAt,
                expiresAt: "2026-12-03T12:30:00Z",
                workspaces: [membership],
            },
        };
    }
    if (path === "/setup") return { json: { initialized: current !== "/setup" } };
    if (path === "/account/preferences") return { json: { timeZone: "UTC", sorts: {} } };
    if (path === "/notifications") return { json: data[path] };
    if (path === `${base}/service-accounts`) return { json: paged() };
    if (path === "/workspaces") return { json: list(membership) };
    if (path === base) return { json: membership };
    if (path === `${base}/members`) return { json: paged() };
    const device = {
        runtimeId: runtime.id,
        ownerId: runtime.ownerId,
        ownerType: runtime.ownerType,
        canManage: runtime.canManage,
        sharedWithWorkspace: runtime.sharedWithWorkspace,
        sharedWithUserIds: runtime.sharedWithUserIds,
        trustStatus: runtime.trustStatus,
        allowCredentialDelivery: runtime.allowCredentialDelivery,
        lastSeenAt: runtime.lastSeenAt,
        enrolled: true,
        name: runtime.name,
        online: false,
        engineId: runtime.capabilities.engineVersion,
        capabilities: {
            os: runtime.capabilities.os,
            arch: runtime.capabilities.arch,
            browsers: runtime.capabilities.browsers,
        },
        quota: 1,
        revision: 1,
    };
    if (path === `${base}/devices`) return { json: list(device) };
    if (path === `${base}/devices/${runtime.id}`) return { json: device };
}

async function serve(route, dist, state) {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/v1/")) {
        const path = url.pathname.slice(7);
        const error = (status, code) => route.fulfill({ status, json: { code, message: code } });
        if (request.method() !== "GET") return error(405, "METHOD_NOT_ALLOWED");
        if (state.control) {
            if (path === `${base}/devices` && url.searchParams.has("q")) {
                await state.loading.promise;
                return route.fulfill({ json: paged() });
            }
            const response = controlResponse(path, state.route);
            if (response) return route.fulfill(response);
            if (path === "/notifications/stream") return route.fulfill({ status: 204 });
            if (path === `${base}/quality/dashboard`) return route.fulfill({ json: data[path] });
            const collection = path.startsWith(`${base}/`) ? path.slice(base.length) : path;
            if (
                [
                    "/account/sessions",
                    "/admin/audit",
                    "/admin/users",
                    "/ai/generations",
                    "/ai/generations/usage",
                    "/ai/providers",
                    "/audit",
                    "/execution-plans",
                    "/manual-tests",
                    "/requirement-documents",
                    "/resources",
                    "/runs",
                    "/test-defects",
                ].includes(collection)
            )
                return route.fulfill({ json: paged() });
            throw new Error(`Missing control fixture for ${path}`);
        }
        if (path === "/auth/session" && guest.includes(state.route)) return error(401, "UNAUTHENTICATED");
        if (path === "/notifications/stream") return route.fulfill({ status: 204 });
        if (path.endsWith(`/${runtime.id}`) && !Object.hasOwn(data, path)) return error(404, "NOT_FOUND");
        if (path.endsWith("/runtimes") && url.searchParams.has("q")) {
            await state.loading.promise;
            return route.fulfill({ json: { code: "OK", data: paged() } });
        }
        const value = path === "/setup" ? { initialized: state.route !== "/setup" } : (data[path] ?? paged());
        return route.fulfill({ json: { code: "OK", data: value } });
    }
    if (url.pathname === "/component-preview/data") return route.fulfill({ json: paged() });
    const path = resolve(dist, request.isNavigationRequest() ? "index.html" : `.${url.pathname}`);
    assert(path.startsWith(dist + sep));
    return route.fulfill({ path });
}

async function deviceJourney(page, profile, capture, state) {
    const button = (name) => page.getByRole("button", { name, exact: true });
    const modal = page.getByRole("dialog");
    await button("View device details").press("Enter");
    await modal.waitFor();
    await capture(page, profile, "device-detail", "Open QA Linux details with Enter");
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "hidden" });
    const manage = button("Device sharing");
    await manage.click();
    await button("Save sharing").waitFor();
    await capture(page, profile, "device-sharing", "Open Device sharing");
    await button("Revoke device").click();
    await button("Cancel").last().waitFor();
    await capture(page, profile, "device-confirm", "Open revoke confirmation without submitting");
    await button("Cancel").last().click();
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "hidden" });
    // Closing the dialog unmounts it before the focus-restoration callback
    // runs. Observe the actual focus without moving it on behalf of the UI.
    await page.waitForFunction((node) => document.activeElement === node, await manage.elementHandle(), {
        timeout: 2000,
    });
    assert(await manage.evaluate((node) => node === document.activeElement));
    const search = page.getByRole("searchbox", { name: "Search devices" });
    await search.fill("missing");
    await page
        .getByRole("table", { name: "Registered devices" })
        .getByRole("status", { name: "Loading devices…" })
        .waitFor();
    await capture(page, profile, "device-loading", "Hold filtered page response");
    state.loading.resolve();
    await page.getByText("No matching devices").waitFor();
    await capture(page, profile, "device-empty", "Release empty filtered page");
}

export async function captureWeb({
    playwright,
    root,
    repository = root,
    clock,
    profiles,
    environment,
    capture,
    control = false,
    subset = false,
}) {
    const dist = resolve(root, "web/dist");
    const pages = await readFile(resolve(repository, "tests/e2e/WEB-PAGES.md"), "utf8");
    const routes = [...pages.matchAll(/^\| `(\/[^\x60]*)`/gm)].map((m) => m[1]);
    assert(routes.includes("/runtimes") && routes.includes("/login"));
    // Compare the archived original and candidate under identical software
    // rasterization. Preserve the historical default renderer independently.
    if (process.env.VERIQ_VISUAL_SOFTWARE === "1") {
        environment.chromiumArgs = [
            "--disable-gpu",
            "--num-raster-threads=1",
            "--disable-threaded-animation",
            "--disable-threaded-scrolling",
            "--disable-partial-raster",
            "--force-color-profile=srgb",
        ];
    }
    const browser = await playwright.chromium.launch({
        args: environment.chromiumArgs,
        executablePath: process.env.VERIQ_TEST_BROWSER || "/usr/bin/chromium",
    });
    environment.browser = browser.version();
    const errors = [];
    const primary = ["/login", "/runtimes"];
    const inventory = [...primary, ...routes.filter((route) => !primary.includes(route)), "/unregistered"];
    try {
        for (const profile of profiles) {
            const { language, theme, width, height, scale } = profile;
            const page = await browser.newPage({
                locale: language === "zh" ? "zh-CN" : "en-US",
                timezoneId: "UTC",
                viewport: { width, height },
                deviceScaleFactor: scale,
                colorScheme: theme,
                reducedMotion: "reduce",
            });
            page.setDefaultTimeout(30000);
            const state = { control, loading: Promise.withResolvers() };
            await page.route("**/*", (route) => serve(route, dist, state));
            await page.clock.setFixedTime(new Date(clock));
            await page.addInitScript(({ language, theme }) => {
                localStorage.setItem("veriq.language", language);
                localStorage.setItem("veriq.theme", theme);
            }, profile);
            page.on("pageerror", (error) => {
                console.error("pageerror", state.route, error.message);
                errors.push(state.route);
            });
            for (const route of !subset && profile === profiles[0] ? inventory : primary) {
                state.route = route;
                const path = route.replace(/:\w+/, runtime.id);
                await page.goto(origin + path, { waitUntil: "networkidle" });
                await page.locator("#root > *").first().waitFor({ state: "attached" });
                if (route === "/runtimes") await page.getByText(runtime.name, { exact: true }).waitFor();
                // Home redirects to the profile. The source editor starts after the initial React commit.
                if (route === "/") await page.getByRole("heading", { name: "Profile", exact: true }).waitFor();
                if (route === "/ai/generation-analysis")
                    await page.getByRole("textbox", { name: "Supplied nonsecret test data JSON" }).waitFor();
                if (route === "/component-preview") {
                    // Each variant is a real same-origin renderer with its own fonts and lazy imports.
                    await page.locator("iframe[data-preview][height]").nth(2).waitFor({ timeout: 90000 });
                } else {
                    await page.locator(".vq-spinner:visible").first().waitFor({ state: "hidden" });
                }
                const name = route.slice(1).replace(/:\w+/, "missing").replaceAll("/", "-") || "root";
                await capture(page, profile, name, `Navigate ${route}`);
                if (profile !== profiles[0]) continue;
                if (route === "/runtimes" && (!subset || process.env.VERIQ_VISUAL_DEVICE_JOURNEY === "1"))
                    await deviceJourney(page, profile, capture, state);
                if (route === "/login") {
                    await page.keyboard.press("Tab");
                    await page.keyboard.press("Enter");
                    assert(await page.locator("#main-content").evaluate((node) => node === document.activeElement));
                    await page.getByRole("button", { name: "English", exact: true }).click();
                    await page.getByRole("menuitemradio", { name: "中文" }).waitFor();
                    await capture(page, profile, "language-menu", "Skip to main and open language menu");
                }
            }
            await page.close();
        }
        assert.deepEqual(errors, [], "Uncaught errors invalidate the capture");
    } finally {
        await browser.close();
    }
}

import assert from "node:assert/strict";
import { resolve, sep } from "node:path";
import { routeName } from "../../scenarios.mjs";
import { recoverWorkspace, retryResource, selectWorkspace } from "./recovery.mjs";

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
const resource = `${base}/resources/${runtime.id}`;
const resourceEndpoint = `/api/v1${resource}`;
const data = {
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
    "/notifications": { ...paged(), unreadCount: 0, readThrough: "0", deliveryThrough: "0", deliveryRevision: "0" },
};
// Project account and device data using the Rust HTTP response shapes.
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
    if (path === "/admin/config") return { json: { ...paged(), rights: [] } };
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
    if (path === `${base}/devices/${runtime.id}/browser`) return { json: { health: "UNKNOWN" } };
    if (path === `${base}/devices/${runtime.id}/quota`)
        return { json: { quota: device.quota, revision: device.revision } };
}

async function serve(route, dist, state) {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/v1/")) {
        const path = url.pathname.slice(7);
        const error = (status, code) => route.fulfill({ status, json: { code, message: code } });
        if (path === "/notifications/stream" && request.method() === "POST")
            return route.fulfill({ contentType: "text/event-stream", body: "" });
        if (request.method() !== "GET") return error(405, "METHOD_NOT_ALLOWED");
        if (path === `${base}/devices` && url.searchParams.has("q")) {
            await state.loading.promise;
            return route.fulfill({ json: paged() });
        }
        const response = controlResponse(path, state.route);
        if (response) return route.fulfill(response);
        if (path === resource) {
            state.resourceReads++;
            return route.fulfill({
                status: 404,
                json: { code: "NOT_FOUND", message: "Resource not found.", requestId: "visual-missing-resource" },
            });
        }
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
    if (url.pathname === "/component-preview/data") return route.fulfill({ json: paged() });
    const path = resolve(dist, request.isNavigationRequest() ? "index.html" : `.${url.pathname}`);
    assert(path.startsWith(dist + sep));
    return route.fulfill({ path });
}

async function deviceJourney(page, profile, capture, state) {
    const button = (name) => page.getByRole("button", { name, exact: true });
    const modal = page.getByRole("dialog");
    await button("View device details").press("Enter");
    await modal.getByRole("status").filter({ hasText: "UNKNOWN" }).waitFor();
    assert(await modal.getByRole("radio", { name: "Headless" }).isDisabled());
    assert(await modal.getByRole("radio", { name: "Windowed" }).isDisabled());
    await modal.getByRole("spinbutton", { name: /Concurrency quota/, disabled: false }).waitFor();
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
    const table = page.getByRole("table", { name: "Registered devices", exact: true });
    await table.getByRole("cell", { name: "No data", exact: true }).waitFor();
    assert.equal(await search.inputValue(), "missing");
    assert.equal(await table.getByRole("row").count(), 2);
    assert.equal(await table.getByText(runtime.name, { exact: true }).count(), 0);
    await capture(page, profile, "device-empty", "Release empty filtered page");
}

export async function captureWeb({ playwright, root, options, clock, cases, environment, capture }) {
    const dist = resolve(root, "web/dist");
    // Use identical software rendering settings when comparing two independent captures.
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
    const browser = await playwright.chromium.launch({ ...options, args: environment.chromiumArgs });
    environment.browser = browser.version();
    const errors = [];
    try {
        for (const { profile, pages, interactive } of cases) {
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
            const state = { loading: Promise.withResolvers(), resourceReads: 0 };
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
            for (const route of pages) {
                state.route = route;
                // Missing-resource states must reach the resource lookup in an authorized workspace.
                // A missing workspace would stop earlier at the directory and never exercise that lookup.
                const detail = route.startsWith("/resources/") && route.includes(":");
                const address = route.replace(/:\w+/, runtime.id);
                const reads = state.resourceReads;
                if (route === "/resources/datasets/:datasetId") {
                    await page.goto(origin + address, { waitUntil: "networkidle" });
                    await page
                        .getByRole("main")
                        .getByRole("alert")
                        .filter({ hasText: "Invalid Workspace link." })
                        .waitFor();
                    await capture(page, profile, "dataset-invalid-workspace", "Open dataset link without workspaceId");
                    await selectWorkspace(page, workspace);
                    assert.equal(state.resourceReads, reads, "An invalid workspace must not read resource metadata");
                }
                const path = detail ? `${address}?workspaceId=${workspace.id}` : address;
                await page.goto(origin + path, { waitUntil: "networkidle" });
                await page.locator("#root > *").first().waitFor({ state: "attached" });
                if (route === "/runtimes") await page.getByText(runtime.name, { exact: true }).waitFor();
                // Home redirects to the profile. The source editor starts after the initial React commit.
                if (route === "/") await page.getByRole("heading", { name: "Profile", exact: true }).waitFor();
                if (detail) {
                    await page
                        .getByRole("heading", { name: /details$/i, level: 1 })
                        .first()
                        .waitFor();
                    await page.getByRole("main").getByRole("alert").filter({ hasText: "NOT_FOUND" }).waitFor();
                    assert.equal(
                        state.resourceReads,
                        reads + 1,
                        "Read the absent resource in the authorized workspace",
                    );
                }
                assert.equal(new URL(page.url()).pathname, route === "/" ? "/account" : path.split("?")[0]);
                if (route === "/ai/generation-analysis")
                    await page.getByRole("textbox", { name: "Supplied nonsecret test data JSON" }).waitFor();
                if (route === "/component-preview") {
                    // Each variant is a real same-origin renderer with its own fonts and lazy imports.
                    await page.locator("iframe[data-preview][height]").nth(2).waitFor({ timeout: 90000 });
                } else {
                    await page.locator(".vq-spinner:visible").first().waitFor({ state: "hidden" });
                }
                await capture(page, profile, routeName(route), `Navigate ${route}`);
                if (detail) {
                    await retryResource(page, resourceEndpoint, language);
                    assert.equal(state.resourceReads, reads + 2, "Retry only the missing resource");
                }
                if (!interactive) continue;
                if (route === "/runtimes") await deviceJourney(page, profile, capture, state);
                if (route === "/login") {
                    await page.keyboard.press("Tab");
                    await page.keyboard.press("Enter");
                    assert(await page.locator("#main-content").evaluate((node) => node === document.activeElement));
                    await page.getByRole("button", { name: "English", exact: true }).click();
                    await page.getByRole("menuitemradio", { name: "中文" }).waitFor();
                    await capture(page, profile, "language-menu", "Skip to main and open language menu");
                }
            }
            if (width >= 1280 && scale === 1) {
                state.route = "/resources/datasets/:datasetId";
                const link = `${origin}/resources/datasets/${runtime.id}?workspaceId=${workspace.id}`;
                await recoverWorkspace(page, language, link, `/api/v1${base}`, resourceEndpoint);
            }
            await page.close();
        }
        assert.deepEqual(errors, [], "Uncaught errors invalidate the capture");
    } finally {
        await browser.close();
    }
}

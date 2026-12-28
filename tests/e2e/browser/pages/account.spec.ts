import { identityFixture } from "../support/control-session";
/**
 * Verify session display and single-session revocation through real account routes without connecting a
 * development account. Synthetic network boundaries control the timing of confirmation, old sessions, and
 * refresh failures.
 */
import { randomUUID } from "node:crypto";
import { tableDownload } from "../support/table-download";
import { expect, test } from "../../support/interactive-test";
import { acknowledgeOperation } from "../support/editor-fixture";
import { acknowledgeBrowserAudit } from "../support/browser-audit";

test("account sessions expose safe summaries and revoke only the confirmed other session", async ({ page }) => {
    const user = {
        id: randomUUID(),
        email: `session-summary-${randomUUID()}@example.test`,
        displayName: "Synthetic session owner",
        disabled: false,
        systemAdmin: false,
        createdAt: "2026-01-01T00:00:00Z",
    };
    const times = { createdAt: "2026-01-01T01:00:00Z", expiresAt: "2026-01-03T04:00:00Z" };
    const current = {
        ...times,
        id: randomUUID(),
        current: true,
        browser: "CHROME",
        browserVersion: "142.0.7444.175",
        operatingSystem: "WINDOWS",
        operatingSystemVersion: "11",
    };
    const other = {
        ...times,
        id: randomUUID(),
        current: false,
        browser: "FIREFOX",
        browserVersion: "137.0.2",
        operatingSystem: "LINUX",
        lastActiveAt: "2026-01-01T09:10:00Z",
    };
    const legacy = { ...times, id: randomUUID(), current: false };
    let sessions = [current, other, legacy];
    const revoked: string[] = [];
    let failRefresh = false;
    let releaseRevocation = () => {};
    const waitForRelease = new Promise<void>((resolve) => {
        releaseRevocation = resolve;
    });
    await page.addInitScript(() => {
        document.cookie = "veriq_csrf=synthetic; Path=/";
    });
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const { pathname } = new URL(request.url());
        if (request.method() === "DELETE") {
            const id = pathname.split("/").at(-1) ?? "";
            expect([other.id, legacy.id]).toContain(id);
            expect(pathname).toBe(`/api/v1/account/sessions/${id}`);
            expect(request.headers()["x-csrf-token"]).toBe("synthetic");
            expect(request.postData()).toBeNull();
            revoked.push(id);
            if (revoked.length === 1) {
                return route.fulfill({
                    status: 503,
                    json: { code: "SERVICE_UNAVAILABLE", message: "Unable to revoke this session." },
                });
            }
            sessions = sessions.filter((session) => session.id !== id);
            if (id === legacy.id)
                return route.fulfill({
                    status: 404,
                    json: { code: "SESSION_NOT_FOUND", message: "Active session not found" },
                });
            await waitForRelease;
            failRefresh = true;
            return route.fulfill({ json: {} });
        }
        expect(request.method()).toBe("GET");
        if (pathname === "/api/v1/account/sessions" && failRefresh) {
            failRefresh = false;
            return route.fulfill({
                status: 503,
                json: { code: "SERVICE_UNAVAILABLE", message: "Session list unavailable." },
            });
        }
        const q = new URL(request.url()).searchParams.get("q")?.toLowerCase() ?? "";
        const matches = sessions.filter((row) =>
            Object.values(row).some((value) => String(value).toLowerCase().includes(q)),
        );
        const empty = { items: [], page: 1, size: 25, total: 0, totalPages: 0 };
        const data: Record<string, unknown> = {
            "/api/v1/setup": { initialized: true },
            "/api/v1/me": identityFixture(user),
            "/api/v1/account/sessions": {
                items: matches,
                page: 1,
                size: Number(new URL(route.request().url()).searchParams.get("size")),
                total: matches.length,
                totalPages: matches.length ? 1 : 0,
            },
        };
        return route.fulfill({ json: data[pathname] ?? empty });
    });
    await acknowledgeBrowserAudit(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/account");
    const profile = page.getByRole("tabpanel", { name: "Profile", exact: true });
    await expect(profile.getByText(user.displayName, { exact: true })).toHaveCount(1);
    await expect(profile.getByText(user.email, { exact: true })).toBeVisible();
    await expect(profile.getByRole("heading", { level: 2 })).toHaveText(["Personal information", "Active sessions"]);
    const summary = profile.locator("dl");
    const sessionGrid = profile.locator(".vq-data-table");
    await expect(sessionGrid).toBeVisible();
    const layout = await Promise.all([profile, summary, sessionGrid].map((area) => area.boundingBox()));
    const [panel, details, list] = layout;
    if (!panel || !details || !list) throw new Error("Missing account content");
    expect(Math.abs(list.x - panel.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(list.width - panel.width)).toBeLessThanOrEqual(1);
    expect(details.y + details.height).toBeLessThan(list.y);
    await expect(sessionGrid).toBeInViewport({ ratio: 1 });
    const revokeAll = page.getByRole("button", { name: "Revoke all sessions and sign out", exact: true });
    await revokeAll.click();
    await expect(page.getByRole("dialog", { name: "Revoke all sessions and sign out" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(revokeAll).toBeFocused();
    const table = page.getByRole("table", { name: "Active sessions", exact: true });
    const currentRow = table.getByRole("row").filter({ hasText: "This session" });
    const otherRow = table.getByRole("row").filter({ hasText: "Firefox 137.0.2 / Linux" });
    const revoke = otherRow.getByRole("button", { name: "Revoke session", exact: true });
    await expect(table.getByRole("columnheader")).toHaveText([
        "#",
        "Session",
        "Browser / System",
        "Recent activity",
        "Signed in",
        "Expires",
        "",
    ]);
    await expect(currentRow.getByText("Chrome 142.0.7444.175 / Windows 11", { exact: true })).toBeVisible();
    await expect(currentRow.getByText("This session", { exact: true })).toBeVisible();
    await expect(currentRow.locator(".vq-status-tag")).toHaveCount(0);
    await expect(currentRow.getByRole("button", { name: "This session", exact: true })).toBeDisabled();
    await expect(currentRow.getByRole("button").locator("svg")).toHaveCount(1);
    await expect(revoke.locator("svg")).toHaveCount(1);
    await expect(revoke).toHaveText("");
    await expect(otherRow.locator(`time[datetime="${other.lastActiveAt}"]`)).toBeVisible();
    await expect(otherRow.locator(`time[datetime="${times.createdAt}"]`)).toBeVisible();
    await expect(otherRow.locator(`time[datetime="${times.expiresAt}"]`)).toBeVisible();
    const legacyRow = table.getByRole("row").filter({ hasText: "Other session" }).filter({ hasNotText: "Firefox" });
    await expect(legacyRow.getByRole("cell").nth(2)).toBeEmpty();
    await expect(legacyRow.getByRole("cell").nth(3)).toBeEmpty();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);

    const search = page.getByRole("searchbox", { name: "Search sessions", exact: true });
    await search.fill("no matching session");
    await expect(table).toContainText("No data");
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(otherRow).toBeVisible();
    await search.fill("Linux");
    await expect(table.getByRole("row")).toHaveCount(2);
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    const download = await downloading;
    try {
        const sheet = await tableDownload(page, download);
        const cells = sheet.flat().join("\n");
        expect(sheet[1].slice(0, 2)).toEqual(["Other session", "Firefox 137.0.2 / Linux"]);
        expect(cells.includes(other.id) || cells.includes("Revoke session") || cells.includes("Chrome")).toBe(false);
    } finally {
        await download.delete();
    }
    const confirm = page.getByRole("dialog", { name: "Revoke session", exact: true });
    const confirmButton = confirm.getByRole("button", { name: "Revoke session", exact: true });
    await revoke.click();
    await expect(confirm).toContainText("Firefox 137.0.2 / Linux");
    expect(revoked).toEqual([]);
    await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(revoke).toBeFocused();
    expect(revoked).toEqual([]);

    await revoke.click();
    await confirmButton.click();
    await acknowledgeOperation(page, "Unable to revoke this session", "failed");
    await expect(revoke).toBeEnabled();
    await expect(revoke).toBeFocused();
    await revoke.click();
    await confirmButton.click();
    try {
        await expect(confirm).toBeHidden();
        await expect(page.getByRole("dialog", { name: "Operation feedback", exact: true })).toBeVisible();
        await expect.poll(() => revoked).toEqual([other.id, other.id]);
    } finally {
        releaseRevocation();
    }
    await acknowledgeOperation(page, "Session revoked");
    await expect(otherRow).toHaveCount(0);
    await expect(search).toHaveValue("Linux");
    await expect(page.getByText("Sessions could not be loaded.", { exact: true })).toBeVisible();
    await expect(table.getByRole("columnheader")).toHaveCount(7);
    await expect(table.getByRole("cell")).toHaveAttribute("colspan", "7");
    await expect(table.getByRole("alert")).toHaveText("Sessions could not be loaded.");
    await expect(table.locator("tbody tr")).toHaveCSS("height", "48px");
    await expect(page.getByText("Showing 0 to 0", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Retry sessions", exact: true }).press("Enter");
    await expect(search).toBeFocused();
    await search.clear();
    await expect(currentRow).toBeVisible();
    await expect(page.getByText("Sessions could not be loaded.", { exact: true })).toHaveCount(0);
    await legacyRow.getByRole("button", { name: "Revoke session", exact: true }).click();
    await confirmButton.click();
    await acknowledgeOperation(page, "Active session not found", "failed");
    await expect(legacyRow).toHaveCount(0);
    await expect(currentRow).toBeVisible();
    await expect(page).toHaveURL("/account");
});

test("the account footer aligns its menu and opens theme, language, and searchable time zones", async ({ page }) => {
    const { consoleFixture, user } = await import("../support/mock-console");
    const stamp = "2026-01-01T12:00:00Z";
    const displayName = "Owner of the exceptionally long quality and verification workspace account";
    await consoleFixture(page);
    await page.route("**/api/v1/me", (route) => route.fulfill({ json: identityFixture({ ...user, displayName }) }));
    await page.route("**/api/v1/account/sessions?*", (route) =>
        route.fulfill({
            json: {
                items: [{ id: randomUUID(), current: true, createdAt: stamp, expiresAt: stamp, lastActiveAt: stamp }],
                page: 1,
                size: 10,
                total: 1,
                totalPages: 1,
            },
        }),
    );
    await page.addInitScript((id) => {
        const key = `veriq.time-zone.${id}`;
        if (!localStorage.getItem(key)) localStorage.setItem(key, "UTC");
        if (!localStorage.getItem("veriq.theme")) localStorage.setItem("veriq.theme", "light");
    }, user.id);
    await page.goto("/account");
    const time = page.locator(`time[datetime="${stamp}"]`).first();
    await expect(time).toContainText("12:00:00");
    const sidebar = page.getByRole("complementary");
    const row = sidebar.locator(".vq-sidebar-account-row");
    const name = sidebar.getByRole("button", { name: displayName, exact: true });
    const help = sidebar.getByRole("button", { name: "Help", exact: true });
    const helpIcon = help.locator("svg");
    await expect(page.getByRole("main").getByRole("button", { name: "Help", exact: true })).toHaveCount(0);
    await expect(name.locator(".vq-user-name")).toHaveCSS("text-overflow", "ellipsis");
    const [nameBox, helpBox] = await Promise.all([name.boundingBox(), help.boundingBox()]);
    expect(helpBox?.x).toBeGreaterThan((nameBox?.x ?? 0) + (nameBox?.width ?? 0));
    await help.hover();
    await expect(row).toHaveCSS("background-color", "rgb(242, 244, 247)");
    await expect(help).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(helpIcon).toBeVisible();
    await expect(helpIcon).toHaveCSS("width", "14px");
    await expect(helpIcon).toHaveCSS("stroke", "rgb(36, 49, 73)");
    const footer = sidebar.locator(".vq-sidebar-footer");
    const [footerBox, rowBox] = await Promise.all([footer.boundingBox(), row.boundingBox()]);
    if (!footerBox || !rowBox || !nameBox || !helpBox) {
        throw new Error("Expected both controls in the sidebar account row");
    }
    const topBorder = await footer.evaluate((element) => {
        const style = getComputedStyle(element);
        return Number.parseFloat(style.borderTopWidth);
    });
    expect(rowBox.x - footerBox.x).toBeCloseTo(20, 0);
    expect(footerBox.x + footerBox.width - rowBox.x - rowBox.width).toBeCloseTo(20, 0);
    expect(rowBox.y - footerBox.y - topBorder).toBeCloseTo(12, 0);
    expect(footerBox.y + footerBox.height - rowBox.y - rowBox.height).toBeCloseTo(12, 0);
    expect(nameBox.x - rowBox.x).toBeCloseTo(8, 0);
    expect(rowBox.x + rowBox.width - helpBox.x - helpBox.width).toBeCloseTo(8, 0);
    expect(nameBox.y - rowBox.y).toBeCloseTo(4, 0);
    expect(rowBox.y + rowBox.height - nameBox.y - nameBox.height).toBeCloseTo(4, 0);
    await name.hover();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect(name).not.toHaveAttribute("title");
    await name.click();
    const menu = page.locator(".vq-profile-menu");
    await expect(menu).toBeVisible();
    const menuBox = await menu.boundingBox();
    expect(menuBox?.x).toBeCloseTo(rowBox.x, 0);
    expect(menuBox?.width).toBeCloseTo(rowBox.width, 0);
    const zones = page.getByRole("menuitem", { name: "Time zone", exact: true });
    await expect(zones.locator("svg use").first()).toHaveAttribute("href", /#time-zone$/u);
    await zones.hover();
    const search = page.getByRole("searchbox", { name: "Search time zones", exact: true });
    await search.fill("unused-place");
    const empty = page.getByRole("status").filter({ hasText: "No matching time zones" });
    await expect(empty).toBeVisible();
    await expect(empty).toHaveCSS("color", "rgb(102, 112, 133)");
    await search.fill("tokyo");
    await expect(page.getByRole("menuitemradio")).toHaveCount(1);
    await page.getByRole("menuitemradio", { name: "Asia/Tokyo", exact: true }).click();
    await expect(time).toHaveText("2026-01-01 21:00:00");
    await page.reload();
    await expect(time).toHaveText("2026-01-01 21:00:00");
    await name.press("Enter");
    await zones.focus();
    await zones.press("ArrowRight");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
    await search.fill("TOKYO");
    await expect(page.getByRole("menuitemradio", { name: "Asia/Tokyo", exact: true })).toBeChecked();
    await search.fill("UTC");
    await search.press("ArrowDown");
    const utc = page.getByRole("menuitemradio", { name: "UTC", exact: true });
    await expect(utc).toBeFocused();
    await utc.press("ArrowUp");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("UTC");
    await search.press("ArrowUp");
    await expect(utc).toBeFocused();
    await utc.press("ArrowDown");
    await expect(search).toBeFocused();
    await search.press("ArrowDown");
    await utc.press("Enter");
    await expect(time).toContainText("12:00:00");
    await name.click();
    const theme = page.getByRole("menuitem", { name: "Theme", exact: true });
    await theme.hover();
    await expect(page.getByRole("menuitemradio", { name: "Light theme", exact: true })).toBeChecked();
    await page.getByRole("menuitemradio", { name: "Dark theme", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await help.hover();
    await expect(row).toHaveCSS("background-color", "rgb(38, 50, 68)");
    await expect(helpIcon).toHaveCSS("stroke", "rgb(227, 235, 255)");
    await name.click();
    await page.getByRole("menuitem", { name: "Language", exact: true }).hover();
    await expect(page.getByRole("menuitemradio", { name: "English", exact: true })).toBeChecked();
    await page.getByRole("menuitemradio", { name: "中文", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await name.press("Enter");
    await page.getByRole("menuitem", { name: "语言", exact: true }).press("ArrowRight");
    await expect(page.getByRole("menuitemradio", { name: "中文", exact: true })).toBeChecked();
    await page.getByRole("menuitemradio", { name: "English", exact: true }).press("Enter");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await help.click();
    const drawer = page.getByRole("dialog");
    await expect(
        drawer.frameLocator("iframe").getByRole("heading", { name: "Choose the display time zone" }),
    ).toBeVisible();
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(help).toBeFocused();
    await page.getByRole("button", { name: "Toggle sidebar" }).click();
    await help.click();
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(help).toBeFocused();
    // Focus restoration must leave the avatar above Help available to a pointer.
    await expect(page.getByRole("tooltip", { name: "Help" })).toBeVisible();
    await name.click();
    await zones.hover();
    await search.fill("unused-place");
    await expect(empty).toHaveCSS("color", "rgb(152, 162, 179)");
});

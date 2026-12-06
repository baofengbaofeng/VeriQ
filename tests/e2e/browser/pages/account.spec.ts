/**
 * Verify session display and single-session revocation through real account routes without connecting a
 * development account. Synthetic network boundaries control the timing of confirmation, old sessions, and
 * refresh failures.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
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
            return route.fulfill({ json: { code: "OK", data: {} } });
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
            "/api/v1/auth/session": { user, csrfToken: "synthetic" },
            "/api/v1/account": user,
            "/api/v1/account/sessions": {
                items: matches,
                page: 1,
                size: 25,
                total: matches.length,
                totalPages: matches.length ? 1 : 0,
            },
        };
        return route.fulfill({ json: { code: "OK", data: data[pathname] ?? empty } });
    });
    await acknowledgeBrowserAudit(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/account");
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
    await expect(legacyRow.getByRole("cell", { name: "—", exact: true })).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);

    const search = page.getByRole("searchbox", { name: "Search sessions", exact: true });
    await search.fill("Linux");
    await expect(table.getByRole("row")).toHaveCount(2);
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    const download = await downloading;
    try {
        const csv = await readFile(await download.path(), "utf8");
        expect(csv).toContain('"Other session","Firefox 137.0.2 / Linux"');
        expect(csv.includes(other.id) || csv.includes("Revoke session") || csv.includes("Chrome")).toBe(false);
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
        await expect(page.getByRole("dialog", { name: "Operation in progress", exact: true })).toBeVisible();
        await expect.poll(() => revoked).toEqual([other.id, other.id]);
    } finally {
        releaseRevocation();
    }
    await acknowledgeOperation(page, "Session revoked");
    await expect(otherRow).toHaveCount(0);
    await expect(search).toHaveValue("Linux");
    await expect(page.getByText("Sessions could not be loaded.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Retry sessions", exact: true }).click();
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

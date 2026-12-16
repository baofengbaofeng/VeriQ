import { consoleFixture, pageData } from "../support/mock-console";
import { expect, test } from "@playwright/test";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";

test("system administrators reach the real audit listing and apply server search", async ({ page }) => {
    await installed(page);
    await editorScope(page, `system-audit-${crypto.randomUUID()}`, null);
    await page.goto("/admin/audit");
    await expect(page.getByRole("table", { name: "Operation audit" })).toBeVisible();
    const search = page.locator('input[type="search"]').first();
    const loaded = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/v1/admin/audit" && url.searchParams.get("q") === "missing-system-event";
    });
    await search.fill("missing-system-event");
    const filtered = await loaded;
    expect(filtered.ok(), await filtered.text()).toBe(true);
    expect((await filtered.json()).total).toBe(0);
    const chart = page.getByRole("region", { name: "Audit activity", exact: true });
    const lastDay = chart.getByRole("button", { name: "24 hours", exact: true });
    const period = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/v1/admin/audit" && url.searchParams.get("period") === "24H";
    });
    await lastDay.click();
    const response = await period;
    expect(response.ok(), await response.text()).toBe(true);
    const params = new URL(response.url()).searchParams;
    expect(params.get("size")).toBe("10");
    expect(params.get("page")).toBe("1");
    expect(params.get("q")).toBe("missing-system-event");
    expect(Date.parse(params.get("toAt") ?? "") - Date.parse(params.get("fromAt") ?? "")).toBe(86_400_000);
    expect((await response.json()).trend.unit).toBe("hour");
    await expect(lastDay).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Filter audit records" });
    await expect(dialog.getByRole("button", { name: "Clear dates", exact: true })).toBeVisible();
    await expect(dialog.locator(".vq-audit-date-control [data-placeholder]")).toHaveCount(0);
});

test("audit period replaces the visible rows and clearing dates restores all while the dialog is open", async ({
    page,
}) => {
    await consoleFixture(page);
    const now = Date.now();
    const records = [40, 5, 0].map((days) => ({
        id: crypto.randomUUID(),
        action: days === 40 ? "workspace.create" : days === 5 ? "future.operation" : "invitation.issue",
        source: "domain",
        outcome: "success",
        targetId: null,
        workspaceId: null,
        actorId: null,
        createdAt: new Date(now - days * 86_400_000 - 60_000).toISOString(),
    }));
    await page.route("**/api/v1/admin/audit?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        const start = Date.parse(params.get("fromAt") ?? "") || 0;
        const end = Date.parse(params.get("toAt") ?? "") || Infinity;
        const items = records.filter((row) => Date.parse(row.createdAt) >= start && Date.parse(row.createdAt) < end);
        const points = items.map((row) => ({ at: row.createdAt, count: 1 }));
        return route.fulfill({ json: { ...pageData(items), daily: [], trend: { unit: "day", points } } });
    });
    await page.goto("/admin/audit");
    const chart = page.getByRole("region", { name: "Audit activity" });
    const table = page.getByRole("table", { name: "Operation audit" });
    await expect(table.getByRole("row")).toHaveCount(4);
    await expect(table).toContainText("Other operation");
    await expect(table).not.toContainText("future.operation");
    await expect(chart.getByRole("heading")).toHaveCount(0);
    await expect(chart.getByText("Matching records: 3")).toBeVisible();
    await chart.getByRole("button", { name: "7 days" }).click();
    await expect(table.getByRole("row")).toHaveCount(3);
    await expect(table).not.toContainText("Create workspace");
    await chart.getByRole("button", { name: "24 hours" }).click();
    await expect(table.getByRole("row")).toHaveCount(2);
    await expect(table).toContainText("Invite member");
    await expect(chart.locator(".recharts-dot").first()).toBeVisible();
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Clear dates" }).click();
    await expect(chart.getByRole("button", { name: "All", exact: true, includeHidden: true })).toHaveAttribute(
        "aria-pressed",
        "true",
    );
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(table.getByRole("row")).toHaveCount(4);
    await expect(table).toContainText("Create workspace");
});

import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";
import { expect, test, type Page } from "@playwright/test";
import { consoleFixture, workspace } from "../support/mock-console";

const dashboard = `/quality/dashboard?workspaceId=${workspace.id}`;
const endpoint = `/api/v1/workspaces/${workspace.id}/quality/dashboard`;
const asOf = "2026-06-30T12:30:00Z";

async function dashboardFixture(
    page: Page,
    {
        language = "en",
        allowView = true,
        empty = false,
    }: { language?: string; allowView?: boolean; empty?: boolean } = {},
) {
    await consoleFixture(page, language, "VIEWER");
    await page.route(`**/api/v1/workspaces/${workspace.id}`, (route) =>
        route.fulfill({ json: { data: { ...workspace, role: "VIEWER", permissions: allowView ? ["view"] : [] } } }),
    );
    const periods: string[] = [];
    await page.route(`**${endpoint}?*`, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const range = params.get("days") ?? "";
        periods.push(range);
        const days = Number(range);
        const total = empty ? 0 : days - 2;
        const trend = Array.from({ length: days }, (_, offset) => {
            const day = new Date(Date.UTC(2026, 5, 30 - days + 1 + offset)).toISOString().slice(0, 10);
            const runs = offset === days - 1 ? total : 0;
            return { day, runs, passed: runs, failed: 0, unstable: 0 };
        });
        return route.fulfill({
            json: {
                data: {
                    days,
                    startDay: trend[0]?.day,
                    asOf,
                    runs: { total, finished: total, passed: total, failed: 0, unstable: 0 },
                    manual: { total: empty ? 0 : 8, passed: empty ? 0 : 4, failed: 0, blocked: 0 },
                    defects: { total: empty ? 0 : 3, open: empty ? 0 : 3, inProgress: 0, readyForRetest: 0, closed: 0 },
                    requirements: { total: empty ? 0 : 6, linked: empty ? 0 : 2 },
                    trend,
                },
            },
        });
    });
    return periods;
}

test("quality dashboard queries each period and links to authorized evidence pages", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const periods = await dashboardFixture(page);
    await page.goto(dashboard);
    await expect(page.getByRole("heading", { name: "Quality dashboard" })).toBeVisible();
    const period = page.getByRole("combobox", { name: "Reporting period" });
    await expect(period).toContainText("Last 30 days");
    const automated = page.getByRole("region", { name: "Automated runs" });
    await expect(automated.getByText("28", { exact: true }).first()).toBeVisible();
    await period.click();
    await page.getByRole("option", { name: "Last 7 days" }).click();
    await expect(automated.getByText("5", { exact: true }).first()).toBeVisible();
    await period.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("option", { name: "Last 90 days" }).click();
    await expect(automated.getByText("88", { exact: true }).first()).toBeVisible();
    expect([...new Set(periods)]).toEqual(["30", "7", "90"]);
    await expect(page.locator('time[datetime="2026-04-02"]')).toBeVisible();
    await expect(page.locator(`time[datetime="${asOf}"]`)).toBeVisible();
    await expect(page.getByRole("link", { name: "Manual tests", exact: true }).last()).toHaveAttribute(
        "href",
        `/quality/manual-tests?workspaceId=${workspace.id}`,
    );
    await expect(page.getByRole("link", { name: "Test defects", exact: true }).last()).toHaveAttribute(
        "href",
        `/quality/test-defects?workspaceId=${workspace.id}`,
    );
    await expect(page.getByRole("link", { name: "Requirement documents", exact: true }).last()).toHaveAttribute(
        "href",
        `/resources/requirements?workspaceId=${workspace.id}`,
    );
    const trend = page.getByRole("region", { name: "Automated run trend (UTC)" });
    const chart = trend.getByRole("application");
    await expect(chart).toBeVisible();
    await chart.press("ArrowRight");
    await expect(trend.getByText(/^2026-04-0[23] UTC$/)).toBeVisible();
    await trend.getByRole("link", { name: "View reports" }).click();
    await expect(page).toHaveURL(`/reports?workspaceId=${workspace.id}`);
    await expect(page.getByRole("heading", { name: "Reports" })).toBeVisible();
});

test("Chinese dashboard shows zero counts at the supported minimum width", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await dashboardFixture(page, { language: "zh", empty: true });
    await page.goto(dashboard);
    await expect(page.getByRole("heading", { name: "质量看板" })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "统计周期" })).toContainText("最近 30 天");
    await expect(
        page.getByRole("region", { name: "自动化运行" }).getByText("0", { exact: true }).first(),
    ).toBeVisible();
    const trend = page.getByRole("region", { name: "自动化运行趋势 (UTC)" });
    await expect(trend.getByText("所选周期内没有在线自动化运行。")).toBeVisible();
    await expect(trend.getByRole("link", { name: "查看报告" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
});

test("dashboard does not read summary without current workspace VIEW permission", async ({ page }) => {
    const periods = await dashboardFixture(page, { language: "zh", allowView: false });
    await page.goto(dashboard);
    await expect(page.getByRole("alert")).toHaveText("无法查看此工作区的质量看板。");
    await expect(page.getByRole("combobox", { name: "统计周期" })).toHaveCount(0);
    expect(periods).toEqual([]);
});

test("quality dashboard reads authorized aggregates from a new workspace", async ({ page }) => {
    await installed(page);
    const { workspaceId } = await editorScope(page, `quality-${crypto.randomUUID()}`, null);
    const summary = page.waitForResponse(
        (response) => new URL(response.url()).pathname === `/api/v1/workspaces/${workspaceId}/quality/dashboard`,
    );
    await page.goto(`/quality/dashboard?workspaceId=${workspaceId}`);
    const response = await summary;
    expect(response.ok(), await response.text()).toBe(true);
    await expect(page.getByText("No online automated runs in this period.")).toBeVisible();
});

import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";
import { expect, test, type Page } from "../../support/interactive-test";
import { consoleFixture, membership, workspace } from "../support/mock-console";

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
        route.fulfill({ json: { ...membership(workspace), role: "VIEWER", permissions: allowView ? ["view"] : [] } }),
    );
    const periods: string[] = [];
    await page.route(`**${endpoint}?*`, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const range = params.get("period") ?? "";
        periods.push(range);
        const periodsByDay: Record<string, number> = { ALL: 14, "12M": 12, "30D": 30, "7D": 7, "24H": 24 };
        const days = periodsByDay[range] ?? 0;
        const total = empty ? 0 : days - 2;
        const trend = Array.from({ length: days }, (_, offset) => {
            const day = new Date(Date.UTC(2026, 5, 30 - days + 1 + offset)).toISOString().slice(0, 10);
            const runs = offset === days - 1 ? total : 0;
            return { day, at: day + "T00:00:00Z", runs, passed: runs, failed: 0, unstable: 0 };
        });
        return route.fulfill({
            json: {
                days: 30,
                period: range,
                startAt: range === "ALL" ? undefined : trend[0]?.at,
                startDay: trend[0]?.day,
                asOf,
                runs: { total, finished: total, passed: total, failed: 0, unstable: 0 },
                manual: { total: empty ? 0 : 8, passed: empty ? 0 : 4, failed: 0, blocked: 0 },
                defects: { total: empty ? 0 : 3, open: empty ? 0 : 3, inProgress: 0, readyForRetest: 0, closed: 0 },
                requirements: { total: empty ? 0 : 6, linked: empty ? 0 : 2 },
                periodTrend: trend,
            },
        });
    });
    return periods;
}

test("quality dashboard queries each period and links to authorized evidence pages", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const periods = await dashboardFixture(page);
    await page.goto(dashboard);
    await expect(page.getByRole("heading", { name: "Quality dashboard", exact: true })).toHaveCount(0);
    const period = page.getByRole("group", { name: "Reporting period" });
    await expect(period.getByRole("button", { name: "30 days" })).toHaveAttribute("aria-pressed", "true");
    const automated = page.getByRole("region", { name: "Automated runs" });
    await expect(automated.getByText("28", { exact: true }).first()).toBeVisible();
    const cards = page.locator(".vq-quality-dashboard-card");
    await expect(cards).toHaveCount(4);
    const boxes = await cards.evaluateAll((items) =>
        items.map((card) => {
            const box = card.getBoundingClientRect();
            const pie = card.querySelector(".vq-quality-pie");
            const metrics = card.querySelector("dl");
            if (!pie || !metrics) throw new Error("Missing quality pie or its category counts");
            return {
                x: box.x,
                y: box.y,
                sideBySide: pie.getBoundingClientRect().right <= metrics.getBoundingClientRect().left,
                fill: getComputedStyle(pie).backgroundImage,
            };
        }),
    );
    expect(boxes[0].x).toBe(boxes[2].x);
    expect(boxes[0].y).toBe(boxes[1].y);
    expect(boxes[2].y).toBeGreaterThan(boxes[0].y);
    expect(boxes[2].y).toBe(boxes[3].y);
    expect(boxes.every(({ sideBySide, fill }) => sideBySide && fill.startsWith("conic-gradient("))).toBe(true);
    const manual = page.getByRole("region", { name: "Manual tests", exact: true });
    await expect(manual.getByText("50%", { exact: true })).toHaveCount(2);
    const options = [
        ["7 days", "5"],
        ["12 months", "10"],
        ["All", "12"],
        ["24 hours", "22"],
    ] as const;
    for (const [label, total] of options) {
        const button = period.getByRole("button", { name: label, exact: true });
        await button.press("Enter");
        await expect(button).toHaveAttribute("aria-pressed", "true");
        await expect(automated.getByText(total, { exact: true }).first()).toBeVisible();
    }
    expect([...new Set(periods)]).toEqual(["30D", "7D", "12M", "ALL", "24H"]);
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
    const trend = page.getByRole("region", { name: "Automated run trend" });
    const chart = trend.getByRole("application");
    await expect(chart).toBeVisible();
    await expect(trend.getByRole("heading")).toHaveCount(0);
    await expect(trend.locator(".recharts-area-curve").first()).toHaveCSS("stroke-width", "1.5px");
    await chart.press("ArrowRight");
    await expect(trend.locator(".recharts-tooltip-wrapper")).toBeVisible();
    await trend.getByRole("link", { name: "View reports" }).click();
    await expect(page).toHaveURL(`/reports?workspaceId=${workspace.id}`);
    await expect(page.getByRole("table", { name: "Run history" })).toBeVisible();
});

test("dashboard retry keeps keyboard focus on the selected period", async ({ page }) => {
    await dashboardFixture(page);
    await page.goto(dashboard);
    await expect(page.getByRole("region", { name: "Automated runs" })).toBeVisible();
    await page.route(
        `**${endpoint}?*`,
        (route) => route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Try again" } }),
        { times: 1 },
    );
    const period = page.getByRole("button", { name: "7 days" });
    await period.click();
    await page.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(page.getByRole("region", { name: "Automated runs" })).toBeVisible();
    await expect(period).toBeFocused();
});

test("Chinese dashboard shows zero counts at the supported minimum width", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await dashboardFixture(page, { language: "zh", empty: true });
    await page.goto(dashboard);
    await expect(page.getByRole("heading", { name: "质量看板", exact: true })).toHaveCount(0);
    await expect(page.getByRole("group", { name: "统计周期" }).getByRole("button", { name: "30 天" })).toHaveAttribute(
        "aria-pressed",
        "true",
    );
    await expect(
        page.getByRole("region", { name: "自动化运行" }).getByText("0", { exact: true }).first(),
    ).toBeVisible();
    const trend = page.getByRole("region", { name: "自动化运行趋势" });
    await expect(trend.getByRole("status")).toHaveText("所选周期内没有在线自动化运行");
    await expect(page.locator(".vq-quality-pie")).toHaveCount(4);
    await expect(page.locator(".vq-quality-pie").first()).toHaveCSS("background-image", "none");
    await expect(trend.getByRole("link", { name: "查看报告" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
});

for (const theme of ["light", "dark"]) {
    test(`the chart shows a spinner before the empty message in ${theme} theme`, async ({ page }) => {
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        await dashboardFixture(page, { language: "zh", empty: true });
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        await page.route(`**${endpoint}?*`, async (route) => {
            if (new URL(route.request().url()).searchParams.get("period") === "7D") await gate;
            await route.fallback();
        });
        await page.goto(dashboard);
        const chart = page.getByRole("region", { name: "自动化运行趋势" });
        const loading = chart.getByRole("status", { name: "正在加载图表" });
        const status = chart.getByRole("status").filter({ hasText: "所选周期内没有在线自动化运行" });
        await expect(status).toBeVisible();
        const color = await chart.evaluate((element) => getComputedStyle(element).color);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await chart.getByRole("button", { name: "7 天", exact: true }).click();
        try {
            await expect(loading.locator("svg")).toBeVisible();
            await expect(loading).toHaveText("");
        } finally {
            release();
        }
        await expect(loading).toHaveCount(0);
        await expect(status).toHaveText("所选周期内没有在线自动化运行");
        await expect(status).toHaveCSS("color", color);
    });
}

test("dashboard does not read summary without current workspace VIEW permission", async ({ page }) => {
    const periods = await dashboardFixture(page, { language: "zh", allowView: false });
    await page.goto(dashboard);
    await expect(page.getByRole("alert")).toHaveText("无法查看此工作区的质量看板。");
    await expect(page.getByRole("group", { name: "统计周期" })).toHaveCount(0);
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
    await expect(page.getByText("No online automated runs in this period", { exact: true })).toBeVisible();
});

test("empty and single-point dashboard responses keep the plot height across period changes", async ({ page }) => {
    await dashboardFixture(page);
    await page.route(`**${endpoint}?*`, async (route) => {
        const empty = new URL(route.request().url()).searchParams.get("period") === "ALL";
        const total = empty ? 0 : 1;
        await route.fulfill({
            json: {
                asOf,
                startDay: "2026-06-30",
                days: 30,
                runs: { total, finished: total, passed: total, failed: 0, unstable: 0 },
                manual: { total: 0, passed: 0, failed: 0, blocked: 0 },
                defects: { total: 0, open: 0, inProgress: 0, readyForRetest: 0, closed: 0 },
                requirements: { total: 0, linked: 0 },
                trend: empty ? [] : [{ day: "2026-06-30", runs: 1, passed: 1, failed: 0, unstable: 0 }],
            },
        });
    });
    await page.goto(dashboard);
    const chart = page.getByRole("region", { name: "Automated run trend" });
    await expect(chart.locator(".recharts-dot").first()).toBeVisible();
    const plot = chart.locator(".vq-analytics-plot");
    await expect(plot).toHaveCSS("height", "250px");
    await chart.getByRole("button", { name: "All", exact: true }).click();
    await expect(chart.getByText("No online automated runs in this period", { exact: true })).toBeVisible();
    await expect(plot).toHaveCSS("height", "250px");
    await expect(chart.getByRole("group")).toHaveCSS("background-color", "rgb(242, 244, 247)");
    await expect(chart.getByRole("button", { name: "All", exact: true })).toHaveCSS(
        "background-color",
        "rgb(255, 255, 255)",
    );
});

import { expect, test, type Route } from "../../support/interactive-test";
import { chooseWorkspace } from "../support/console-controls";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";
import { consoleFixture, pageData } from "../support/mock-console";

test("history and usage retry independently with the applied cost range and keyboard caller hints", async ({
    page,
}) => {
    await consoleFixture(page);
    await page.setViewportSize({ width: 1920, height: 1080 });
    const call = {
        id: crypto.randomUUID(),
        actorId: crypto.randomUUID(),
        actorName: "Synthetic caller",
        purpose: "CASE_DRAFT",
        status: "SUCCEEDED",
        createdAt: "2026-01-01T00:00:00Z",
        costState: "ESTIMATED",
        costUsd: 0.2,
    };
    const reads: string[] = [];
    const unavailable = new Set(["usage", "generations"]);
    await page.route(/\/ai\/generations(?:\/usage)?\?/, (route) => {
        const url = new URL(route.request().url());
        const name = url.pathname.endsWith("/usage") ? "usage" : "generations";
        const cost = url.searchParams.get("costMin");
        const limit = url.searchParams.get("costMax");
        if (cost || limit) {
            reads.push([name, cost, limit].join(" "));
            if (unavailable.has(name))
                return route.fulfill({
                    status: 503,
                    json: { code: "UNAVAILABLE", message: `${name} failed`, requestId: "synthetic" },
                });
        }
        return route.fulfill({ json: name === "usage" ? { period: "ALL", points: [] } : pageData([call]) });
    });
    await page.goto("/ai/history");
    const table = page.getByRole("table", { name: "Call history" });
    const chart = page.getByRole("region", { name: "AI usage" });
    const filter = page.getByRole("button", { name: "Filter", exact: true });
    await expect(table).toBeVisible();
    await filter.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Filter model calls" });
    const min = dialog.getByLabel("Minimum cost");
    const max = dialog.getByLabel("Maximum cost");
    const apply = dialog.getByRole("button", { name: "Apply filters" });
    await min.fill("0.25");
    await max.fill("0.1");
    await apply.click();
    await expect(max).toHaveAttribute("aria-invalid", "true");
    await expect(max).toHaveAccessibleDescription(/at least the minimum cost/);
    await expect(max).toBeFocused();
    await expect(min).toHaveValue("0.25");
    await min.fill("9223372036854.775808");
    await apply.click();
    await expect(min).toBeFocused();
    await expect(min).toHaveAccessibleDescription(/9223372036854\.775807/);
    await min.fill("0.1");
    await max.fill("9223372036854.775808");
    await apply.click();
    await expect(max).toHaveAccessibleDescription(/9223372036854\.775807/);
    expect(reads).toHaveLength(0);
    await max.fill("0.25");
    await apply.click();
    await expect(filter).toBeFocused();
    await expect(chart.getByRole("alert")).toContainText("usage failed");
    const retryUsage = chart.getByRole("button", { name: "Retry", exact: true });
    unavailable.delete("usage");
    await retryUsage.press("Enter");
    await expect(chart.getByRole("alert")).toHaveCount(0);
    await expect(chart.getByRole("status")).toHaveText("No matching calls");
    await expect(chart.getByRole("button", { pressed: true })).toBeFocused();
    await expect(table.getByRole("columnheader", { name: "Caller" })).toBeVisible();
    unavailable.delete("generations");
    await table.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    const search = page.getByRole("searchbox", { name: "Search calls", exact: true });
    await expect(search).toBeFocused();
    const caller = table.getByText(call.actorName, { exact: true });
    await expect(caller).toBeVisible();
    await expect(search).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(filter).toBeFocused();
    await caller.focus();
    await expect(page.getByRole("tooltip")).toHaveText(call.actorId);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    expect(reads.sort()).toEqual(["generations", "generations", "usage", "usage"].map((name) => `${name} 0.1 0.25`));
    await filter.click();
    await expect(min).toHaveValue("0.1");
    await expect(max).toHaveValue("0.25");
    await page.keyboard.press("Escape");
    await expect(filter).toBeFocused();
});

test("a pending history detail can be closed and a different call retried in the same drawer", async ({ page }) => {
    await consoleFixture(page);
    const first = {
        id: crypto.randomUUID(),
        purpose: "CASE_DRAFT",
        status: "RUNNING",
        createdAt: "2026-01-01T00:00:00Z",
        costState: "ESTIMATED",
    };
    const second = {
        ...first,
        id: crypto.randomUUID(),
        status: "SUCCEEDED",
        errorCode: "DEMO_SEARCH_CASE_REVIEW",
    };
    await page.route("**/ai/generations?*", (route) => route.fulfill({ json: pageData([first, second]) }));
    await page.route("**/ai/generations/usage?*", (route) => route.fulfill({ json: { period: "ALL", points: [] } }));
    let hold!: (route: Route) => void;
    const delayed = new Promise<Route>((resolve) => {
        hold = resolve;
    });
    await page.route(`**/ai/generations/${first.id}`, hold);
    const retryRead = Promise.withResolvers<void>();
    let reads = 0;
    await page.route(`**/ai/generations/${second.id}`, (route) => {
        reads++;
        return reads === 1
            ? route.fulfill({
                  status: 503,
                  json: { code: "UNAVAILABLE", message: "Detail unavailable", requestId: "synthetic" },
              })
            : retryRead.promise.then(() => route.fulfill({ json: second }));
    });
    await page.goto("/ai/history");
    const views = page.getByRole("table", { name: "Call history" }).getByRole("button", { name: "View" });
    const drawer = page.getByRole("dialog");
    await expect(views.first()).toBeVisible();
    await expect(page.getByRole("table", { name: "Call history" })).not.toContainText("USD undefined");
    await views.first().press("Enter");
    const firstRead = await delayed;
    await expect(drawer.getByRole("status", { name: /Loading/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(views.first()).toBeFocused();
    await views.last().press("Enter");
    await expect(drawer.getByRole("alert")).toContainText("Detail unavailable");
    await firstRead.fulfill({ json: first });
    await drawer.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    const message = drawer.getByText("Local demo for previewing search case review");
    try {
        await expect(drawer.getByRole("status", { name: /Loading/ })).toBeVisible();
        await expect(drawer).toBeFocused();
    } finally {
        retryRead.resolve();
    }
    await expect(message).toBeVisible();
    await expect(drawer).toBeFocused();
    for (let step = 0; step < 5 && !(await message.evaluate((node) => node === document.activeElement)); step++)
        await page.keyboard.press("Tab");
    await expect(message).toBeFocused();
    const diagnostic = page.getByRole("tooltip");
    await expect(diagnostic).toHaveText(second.errorCode);
    // The portal can contain the text before it is positioned on screen.
    await expect(diagnostic).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(diagnostic).toHaveCount(0);
    await expect(drawer).toBeVisible();
    await expect(message).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(views.last()).toBeFocused();
    expect(reads).toBe(2);
});

test("a newly created workspace exposes an empty persisted AI history", async ({ page }) => {
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `ai-history-${crypto.randomUUID()}`, null);
    const callerName = "Former QA caller";
    const email = `former-qa-${crypto.randomUUID()}@example.com`;
    const invitation = await page.request.post(`/api/v1/workspaces/${workspaceId}/invitations`, {
        headers,
        data: { email, role: "VIEWER" },
    });
    expect(invitation.status(), await invitation.text()).toBe(201);
    const link = new URL((await invitation.json()).invitationUrl);
    const token = new URLSearchParams(link.hash.slice(1)).get("token");
    const accepted = await page.request.post("/api/v1/auth/invitations/accept", {
        headers,
        data: { token, displayName: callerName, password: "Former QA password 123!" },
    });
    expect(accepted.ok(), await accepted.text()).toBe(true);
    const callerId = (await accepted.json()).id;
    const disabled = await page.request.patch(`/api/v1/admin/users/${callerId}`, {
        headers,
        data: { disabled: true },
    });
    expect(disabled.ok(), await disabled.text()).toBe(true);
    await page.goto(`/ai/history?workspaceId=${workspaceId}`);
    await chooseWorkspace(page, workspaceId);
    const history = page.getByRole("table", { name: "Call history" });
    await expect(history).toBeVisible();
    await expect(history.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const filter = page.getByRole("dialog", { name: "Filter model calls" });
    await filter.getByRole("combobox", { name: "Purpose", exact: true }).click();
    await filter.getByRole("option", { name: "Case draft", exact: true }).click();
    await filter.getByRole("option", { name: "Failure analysis", exact: true }).click();
    await filter.getByRole("combobox", { name: "Status", exact: true }).click();
    await filter.getByRole("option", { name: "Failed", exact: true }).click();
    await filter.getByRole("option", { name: "Cancelled", exact: true }).click();
    const caller = filter.getByRole("combobox", { name: "Caller", exact: true });
    const members = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === `/api/v1/workspaces/${workspaceId}/members` && url.searchParams.get("q") === callerName;
    });
    await caller.fill(callerName);
    const directory = (await (await members).json()).items;
    expect(directory).toEqual([expect.objectContaining({ userId: callerId, userDisabled: true })]);
    await page.getByRole("option", { name: new RegExp(`${callerName}.*Disabled`) }).click();
    await filter.getByRole("button", { name: /^Select start date/u }).click();
    await filter.locator(".vq-audit-calendar [data-today]").click();
    await filter.getByLabel("Minimum cost", { exact: true }).fill("0");
    await filter.getByLabel("Maximum cost", { exact: true }).fill("0.25");
    const filtered = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname.endsWith("/ai/generations") && url.searchParams.get("actorId") === callerId;
    });
    const usage = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname.endsWith("/ai/generations/usage") && url.searchParams.get("actorId") === callerId;
    });
    await filter.getByRole("button", { name: "Apply filters" }).click();
    const response = await filtered;
    expect(response.ok(), await response.text()).toBe(true);
    const params = new URL(response.url()).searchParams;
    expect(params.get("purpose")).toBe("CASE_DRAFT,FAILURE_ANALYSIS");
    expect(params.get("statuses")).toBe("FAILED,CANCELLED");
    expect(params.get("fromAt")).toMatch(/T.*Z$/);
    expect(params.get("costMin")).toBe("0");
    expect(params.get("costMax")).toBe("0.25");
    const chart = await usage;
    expect(chart.ok(), await chart.text()).toBe(true);
    expect(new URL(chart.url()).searchParams.get("statuses")).toBe("FAILED,CANCELLED");
    await expect(history.getByRole("cell", { name: "No data" })).toBeVisible();
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await expect(filter.getByRole("combobox", { name: "Caller", exact: true })).toHaveValue(new RegExp(callerName));
});

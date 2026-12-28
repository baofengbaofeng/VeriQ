/**
 * Use cross-space records of the personal inbox to verify native host invocation, receipt ownership, current
 * session revocation, and the exact target of same-workspace reports.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "../../support/interactive-test";

test("desktop inbox scopes writes, reports and polling to the current form", async ({ page }) => {
    const workspace = randomUUID();
    const turn = randomUUID();
    const run = randomUUID();
    const stamp = "2026-01-01T12:00:00Z";
    const common = { workspaceId: workspace, workspaceName: "Selected", readAt: null, occurredAt: stamp };
    const local = {
        ...common,
        id: randomUUID(),
        runId: run,
        planName: "Local plan",
        kind: "RUN_FINISHED",
        outcome: "PASSED",
    };
    const foreign = {
        ...local,
        id: randomUUID(),
        workspaceId: randomUUID(),
        planName: "Foreign plan",
        runId: randomUUID(),
    };
    const invite = {
        ...common,
        id: randomUUID(),
        workspaceId: randomUUID(),
        kind: "WORKSPACE_INVITED",
        invitationId: randomUUID(),
        invitationStatus: "PENDING",
        invitationRole: "VIEWER",
        actorName: "Staff",
    };
    const notices = [local, foreign, invite];
    let deny = false;
    let allRead = false;
    const calls: { method: string; path: string; body: unknown; origin?: string }[] = [];
    await page.exposeFunction(
        "inboxTestCall",
        (method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
            calls.push({ method, path, body, origin: headers?.["X-VeriQ-Agent-Form"] });
            if (method === "REPORT") return null;
            if (path === `/workspaces/${workspace}`) return { id: workspace, name: "Selected", role: "VIEWER" };
            if (path.startsWith("/notifications?")) {
                if (deny) return "DENIED";
                const query = new URLSearchParams(path.split("?")[1]);
                const page = Number(query.get("page"));
                const items = page > 1 ? [{ ...local, planName: page === 2 ? "older" : "oldest" }] : notices;
                const visible = allRead ? items.map((row) => ({ ...row, readAt: stamp })) : items;
                return {
                    items: allRead && query.has("unread") ? [] : visible,
                    unreadCount: allRead ? 0 : 3,
                    readThrough: "known-watermark",
                    page,
                    size: Number(query.get("size")),
                    total: 51,
                    totalPages: 3,
                };
            }
            if (path === "/notifications/read-all") {
                allRead = true;
                return { updated: 3 };
            }
            for (const notice of notices) {
                const item = `/notifications/${notice.id}`;
                if (path === item || path === `${item}/read`) return { ...notice, readAt: stamp };
                if (path === `${item}/accept`) return { workspaceId: notice.workspaceId };
            }
            throw new Error(`Unexpected host call ${method} ${path}`);
        },
    );
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    await page.clock.install();
    await page.goto(`/tests/desktop-notifications-fixture.html?${new URLSearchParams({ workspace, turn, run })}`);
    const table = page.getByRole("table", { name: "Notifications", exact: true });
    await table
        .getByRole("row")
        .filter({ hasText: "Foreign plan" })
        .getByRole("button", { name: "Go to", exact: true })
        .click();
    const detail = page.getByRole("region", { name: "Notification details" });
    await expect(detail.getByText("Foreign plan")).toBeVisible();
    await detail.getByRole("link", { name: "Back to notifications" }).click();
    await table
        .getByRole("row")
        .filter({ hasText: "Local plan" })
        .getByRole("button", { name: "Go to", exact: true })
        .click();
    await expect.poll(() => calls.filter((call) => call.method === "REPORT").map((call) => call.path)).toContain(run);
    await page.getByRole("link", { name: "Back to notifications" }).click();
    await table.getByRole("button", { name: "Accept invitation", exact: true }).click();
    await page.getByRole("dialog").getByRole("button").last().click();
    const markAll = page.getByRole("button", { name: "Mark all as read" });
    await markAll.click();
    await expect(page.locator(".vq-operation-result")).toHaveAttribute("data-result", "success");
    await page.getByRole("dialog").getByRole("button").last().click();
    await expect(markAll).toBeDisabled();
    await expect(table.getByRole("cell", { name: "Read", exact: true })).toHaveCount(3);
    const writes = calls.filter((call) => call.method === "POST");
    expect(writes.map((call) => [call.path, call.origin, call.body])).toEqual([
        [`/notifications/${foreign.id}/read`, undefined, {}],
        [`/notifications/${local.id}/read`, turn, {}],
        [`/notifications/${invite.id}/accept`, undefined, {}],
        ["/notifications/read-all", undefined, { through: "known-watermark" }],
    ]);
    expect(calls.some((call) => call.method === "GET" && call.path === `/notifications/${foreign.id}`)).toBe(true);
    const next = page.getByRole("button", { name: "Next", exact: true });
    await next.click();
    await expect(table.getByRole("row", { name: /\bolder\b/ })).toBeVisible();
    await next.click();
    await expect(table.getByRole("row", { name: /\boldest\b/ })).toBeVisible();
    const beforeRefresh = calls.length;
    await page.clock.fastForward(30_001);
    await expect
        .poll(() =>
            calls.slice(beforeRefresh).some((call) => new URLSearchParams(call.path.split("?")[1]).get("page") === "3"),
        )
        .toBe(true);
    expect(
        calls.slice(beforeRefresh).some((call) => new URLSearchParams(call.path.split("?")[1]).get("page") === "2"),
    ).toBe(false);
    deny = true;
    await page.clock.fastForward(30_001);
    await expect(table.getByRole("row", { name: /\boldest\b/ })).toBeHidden();
    await expect(page.getByText("Unable to load notifications.")).toBeVisible();
    const afterDenial = calls.length;
    await page.clock.fastForward(90_000);
    expect(calls).toHaveLength(afterDenial);
    deny = false;
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(table.getByRole("row", { name: /\boldest\b/ })).toBeVisible();
    const afterRecovery = calls.length;
    await page.getByRole("button", { name: "Close fixture form" }).click();
    await expect(table).toBeHidden();
    await page.clock.fastForward(90_000);
    expect(calls).toHaveLength(afterRecovery);
    expect(calls.some((call) => ["STREAM", "BINARY"].includes(call.method))).toBe(false);
});

test("desktop notification rows stay aligned in the side panel and fit the full page", async ({ page }) => {
    const workspace = randomUUID();
    const turn = randomUUID();
    const run = randomUUID();
    const stamp = "2026-01-01T12:00:00Z";
    const invitation = {
        id: randomUUID(),
        workspaceId: randomUUID(),
        workspaceName: "Planning team ".repeat(30),
        readAt: null,
        occurredAt: stamp,
        kind: "WORKSPACE_INVITED",
        invitationId: randomUUID(),
        invitationStatus: "PENDING",
        invitationRole: "VIEWER",
        actorName: "Staff",
    };
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.exposeFunction("inboxTestCall", (method: string, path: string) => {
        if (method === "GET" && path.startsWith("/notifications?"))
            return {
                items: [invitation],
                unreadCount: 1,
                readThrough: stamp,
                page: 1,
                size: Number(new URLSearchParams(path.split("?")[1]).get("size")),
                total: 1,
                totalPages: 1,
            };
        if (path === `/workspaces/${workspace}`) return { id: workspace, name: "Selected", role: "VIEWER" };
        throw new Error(`Unexpected host call ${method} ${path}`);
    });
    await page.goto(`/tests/desktop-notifications-fixture.html?${new URLSearchParams({ workspace, turn, run })}`);
    const viewport = page.locator(".vq-notification-viewport");
    const message = viewport.locator(".vq-message-trigger");
    await expect(message).toContainText("Planning team");
    await expect(message).toHaveCSS("text-overflow", "ellipsis");
    await page.evaluate(() => document.fonts.ready);
    const overflow = () => viewport.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(await overflow()).toBeLessThanOrEqual(1);
    const geometry = () =>
        viewport.evaluate((element) => {
            const view = element.getBoundingClientRect();
            return [...element.querySelectorAll("tr")].map((row) => {
                const [number, kind, , , , actions] = [...row.cells].map((cell) => cell.getBoundingClientRect());
                return {
                    gaps: [number.left - view.left, kind.left - number.right, view.right - actions.right],
                    available: actions.left - kind.right,
                };
            });
        });
    const actions = viewport.locator(".vq-notice-actions");
    for (const width of [510, 450]) {
        await viewport.evaluate((element, size) => (element.style.inlineSize = size + "px"), width);
        expect(await overflow()).toBeGreaterThan(1);
        for (const end of [false, true]) {
            await viewport.evaluate((element, right) => (element.scrollLeft = right ? element.scrollWidth : 0), end);
            expect(await viewport.evaluate((element) => element.scrollLeft > 1)).toBe(end);
            const rows = await geometry();
            expect(rows).toHaveLength(2);
            for (const row of rows) {
                for (const gap of row.gaps) expect(Math.abs(gap)).toBeLessThanOrEqual(1);
                expect(row.available).toBeGreaterThan(0);
            }
        }
        await expect(viewport.locator(".vq-notice-kind")).toHaveCSS("white-space", "nowrap");
        await expect(actions).toHaveCSS("flex-direction", "row");
        await expect(actions.locator("button").last()).toHaveCSS("height", "36px");
        await expect(viewport.locator("tbody tr")).toHaveCSS("height", "48px");
    }
    await viewport.evaluate((element) => element.style.removeProperty("inline-size"));
    expect(await overflow()).toBeLessThanOrEqual(1);
    expect(await message.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
});

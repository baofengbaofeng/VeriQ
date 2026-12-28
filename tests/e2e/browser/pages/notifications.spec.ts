import { createWorkspace, expectFailure, identityFixture } from "../support/control-session";
/**
 * Verify the sidebar notification read and handling flow through real accounts and workspace invitations,
 * isolating browser accounts to observe recipient identity boundaries.
 */
import { tableDownload } from "../support/table-download";
import { randomUUID } from "node:crypto";
import { test } from "../support/editor-fixture";
import { expect, type Page } from "@playwright/test";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";
import { chooseLanguage, profileButton, setConsoleTheme } from "../support/console-controls";

async function openNotifications(page: Page) {
    await profileButton(page).press("Enter");
    await page.getByRole("menuitem", { name: /^(Notifications|消息)$/ }).press("Enter");
    await expect(page).toHaveURL(/\/notifications$/u);
}

// Invitation issuance responses carry short-lived credentials; acceptance observes only notification content
// and membership, recording neither browser traffic nor images that contain credentials.
test.use({ screenshot: "off", trace: "off", video: "off", viewport: { width: 1280, height: 800 } });

/**
 * Isolate session establishment in browser toggle and paging cases, virtualizing only the API while using
 * the actual application shell, avoiding real model configuration or site dependencies.
 */
async function shellFixture(page: Page, workspaces: unknown[], language = "en") {
    const user = { id: randomUUID(), displayName: "Inbox owner", email: "owner@example.test", createdAt: stamp };
    const responses: Record<string, unknown> = {
        "/api/v1/setup": { initialized: true },
        "/api/v1/me": identityFixture(user),
        "/api/v1/workspaces": {
            items: workspaces,
            page: 1,
            size: 25,
            total: workspaces.length,
            totalPages: workspaces.length ? 1 : 0,
        },
    };
    await page.addInitScript((value) => localStorage.setItem("veriq.language", value), language);
    await page.route("**/api/v1/**", (route) => {
        const path = new URL(route.request().url()).pathname;
        return route.fulfill({
            json: responses[path] ?? { items: [], page: 1, size: 25, total: 0, totalPages: 0 },
        });
    });
    await page.route("**/api/v1/notifications/stream", (route) =>
        route.fulfill({ contentType: "text/event-stream", body: 'event: inbox\ndata: {"revision":"1"}\n\n' }),
    );
}

const stamp = "2026-11-24T13:00:00Z";

/**
 * The sidebar opens the localized list, where notification row actions share the same right edge.
 */
test("notification actions appear in Chinese and align to the right", async ({ page }) => {
    await shellFixture(page, []);
    const workspaceId = randomUUID();
    const workspaceName = "Invitation workspace";
    const sessionTitle = "Example Agent conversation";
    const common = { workspaceId, workspaceName, occurredAt: stamp, readAt: null };
    const items = [
        {
            ...common,
            id: randomUUID(),
            kind: "WORKSPACE_INVITED",
            invitationId: randomUUID(),
            invitationRole: "VIEWER",
            invitationStatus: "PENDING",
            actorName: "Inviter",
        },
        {
            ...common,
            id: randomUUID(),
            kind: "AGENT_REPLY",
            sessionId: randomUUID(),
            sessionTitle,
            turnId: randomUUID(),
            preview: "A synthetic reply",
        },
    ];
    const openReply = Promise.withResolvers<void>();
    let reopen = false;
    await page.route("**/api/v1/notifications/" + items[1].id, async (route) => {
        if (reopen) await openReply.promise;
        await route.fulfill({
            json: { ...items[1], preview: "**Formatted**\n\n" + "- More details\n".repeat(50) + "\nLast paragraph" },
        });
    });
    const releaseSearch = Promise.withResolvers<void>();
    await page.route("**/api/v1/notifications?*", async (route) => {
        const searching = new URL(route.request().url()).searchParams.get("q") === "not in inbox";
        if (searching) await releaseSearch.promise;
        const matches = searching ? [] : items;
        return route.fulfill({
            json: {
                items: matches,
                page: 1,
                size: Number(new URL(route.request().url()).searchParams.get("size")),
                total: matches.length,
                totalPages: matches.length ? 1 : 0,
                unreadCount: items.length,
                readThrough: "watermark",
            },
        });
    });
    await page.goto("/account");
    await chooseLanguage(page, "zh");
    await openNotifications(page);
    const table = page.getByRole("table", { name: "消息", exact: true });
    await expect(page.getByRole("heading", { name: "消息", level: 1 })).toHaveCSS("clip", "rect(0px, 0px, 0px, 0px)");
    const toolbar = page.locator(".vq-data-table-toolbar");
    const reset = toolbar.getByRole("button", { name: "查看全部", exact: true });
    const markAll = toolbar.getByRole("button", { name: "全部已读", exact: true });
    await expect(markAll).toBeEnabled();
    const sort = toolbar.getByRole("button", { name: "排序", exact: true });
    await expect(reset.locator("xpath=following-sibling::*[1]")).toHaveText("排序");
    await expect(sort.locator("xpath=following-sibling::*[1]")).toHaveText("下载");
    const download = toolbar.getByRole("button", { name: "下载", exact: true });
    await expect(download.locator("xpath=following-sibling::*[1]")).toHaveText("全部已读");
    const [file] = await Promise.all([page.waitForEvent("download"), download.click()]);
    const sheet = await tableDownload(page, file);
    const cells = sheet.flat().join("\n");
    expect(sheet[0]).toEqual(["通知类型", "消息", "时间", "状态"]);
    expect(cells).toContain("A synthetic reply");
    expect(cells).not.toContain("Last paragraph");
    expect(cells).not.toContain(workspaceId);
    for (const item of items) expect(cells).not.toContain(item.id);
    const [resetBox, markAllBox] = await Promise.all([reset.boundingBox(), markAll.boundingBox()]);
    if (!resetBox || !markAllBox) throw new Error("Notification toolbar actions are missing");
    expect(markAllBox.y).toBeCloseTo(resetBox.y, 0);
    expect(markAllBox.x).toBeGreaterThanOrEqual(resetBox.x + resetBox.width);
    const invitation = table
        .getByRole("row")
        .filter({ has: page.getByRole("cell", { name: "工作区邀请", exact: true }) });
    await expect(invitation.getByRole("cell").nth(1)).toHaveText("工作区邀请");
    await expect(table.getByRole("link")).toHaveCount(0);
    await expect(invitation.getByRole("button", { name: "跳转", exact: true }).locator("svg")).toBeVisible();
    await expect(invitation.getByRole("cell").nth(2)).toHaveText(/^【Invitation workspace】Inviter.*（待接受）$/u);
    await expect(table.getByRole("button", { name: "跳转", exact: true })).toHaveCount(2);
    const tableReply = table.getByRole("row").filter({ hasText: sessionTitle });
    await tableReply.locator(".vq-message-trigger").hover();
    const title = page.locator(".vq-popover-header").getByRole("heading");
    await expect(title).toHaveText("Agent 回复");
    await expect(title).toHaveCSS("font-size", "12px");
    const popup = page.locator(".vq-popover-scroll");
    await expect(popup).toHaveCSS("font-size", "12px");
    await expect(popup).toHaveCSS("font-weight", "400");
    await expect(popup.locator(".vq-agent-md li").first()).toHaveCSS("font-size", "12px");
    await expect(popup).toContainText(workspaceName + " · " + sessionTitle);
    await expect(popup.locator("strong")).toHaveText("Formatted");
    await expect(title).toHaveCSS("font-weight", "600");
    await expect(popup.locator("strong")).toHaveCSS("font-weight", "400");
    await expect(popup.locator("strong")).toHaveCSS("text-shadow", "none");
    await expect(popup).toContainText("Last paragraph");
    expect(await popup.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    await popup.hover();
    const titleBeforeScroll = await title.boundingBox();
    await page.mouse.wheel(0, 200);
    await expect.poll(() => popup.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await expect(title).toBeInViewport();
    expect(await title.boundingBox()).toEqual(titleBeforeScroll);
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);
    // A keyboard user must be able to read the entire reply without
    // scrolling the surrounding notifications table or marking it read.
    const replyButton = tableReply.locator(".vq-message-trigger");
    reopen = true;
    await replyButton.press("Enter");
    try {
        await expect(popup).toBeFocused();
        await expect(popup.locator(".vq-spinner")).toBeVisible();
        await expect(popup).not.toContainText("Last paragraph");
    } finally {
        openReply.resolve();
    }
    await expect(popup).toContainText("Last paragraph");
    await expect(popup).toBeFocused();
    await page.keyboard.press("PageDown");
    await expect.poll(() => popup.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press("Home");
    await expect.poll(() => popup.evaluate((node) => node.scrollTop)).toBe(0);
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
    await expect(replyButton).toBeFocused();
    await expect(tableReply.getByText("未读", { exact: true })).toBeVisible();
    const tableActions = [
        table.getByRole("button", { name: "接受邀请", exact: true }),
        tableReply.getByRole("button", { name: "跳转", exact: true }),
    ];
    const [inviteEdge, replyEdge] = await Promise.all(
        tableActions.map((button) => button.evaluate((node) => node.getBoundingClientRect().right)),
    );
    expect(inviteEdge).toBeCloseTo(replyEdge, 0);

    const search = toolbar.getByRole("searchbox", { name: "消息" });
    const loading = table.getByRole("status", { name: "正在加载 VeriQ…" });
    try {
        await search.fill("not in inbox");
        await expect(download).toBeDisabled();
        await expect(loading.locator("svg")).toBeVisible({ timeout: 3000 });
        await expect(loading).toHaveText("");
        await expect(search).toBeFocused();
        await expect(table.getByRole("columnheader", { name: "通知类型" })).toBeVisible();
    } finally {
        releaseSearch.resolve();
    }
    await expect(loading).toHaveCount(0);
    await expect(table.getByRole("status")).toHaveText("暂无数据");
});

/**
 * The account item opens the list directly. Selecting it again on that route returns focus to the account entry.
 */
test("the account item opens the notification list directly and restores focus on same-page selection", async ({
    page,
}) => {
    const workspace = { id: randomUUID(), name: "Notification workspace", key: "reports", role: "VIEWER" };
    await shellFixture(page, [workspace]);
    const row = {
        id: randomUUID(),
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        kind: "RUN_FINISHED",
        runId: randomUUID(),
        planName: "Earlier run",
        outcome: "PASSED",
        occurredAt: stamp,
        readAt: null,
    };
    await page.route(`**/api/v1/workspaces/${workspace.id}`, (route) =>
        route.fulfill({ json: { ...workspace, workspaceId: workspace.id } }),
    );
    await page.route(`**/api/v1/workspaces/${workspace.id}/runs/*/report/header`, (route) =>
        route.fulfill({ status: 404, json: { code: "REPORT_NOT_FOUND", message: "No report in the focus fixture" } }),
    );
    await page.route("**/api/v1/notifications?*", (route) =>
        route.fulfill({
            json: {
                items: [row],
                page: 1,
                size: 25,
                total: 1,
                totalPages: 1,
                unreadCount: 1,
                readThrough: "watermark-1",
            },
        }),
    );
    await page.route(`**/api/v1/notifications/${row.id}/read`, (route) =>
        route.fulfill({ json: { ...row, readAt: stamp } }),
    );
    await page.goto(`/reports?workspaceId=${workspace.id}&runId=${randomUUID()}`);
    const account = profileButton(page);
    await openNotifications(page);
    const table = page.getByRole("table", { name: "Notifications", exact: true });
    await expect(table).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Notifications", exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Notifications", exact: true })).not.toBeFocused();
    await openNotifications(page);
    await expect(account).toBeFocused();
    const report = table.getByRole("button", { name: "Go to", exact: true });
    await expect(report).toHaveAccessibleName("Go to");
    await expect(report.locator("svg")).toBeVisible();
    await expect(report).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const reportRow = table.getByRole("row").filter({ hasText: row.planName });
    const destination = `/reports?workspaceId=${workspace.id}&runId=${row.runId}`;
    const reportType = reportRow.getByRole("cell").nth(1);
    await expect(reportType).toHaveText("Plan run finished");
    await expect(reportType.getByRole("link")).toHaveCount(0);
    const summary = reportRow.getByRole("cell").nth(2);
    const englishSummary = "[Notification workspace] Earlier run (Passed)";
    await expect(summary).toHaveText(englishSummary);
    await expect(summary.locator("[title]")).toHaveCount(0);
    await expect(summary.getByRole("button")).toHaveAccessibleName(englishSummary);
    const trigger = summary.getByRole("button");
    const bounds = await trigger.boundingBox();
    if (!bounds) throw new Error("Missing message trigger");
    const popover = page.locator(".vq-top-popover");
    const checkAnchor = async (x: number, y: number) => {
        await expect
            .poll(async () => {
                const arrow = await popover.locator(".vq-popover-arrow").boundingBox();
                const panel = await popover.boundingBox();
                if (!arrow || !panel) return false;
                return Math.abs(arrow.x + arrow.width / 2 - x) <= 1 && Math.abs(panel.y + panel.height + 8 - y) <= 1;
            })
            .toBe(true);
    };
    for (const fraction of [0.25, 0.75]) {
        const x = Math.round(bounds.x + bounds.width * fraction);
        const y = Math.round(bounds.y + bounds.height * fraction);
        await page.mouse.move(x, y);
        await checkAnchor(x, y);
    }
    await expect(popover.getByRole("heading")).toHaveText("Plan run finished");
    await expect(popover.getByRole("heading")).toHaveCSS("font-size", "12px");
    await expect(popover.getByRole("heading")).toHaveCSS("font-weight", "600");
    await expect(popover.locator(".vq-popover-scroll")).toHaveCSS("font-size", "12px");
    await expect(popover.locator(".vq-popover-scroll")).toHaveCSS("font-weight", "400");
    await expect(popover.locator(".vq-popover-scroll")).toHaveText(englishSummary);
    await expect(popover.locator(".vq-popover-header")).toHaveCSS("padding", "12px 20px");
    await expect(popover.locator(".vq-popover-scroll")).toHaveCSS("padding", "20px");
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    await trigger.press("Enter");
    await checkAnchor(bounds.x + bounds.width / 2, bounds.y);
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    await expect(summary).toHaveText(englishSummary);
    await expect(summary).toHaveCSS("text-overflow", "ellipsis");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect(reportRow).toHaveCSS("height", "48px");

    await setConsoleTheme(page, true);
    await chooseLanguage(page, "zh");
    const localizedTable = page.getByRole("table", { name: "消息", exact: true });
    await expect(
        localizedTable.getByText("【Notification workspace】Earlier run（通过）", { exact: true }),
    ).toBeVisible();
    await localizedTable.getByRole("columnheader").first().hover();
    await localizedTable.locator(".vq-message-trigger").hover();
    await expect(popover.getByRole("heading")).toHaveText("计划运行已结束");
    await expect(popover.getByRole("heading")).toHaveCSS("font-size", "12px");
    await expect(popover.getByRole("heading")).toHaveCSS("font-weight", "600");
    await expect(popover.locator(".vq-popover-scroll")).toHaveCSS("font-size", "12px");
    await expect(popover.locator(".vq-popover-scroll")).toHaveCSS("font-weight", "400");
    await expect(popover).toHaveCSS("background-color", "rgb(30, 38, 53)");
    await expect(popover.locator(".vq-popover-scroll")).toHaveText("【Notification workspace】Earlier run（通过）");
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    const localizedReport = localizedTable.getByRole("button", {
        name: "跳转",
        exact: true,
    });
    await expect(localizedReport).toHaveText("");
    await expect(localizedReport).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const read = page.waitForRequest((request) => request.url().endsWith(`/notifications/${row.id}/read`));
    await localizedReport.click();
    expect((await read).method()).toBe("POST");
    await expect(page).toHaveURL(destination);
});

/**
 * Simulate an invitation expiring naturally with no new events; state is re-read at the slow interval only
 * when the list is visible and still contains a pending invitation.
 */
test("invitation expiry refreshes only the open list while the account overview keeps polling", async ({ page }) => {
    await shellFixture(page, []);
    await page.route("**/api/v1/notifications/stream", (route) =>
        route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Test disables stream updates" } }),
    );
    const row = {
        id: randomUUID(),
        kind: "WORKSPACE_INVITED",
        workspaceId: randomUUID(),
        workspaceName: "Expiring workspace",
        invitationId: randomUUID(),
        invitationRole: "VIEWER",
        actorName: "Inviter",
        occurredAt: stamp,
        readAt: null,
    };
    let expired = false;
    let lookups = 0;
    await page.route("**/api/v1/notifications?*", (route) => {
        // The account overview polls independently using a larger page.
        if (new URL(route.request().url()).searchParams.get("size") === "10") lookups++;
        return route.fulfill({
            json: {
                items: [{ ...row, invitationStatus: expired ? "EXPIRED" : "PENDING" }],
                page: 1,
                size: 25,
                total: 1,
                totalPages: 1,
                unreadCount: 1,
                readThrough: "watermark-1",
            },
        });
    });
    await page.clock.install();
    await page.goto("/account");
    await openNotifications(page);
    const table = page.getByRole("table", { name: "Notifications", exact: true });
    const accept = table.getByRole("button", { name: "Accept invitation", exact: true });
    await expect(accept).toBeVisible();
    expired = true;
    await page.clock.runFor(31_000);
    await expect(table.getByText(/\(Expired\)$/u)).toBeVisible();
    await expect(accept).toHaveCount(0);

    await profileButton(page).press("Enter");
    await page.getByRole("menuitem", { name: "Account settings", exact: true }).press("Enter");
    await expect(page).toHaveURL(/\/account$/u);
    expect(lookups).toBeGreaterThan(1);
    const closed = lookups;
    await page.clock.runFor(61_000);
    expect(lookups).toBe(closed);

    expired = false;
    await openNotifications(page);
    await expect(accept).toBeVisible();
});

test("mark all checks the original unread rows even when the write returns HTTP 200", async ({ page }) => {
    await shellFixture(page, []);
    const row = {
        id: randomUUID(),
        kind: "RUN_STARTED",
        workspaceId: randomUUID(),
        workspaceName: "Inbox workspace",
        runId: randomUUID(),
        planName: "Unchanged plan",
        occurredAt: stamp,
        readAt: null as string | null,
        outcome: null,
    };
    let writes = 0;
    await page.route("**/api/v1/notifications?*", (route) => {
        const unread = row.readAt ? 0 : 1;
        const overview = new URL(route.request().url()).searchParams.has("deliveryOrder");
        const items = overview && !unread ? [] : [row];
        return route.fulfill({
            json: {
                items,
                page: 1,
                size: 10,
                total: items.length,
                totalPages: items.length,
                readThrough: row.id,
                deliveryThrough: "1",
                unreadCount: unread,
            },
        });
    });
    await page.route("**/api/v1/notifications/read-all", (route) => {
        expect(route.request().postDataJSON()).toEqual({ through: row.id });
        // Another tab completes the same write between the retry and its response.
        if (++writes === 2) row.readAt = stamp;
        return route.fulfill({ json: { updated: 0 } });
    });
    await page.goto("/notifications");
    const markAll = page.getByRole("button", { name: "Mark all as read", exact: true });
    await expect(page.getByRole("cell", { name: "Unread", exact: true })).toBeVisible();
    await markAll.click();
    await expect(page.locator(".vq-operation-result")).toHaveAttribute("data-result", "failure");
    await page.getByRole("dialog").getByRole("button", { name: "OK", exact: true }).click();
    await expect(page.getByRole("cell", { name: "Unread", exact: true })).toBeVisible();
    await markAll.click();
    await expect(page.locator(".vq-operation-result")).toHaveAttribute("data-result", "success");
    await page.getByRole("dialog").getByRole("button", { name: "OK", exact: true }).click();
    await expect(page.getByRole("cell", { name: "Read", exact: true })).toBeVisible();
    await expect(markAll).toBeDisabled();
    await expect(page.locator(".vq-notification-dot")).toHaveCount(0);
    expect(writes).toBe(2);
});

test("marking all as read keeps notices arriving behind the inbox watermark unread", async ({ page }) => {
    await shellFixture(page, []);
    const workspaceId = randomUUID();
    const nextId = randomUUID();
    const row = {
        id: randomUUID(),
        kind: "RUN_STARTED",
        workspaceId,
        workspaceName: "Inbox workspace",
        runId: randomUUID(),
        planName: "Previously queued plan",
        occurredAt: stamp,
        readAt: null as string | null,
        outcome: null,
    };
    let arrived = false;
    let refreshing = false;
    let resume!: () => void;
    const refresh = new Promise<void>((resolve) => {
        resume = resolve;
    });
    await page.route("**/api/v1/notifications?*", async (route) => {
        if (arrived && !new URL(route.request().url()).searchParams.has("deliveryOrder")) {
            refreshing = true;
            await refresh;
        }
        return route.fulfill({
            json: {
                items: arrived ? [{ ...row, id: nextId, planName: "New plan", readAt: null }, row] : [row],
                page: 1,
                size: 25,
                total: arrived ? 2 : 1,
                totalPages: 1,
                readThrough: arrived ? "watermark-2" : "watermark-1",
                unreadCount: 1,
            },
        });
    });
    await page.route("**/api/v1/notifications/read-all", (route) => {
        expect(route.request().postDataJSON()).toEqual({ through: "watermark-1" });
        row.readAt = stamp;
        arrived = true;
        return route.fulfill({ json: { updated: 1 } });
    });
    await page.goto("/account");
    await openNotifications(page);
    const table = page.getByRole("table", { name: "Notifications", exact: true });
    const markAll = page.getByRole("button", { name: "Mark all as read", exact: true });
    await expect(table.getByText("[Inbox workspace] Previously queued plan", { exact: true })).toBeVisible();
    await expect(markAll).toBeEnabled();
    await markAll.click();
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    try {
        await expect.poll(() => refreshing).toBe(true);
        await expect(result).toBeHidden();
    } finally {
        resume();
    }
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(
        table.getByRole("row").filter({ hasText: "Previously queued plan" }).getByText("Read", { exact: true }),
    ).toBeVisible();
    await expect(
        table.getByRole("row").filter({ hasText: "New plan" }).getByText("Unread", { exact: true }),
    ).toBeVisible();
    await expect(markAll).toBeEnabled();
});

/**
 * Through the real shell, open a reply in another workspace that is not in the conversation list, verifying
 * paged query continuation, focus positioning, and display confirmation once visible.
 */
test("an Agent notification opens and acknowledges the exact reply on an older page", async ({ page }) => {
    const initial = { id: randomUUID(), key: "initial", name: "Initial workspace", role: "VIEWER", createdAt: stamp };
    const workspace = { ...initial, id: randomUUID(), key: "target", name: "Target workspace" };
    await shellFixture(page, [initial]);
    const session = { id: randomUUID(), title: "Private conversation", createdAt: stamp, archived: false };
    const row = {
        id: randomUUID(),
        kind: "AGENT_REPLY",
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        sessionId: session.id,
        sessionTitle: session.title,
        turnId: randomUUID(),
        preview: "Earlier reply preview",
        occurredAt: stamp,
        readAt: null,
    };
    await page.route("**/api/v1/notifications?*", (route) =>
        route.fulfill({
            json: {
                items: [row],
                page: 1,
                size: 25,
                total: 1,
                totalPages: 1,
                unreadCount: 1,
                readThrough: "watermark-1",
            },
        }),
    );
    await page.route(`**/api/v1/notifications/${row.id}/read`, (route) => {
        expect(route.request().method()).toBe("POST");
        return route.fulfill({ json: { ...row, readAt: stamp } });
    });
    const workPath = `/api/v1/workspaces/${workspace.id}`;
    await page.route(`**${workPath}`, (route) => route.fulfill({ json: { ...workspace, workspaceId: workspace.id } }));
    await page.route(`**${workPath}/agent/settings`, (route) =>
        route.fulfill({
            json: { providerStatus: "READY", defaultProviderId: null, agentProviderId: null },
        }),
    );
    const sessionPath = `${workPath}/agent/sessions/${session.id}`;
    await page.route(`**${sessionPath}`, (route) => route.fulfill({ json: session }));
    const latest = {
        id: randomUUID(),
        createdAt: stamp,
        text: "Later prompt",
        reply: "Later reply",
        status: "COMPLETED",
    };
    const earlier = { ...latest, id: row.turnId, createdAt: "2026-11-24T12:00:00Z", reply: "Exact earlier reply" };
    const requestedPages: string[] = [];
    await page.route(
        (url) => url.pathname === sessionPath + "/turns",
        (route) => {
            const search = new URL(route.request().url()).searchParams;
            const pageNumber = Number(search.get("page"));
            requestedPages.push(String(pageNumber));
            return route.fulfill({
                json: { items: [latest], size: 100, page: pageNumber, total: 101, totalPages: 2 },
            });
        },
    );
    const releaseReply = Promise.withResolvers<void>();
    await page.route(`**${sessionPath}/turns/${earlier.id}`, async (route) => {
        await releaseReply.promise;
        return route.fulfill({ json: earlier });
    });
    const seen: string[] = [];
    await page.route("**/api/v1/notifications/agent-seen", (route) => {
        seen.push(route.request().postDataJSON().turnId);
        return route.fulfill({ json: { acknowledged: true } });
    });
    await page.goto("/account");
    await setConsoleTheme(page, true);
    await openNotifications(page);
    const table = page.getByRole("table", { name: "Notifications", exact: true });
    await expect(
        table.getByText("[Target workspace] Private conversation: Earlier reply preview", { exact: true }),
    ).toBeVisible();
    // Keep document and reply rendering real, simulating only that the host window is not yet focused;
    // verify intersection results cannot send a displayed receipt in that state either.
    await page.evaluate(() => Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false }));
    const drawer = page.getByRole("dialog", { name: "Agent", exact: true });
    const loading = drawer.getByRole("status", { name: "Loading requested reply…" });
    try {
        await table
            .getByRole("row")
            .filter({ hasText: "Agent reply" })
            .getByRole("button", { name: "Go to", exact: true })
            .click();
        await expect(loading.locator("svg")).toBeVisible({ timeout: 3000 });
        await expect(loading).toHaveText("");
        expect(seen).toEqual([]);
    } finally {
        releaseReply.resolve();
    }
    const target = drawer.locator("[tabindex='-1']").filter({ hasText: "Exact earlier reply" });
    await expect(target).toBeFocused();
    await expect(loading).toHaveCount(0);
    expect(new Set(requestedPages)).toEqual(new Set(["1", "2"]));
    await target.evaluate(
        (node) =>
            new Promise<void>((resolve) => {
                const observer = new IntersectionObserver(([entry]) => {
                    if (!entry?.isIntersecting) return;
                    observer.disconnect();
                    resolve();
                });
                observer.observe(node);
            }),
    );
    expect(seen).not.toContain(row.turnId);
    const selected = page.waitForRequest(
        (request) =>
            request.url().endsWith("/notifications/agent-seen") && request.postDataJSON()?.turnId === row.turnId,
    );
    await page.evaluate(() => {
        Reflect.deleteProperty(document, "hasFocus");
        document.activeElement?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    expect((await selected).postDataJSON()).toEqual({
        workspaceId: workspace.id,
        sessionId: session.id,
        turnId: row.turnId,
    });
});

test("workspace invitations support separate read and accept actions in the inbox", async ({ page, browser }) => {
    await installed(page);
    const name = `inbox-${randomUUID()}`;
    const { workspaceId, headers } = await editorScope(page, name);
    const email = `${name}@example.test`;
    const password = "Inbox browser password 123!";
    const created = await page.request.post("/api/v1/admin/users", {
        headers,
        data: { email, password, displayName: "Inbox recipient", systemAdmin: false },
    });
    expect(created.status()).toBe(201);

    const recipient = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
        const inbox = await recipient.newPage();
        await inbox.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        await inbox.goto("/login");
        await inbox.getByRole("textbox", { name: "Email" }).fill(email);
        await inbox.getByLabel("Password").fill(password);
        await inbox.getByRole("button", { name: "Sign in" }).click();
        const account = profileButton(inbox);
        await expect(account).toBeVisible();
        const issueInvitation = () =>
            page.request.post(`/api/v1/workspaces/${workspaceId}/invitations`, {
                headers,
                data: { email, role: "VIEWER", sendEmail: false },
            });
        expect((await issueInvitation()).status()).toBe(201);
        await openNotifications(inbox);
        const table = inbox.getByRole("table", { name: "Notifications", exact: true });
        const invitation = table.getByRole("row").filter({ hasText: name });
        const view = invitation.getByRole("button", { name: "Go to", exact: true });
        await expect(inbox.getByRole("button", { name: "Mark all as read", exact: true })).toBeEnabled();
        await expect(invitation).toBeVisible();

        // Viewing the notification marks it as read. Acceptance requires an explicit action.
        await view.click();
        await expect(inbox).toHaveURL(/\/notifications\?notificationId=/u);
        const detail = inbox.getByRole("region", { name: "Notification details", exact: true });
        await expect(detail.getByText(name, { exact: true })).toBeVisible();
        await openNotifications(inbox);
        await expect(detail).toHaveCount(0);
        await expect(account).toBeFocused();
        await view.press("Enter");
        await expect(detail).toBeVisible();
        const accept = detail.getByRole("button", { name: "Accept invitation", exact: true });
        await expect(accept).toBeEnabled();
        await expect(inbox.getByRole("button", { name: "Mark all as read", exact: true })).toBeDisabled();
        await accept.click();
        const success = inbox.getByRole("dialog", { name: "Operation succeeded", exact: true });
        await success.getByRole("button", { name: "OK", exact: true }).click();
        await expect(detail.getByText("Accepted", { exact: true })).toBeVisible();
        expect((await inbox.request.get(`/api/v1/workspaces/${workspaceId}`)).status()).toBe(200);

        await chooseLanguage(inbox, "zh");
        await expect(inbox.getByRole("table", { name: "消息", exact: true })).toBeVisible();
        const localized = inbox.getByRole("region", { name: "通知详情", exact: true });
        await expect(localized.getByText("已接受", { exact: true })).toBeVisible();

        // A real account receives an invitation in another workspace; after marking all read, request the
        // workspace detail again, confirming that the read operation grants no member access.
        const second = await createWorkspace(page.request, headers, { key: `${name}-other`, name: `${name}-other` });
        const other = second.workspaceId;
        const pending = await page.request.post(`/api/v1/workspaces/${other}/invitations`, {
            headers,
            data: { email, role: "VIEWER", sendEmail: false },
        });
        expect(pending.status()).toBe(201);
        const all = inbox.getByRole("button", { name: "全部已读", exact: true });
        await expect(all).toBeEnabled();
        await all.click();
        await inbox
            .getByRole("dialog", { name: "操作成功", exact: true })
            .getByRole("button", { name: "确定", exact: true })
            .click();
        await expect(all).toBeDisabled();
        await expectFailure(await inbox.request.get(`/api/v1/workspaces/${other}`), 403, "FORBIDDEN");

        const waiting = await recipient.newPage();
        const streams: string[] = [];
        waiting.on("request", (request) => {
            if (request.url().endsWith("/api/v1/notifications/stream")) streams.push(request.url());
        });
        await waiting.goto("/account");
        await expect
            .poll(() =>
                waiting.evaluate(async () => {
                    const locks = await navigator.locks.query();
                    return locks.pending?.some((lock) => lock.name === "veriq:inbox-stream");
                }),
            )
            .toBe(true);
        expect(streams).toHaveLength(0);
        await inbox.close();
        await expect.poll(() => streams.length).toBe(1);
        await expect(waiting.locator(".vq-inbox-alert")).toHaveCount(0);
    } finally {
        await recipient.close();
    }
});

test("delayed replies alert once across inbox refreshes even without creation-time overlap", async ({ page }) => {
    await shellFixture(page, []);
    const common = { workspaceId: randomUUID(), workspaceName: "Inbox", readAt: null };
    const invitation = {
        ...common,
        id: randomUUID(),
        kind: "WORKSPACE_INVITED",
        occurredAt: stamp,
        invitationId: randomUUID(),
        invitationRole: "VIEWER",
        invitationStatus: "PENDING",
        actorName: "Inviter",
        deliverySequence: "9007199254740992",
    };
    const reply = {
        ...common,
        id: randomUUID(),
        kind: "AGENT_REPLY",
        sessionId: randomUUID(),
        turnId: randomUUID(),
        sessionTitle: "Delayed conversation",
        preview: "Delayed answer",
        occurredAt: "2026-11-24T12:00:00Z",
        deliverySequence: "9007199254740993",
    };
    let delivered = false;
    let reads = 0;
    await page.route("**/api/v1/notifications?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        expect(params.get("deliveryOrder")).toBe("true");
        expect(params.get("unread")).toBe("true");
        reads++;
        const row = delivered ? reply : invitation;
        return route.fulfill({
            json: {
                items: [row],
                page: 1,
                size: 25,
                total: 1,
                totalPages: 1,
                readThrough: "signed-watermark",
                deliveryThrough: row.deliverySequence,
                unreadCount: 1,
            },
        });
    });
    await page.goto("/account");
    const alert = page.locator(".vq-inbox-alert");
    await expect.poll(() => reads).toBeGreaterThan(1);
    await expect(alert).toHaveCount(0);
    delivered = true;
    await expect(alert).toHaveCount(1);
    await expect(alert).toContainText("Delayed answer");
    await alert.getByRole("button", { name: "Close" }).click();
    const before = reads;
    await expect.poll(() => reads).toBeGreaterThan(before);
    await expect(alert).toHaveCount(0);
});

/**
 * A refresh can span several unread pages. Keep only three alerts on screen, but drain each eligible ID once.
 */
for (const count of [4, 5, 25, 26, 100]) {
    test(`notification burst of ${count} drains without dropping or repeating alerts`, async ({ page }) => {
        test.setTimeout(90_000);
        await shellFixture(page, []);
        const workspaceId = randomUUID();
        const rows = Array.from({ length: count }, (_, index) => ({
            id: randomUUID(),
            workspaceId,
            workspaceName: "Inbox",
            kind: "AGENT_REPLY",
            readAt: null,
            sessionId: randomUUID(),
            turnId: randomUUID(),
            sessionTitle: "Batch",
            preview: `Reply #${count - index}.`,
            occurredAt: stamp,
            deliverySequence: String(count - index),
        }));
        let sent = false;
        let reads = 0;
        let continuations = 0;
        await page.route("**/api/v1/notifications?*", (route) => {
            const query = new URL(route.request().url()).searchParams;
            const current = Number(query.get("page"));
            const size = Number(query.get("size"));
            expect(query.get("deliveryOrder")).toBe("true");
            expect(query.get("unread")).toBe("true");
            if (current > 1) continuations++;
            else reads++;
            // Force a moving page boundary once. A partial read must never consume the new watermark.
            const total = sent ? count : 0;
            const shifted = current === 2 && continuations === 1;
            return route.fulfill({
                json: {
                    items: sent ? rows.slice((current - 1) * size, current * size) : [],
                    page: current,
                    size,
                    total,
                    totalPages: Math.ceil(total / size),
                    readThrough: "signed-watermark",
                    deliveryThrough: String(shifted && count !== 100 ? total + 1 : total),
                    deliveryRevision: String(shifted ? total + 1 : total),
                    unreadCount: total,
                },
            });
        });
        await page.goto("/account");
        const alerts = page.locator(".vq-inbox-alert");
        await expect.poll(() => reads).toBeGreaterThan(1);
        await expect(alerts).toHaveCount(0);
        sent = true;
        const expiry = count === 5;
        if (expiry) {
            await expect(alerts).toHaveCount(3);
            await expect(alerts.first()).toContainText("Reply #5.");
            await expect(alerts).toHaveCount(2, { timeout: 12000 });
        }
        for (let n = expiry ? count - 3 : count; n > 0; n--) {
            await expect(alerts).toHaveCount(Math.min(3, n));
            await expect(alerts.first()).toContainText(`Reply #${n}.`);
            await alerts.first().getByRole("button", { name: "Close" }).click();
        }
        if (count > 25) expect(continuations).toBeGreaterThan(Math.ceil(count / 25) - 1);
        else expect(continuations).toBe(0);
        const previous = reads;
        await expect.poll(() => reads).toBeGreaterThan(previous);
        await expect(alerts).toHaveCount(0);
    });
}

test("notification detail and reply retry a temporary outage without marking read or retrying access denial", async ({
    page,
}) => {
    await shellFixture(page, []);
    // The explicit retry owns the next read. A simulated delivery would refetch the detail on its own.
    await page.route("**/api/v1/notifications/stream", (route) =>
        route.fulfill({ contentType: "text/event-stream", body: ": connected\n\n" }),
    );
    const row = {
        id: randomUUID(),
        kind: "AGENT_REPLY",
        workspaceId: randomUUID(),
        workspaceName: "Inbox",
        sessionId: randomUUID(),
        sessionTitle: "Thread",
        turnId: randomUUID(),
        preview: "Public summary",
        occurredAt: stamp,
        readAt: null,
    };
    await page.route("**/api/v1/notifications?*", (route) =>
        route.fulfill({
            json: { items: [row], page: 1, size: 25, total: 1, totalPages: 1, unreadCount: 1, readThrough: "marker" },
        }),
    );
    let status = 503;
    let reads = 0;
    await page.route(`**/api/v1/notifications/${row.id}/read`, (route) => {
        reads++;
        return route.fulfill({ json: row });
    });
    await page.route(`**/api/v1/notifications/${row.id}`, (route) =>
        route.fulfill({
            status,
            json: status === 200 ? { ...row, preview: "Fetched reply" } : { code: "error", message: "internal" },
        }),
    );
    await page.goto(`/notifications?notificationId=${row.id}`);
    const detail = page.getByRole("region", { name: "Notification details" });
    const retry = { name: "Retry", exact: true };
    await expect(detail.getByRole("alert")).toHaveText("Unable to load notifications.");
    await detail.getByRole("button", retry).focus();
    status = 200;
    await page.keyboard.press("Enter");
    await expect(detail).toContainText("Fetched reply");
    const back = detail.getByRole("link", { name: "Back to notifications" });
    await expect(back).toBeFocused();
    await back.press("Enter");
    status = 503;
    const trigger = page.locator(".vq-message-trigger");
    await trigger.press("Enter");
    const popup = page.locator(".vq-top-popover");
    await expect(popup.getByRole("alert")).toHaveText("Unable to load notifications.");
    status = 200;
    await popup.getByRole("button", retry).focus();
    await page.keyboard.press("Enter");
    await expect(popup).toContainText("Fetched reply");
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
    status = 503;
    await trigger.hover();
    await expect(popup.getByRole("alert")).toHaveText("Unable to load notifications.");
    status = 200;
    await popup.getByRole("button", retry).click();
    await expect(popup).toContainText("Fetched reply");
    await expect(popup.locator(".vq-popover-scroll")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
    await expect(trigger).toBeFocused();
    status = 403;
    await trigger.press("Enter");
    await expect(popup.getByRole("alert")).toContainText("no longer available");
    await expect(popup).not.toContainText("Fetched reply");
    await expect(popup.getByRole("button", retry)).toHaveCount(0);
    expect(reads).toBe(0);
});

for (const language of ["en", "zh"] as const) {
    test(`notification page 2 discards stale actions and retries the same query in ${language}`, async ({ page }) => {
        const zh = language === "zh";
        const theme = zh ? "dark" : "light";
        await shellFixture(page, [], language);
        await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), theme);
        await page.route("**/api/v1/notifications/stream", (route) =>
            route.fulfill({ contentType: "text/event-stream", body: ": connected\n\n" }),
        );
        const notices = Array.from({ length: 21 }, (_, i) => ({
            id: randomUUID(),
            kind: "RUN_FINISHED",
            workspaceId: randomUUID(),
            workspaceName: "Review",
            runId: randomUUID(),
            planName: `Synthetic ${i + 1}`,
            outcome: "PASSED",
            occurredAt: stamp,
            readAt: stamp,
        }));
        const queries: string[] = [];
        const writes: string[] = [];
        page.on("request", (request) => {
            const path = new URL(request.url()).pathname;
            if (
                request.method() !== "GET" &&
                path.startsWith("/api/v1/notifications") &&
                path !== "/api/v1/notifications/stream"
            )
                writes.push(path);
        });
        await page.route("**/api/v1/notifications?*", (route) => {
            const url = new URL(route.request().url());
            const params = url.searchParams;
            const current = Number(params.get("page"));
            const size = Number(params.get("size"));
            if (current === 2) {
                queries.push(url.search);
                if (queries.length === 2)
                    return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Unavailable" } });
            }
            const total = params.has("deliveryOrder") ? 0 : queries.length === 3 ? 12 : 21;
            return route.fulfill({
                json: {
                    items: notices.slice((current - 1) * size, Math.min(current * size, total)),
                    page: current,
                    size,
                    total,
                    totalPages: Math.ceil(total / size),
                    unreadCount: 0,
                    readThrough: "known-watermark",
                },
            });
        });
        await page.goto("/notifications");
        const table = page.getByRole("table", { name: zh ? "消息" : "Notifications", exact: true });
        const search = page.getByRole("searchbox", { name: zh ? "消息" : "Notifications", exact: true });
        const pages = page.locator(".vq-pagination .vq-page");
        const count = page.locator(".vq-data-table-count");
        const download = page.getByRole("button", { name: zh ? "下载" : "Download", exact: true });
        await expect(table).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await search.fill("Synthetic");
        await expect(count).toContainText("21");
        await pages.nth(1).press("Enter");
        await expect(table.getByText(/Synthetic 20/)).toBeVisible();
        await expect(table.locator("time").first()).toHaveAttribute("datetime", stamp);
        await expect(table.getByRole("columnheader").last()).toHaveAccessibleName(zh ? "操作" : "Actions");
        await expect(download).toBeEnabled();
        await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        await expect(page.getByRole("alert")).toContainText(zh ? "无法加载通知" : "Unable to load notifications");
        await expect(table.getByRole("cell")).toHaveAttribute("colspan", "6");
        await expect(table.locator("tbody tr")).toHaveCSS("height", "48px");
        await expect(pages).toHaveText(["1"]);
        await expect(pages).toHaveAttribute("aria-current", "page");
        await expect(count).toHaveText(zh ? "显示第 0 至 0 条" : "Showing 0 to 0");
        await expect(download).toBeDisabled();
        await table.getByRole("button", { name: zh ? "重试" : "Retry" }).press("Enter");
        await expect(search).toBeFocused();
        await expect(search).toHaveValue("Synthetic");
        await expect(table.getByText(/Synthetic 12/)).toBeVisible();
        await expect(table.getByText(/Synthetic 20/)).toHaveCount(0);
        await expect(pages).toHaveText(["1", "2"]);
        await expect(pages.last()).toHaveAttribute("aria-current", "page");
        await expect(count).toContainText(zh ? "共 12 条" : "of 12 entries");
        await expect(download).toBeEnabled();
        await expect(search).toBeFocused();
        expect(new URLSearchParams(queries[0]).get("q")).toBe("Synthetic");
        expect(queries).toEqual([queries[0], queries[0], queries[0]]);
        await page.getByRole("button", { name: zh ? "查看全部" : "All", exact: true }).press("Enter");
        await expect(search).toHaveValue("");
        await expect(table.getByText(/Synthetic 1\D/).first()).toBeVisible();
        await expect(pages.first()).toHaveAttribute("aria-current", "page");
        expect(writes).toEqual([]);
    });
}

test("an older reply delivered after leaving the inbox stays dismissed across mark all and Home", async ({ page }) => {
    await shellFixture(page, []);
    const workspace = { workspaceId: randomUUID(), workspaceName: "Inbox" };
    const first = {
        ...workspace,
        id: randomUUID(),
        kind: "RUN_STARTED",
        runId: randomUUID(),
        planName: "First plan",
        occurredAt: stamp,
        outcome: null,
        deliverySequence: "9007199254740992",
    };
    const reply = {
        ...workspace,
        id: randomUUID(),
        kind: "AGENT_REPLY",
        sessionId: randomUUID(),
        turnId: randomUUID(),
        sessionTitle: "Late conversation",
        preview: "Late delivery",
        occurredAt: "2026-11-24T12:00:00Z",
        deliverySequence: "9007199254740993",
    };
    let delivered = false;
    let marked = false;
    let overviews = 0;
    const writes: unknown[] = [];
    await page.route("**/api/v1/notifications?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        const overview = params.has("deliveryOrder");
        if (overview) overviews++;
        const rows = delivered ? [first, reply] : [first];
        const visible = marked && params.has("unread") ? [] : rows;
        return route.fulfill({
            json: {
                items: visible.map((item) => ({ ...item, readAt: marked ? stamp : null })),
                page: 1,
                size: Number(params.get("size")),
                total: visible.length,
                totalPages: visible.length ? 1 : 0,
                readThrough: delivered ? "second-snapshot" : "initial-snapshot",
                deliveryThrough: delivered ? reply.deliverySequence : first.deliverySequence,
                unreadCount: marked ? 0 : rows.length,
            },
        });
    });
    await page.route("**/api/v1/notifications/read-all", (route) => {
        writes.push(route.request().postDataJSON());
        marked = true;
        return route.fulfill({ json: { updated: 2 } });
    });
    const home = page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Home" });
    const alert = page.locator(".vq-inbox-alert");
    const unread = page.getByRole("cell", { name: "Unread", exact: true });
    await page.goto("/notifications");
    await expect(unread).toHaveCount(1);
    await expect.poll(() => overviews).toBeGreaterThan(1);
    await home.press("Enter");
    await expect(page).toHaveURL(/\/account$/);
    await expect(alert).toHaveCount(0);
    delivered = true;
    await expect(alert).toHaveCount(1);
    await expect(alert).toContainText("Late delivery");
    await alert.getByRole("button", { name: "Close" }).click();
    await openNotifications(page);
    await expect(unread).toHaveCount(2);
    await expect(alert).toHaveCount(0);
    await page.getByRole("button", { name: "Mark all as read" }).press("Enter");
    await page.getByRole("dialog", { name: "Operation succeeded" }).getByRole("button", { name: "OK" }).click();
    await expect(page.getByRole("cell", { name: "Read", exact: true })).toHaveCount(2);
    const before = overviews;
    await home.click();
    await expect(page).toHaveURL(/\/account$/);
    await expect.poll(() => overviews).toBeGreaterThan(before);
    await expect(alert).toHaveCount(0);
    expect(writes).toEqual([{ through: "second-snapshot" }]);
});

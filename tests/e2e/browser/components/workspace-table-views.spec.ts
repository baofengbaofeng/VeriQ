import { createWorkspace } from "../support/control-session";
/**
 * Verify cross-page search and scope reset of console tables through a real workspace; invitations are created
 * by the server and the report empty state comes from the actual run-list endpoint.
 */
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test, editorScope } from "../support/editor-fixture";
import { chooseWorkspace, expectDirectoryColumns } from "../support/console-controls";
import { installed } from "../support/install-console";
import { consoleFixture, membership, user, workspace } from "../support/mock-console";

test("a failed refresh after a workspace rename can be retried without replaying the write", async ({ page }) => {
    await consoleFixture(page);
    let writes = 0;
    const current = membership(workspace);
    await page.route("**/api/v1/workspaces/" + workspace.id, async (route) => {
        if (route.request().method() === "PATCH") {
            writes++;
            current.name = route.request().postDataJSON().name;
            current.revision++;
        }
        await route.fulfill({ json: current });
    });
    await page.goto("/workspaces");
    await page.getByRole("button", { name: "Rename Workspace", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Rename Workspace" });
    await dialog.getByRole("textbox").fill("Workspace after save");
    // HTTP failures stay with their own queries. Interrupt the cache refresh itself once, after the write.
    await page.evaluate(async (id) => {
        const path = performance
            .getEntriesByType("resource")
            .find((entry) => entry.name.includes("/@tanstack_react-query.js"))?.name;
        if (!path) throw new Error("Missing browser query module");
        const { QueryClient } = await import(/* @vite-ignore */ path);
        const original = QueryClient.prototype.invalidateQueries;
        QueryClient.prototype.invalidateQueries = function (filters: { queryKey?: string[] }, ...rest: unknown[]) {
            if (!filters?.queryKey?.includes(id)) return original.call(this, filters, ...rest);
            QueryClient.prototype.invalidateQueries = original;
            return Promise.reject(new Error("Interrupted cache refresh"));
        };
    }, workspace.id);
    await dialog.getByRole("button", { name: "Rename Workspace" }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Workspace changes saved");
    await page.getByRole("button", { name: "Refresh workspace details" }).click();
    await expect(page.getByRole("heading", { name: current.name })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    const copy = page.getByRole("button", { name: "Copy Workspace ID" });
    await page.mouse.move(0, 0);
    await expect(copy).toBeFocused();
    const summary = page.locator(".vq-workspace-overview-details");
    for (const [value, direction] of [
        [workspace.id, "Shift+Tab"],
        [workspace.key, "Tab"],
    ] as const) {
        await page.keyboard.press(direction);
        const trigger = summary.getByText(value, { exact: true });
        await expect(trigger).toBeFocused();
        await expect(page.getByRole("tooltip")).toHaveText(value);
        await page.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
        await page.keyboard.press("Tab");
        if (value === workspace.id) await expect(copy).toBeFocused();
    }
    const rename = page.getByRole("button", { name: "Rename Workspace", exact: true });
    await expect(rename).toBeFocused();
    const dark = (await page.locator("html").getAttribute("data-theme")) === "dark";
    await expect(rename).toHaveCSS("background-color", dark ? "rgb(66, 51, 25)" : "rgb(253, 242, 217)");
    expect(writes).toBe(1);
});

test("blank workspace names keep focus in both dialogs without starting a write", async ({ page }) => {
    await consoleFixture(page);
    const writes: string[] = [];
    page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (/^\/api\/v1\/workspaces(?:\/[\da-f-]+)?$/u.test(path) && ["POST", "PATCH"].includes(request.method()))
            writes.push(request.method());
    });
    await page.goto("/workspaces");
    for (const action of ["Add workspace", "Rename Workspace"]) {
        const trigger = page.getByRole("button", { name: action, exact: true });
        await trigger.click();
        const dialog = page.getByRole("dialog", { name: action, exact: true });
        if (action === "Add workspace") await dialog.getByRole("textbox", { name: "Key" }).fill("test_workspace");
        const name = dialog.getByRole("textbox", { name: "Name", exact: true });
        await name.fill("  　");
        await name.press("Enter");
        await expect(name).toHaveAttribute("aria-invalid", "true");
        await expect(name).toBeFocused();
        await name.fill("Team A");
        await expect(name).not.toHaveAttribute("aria-invalid", "true");
        await dialog.getByRole("button", { name: "Cancel" }).click();
        await expect(trigger).toBeFocused();
    }
    expect(writes).toEqual([]);
});

test("new invitations always start as Viewer and retries preserve the current role", async ({ page }) => {
    await consoleFixture(page);
    await page.route("**/invitations", (route) => route.fulfill({ status: 503, json: { message: "Unavailable" } }));
    await page.goto("/workspaces?tab=members");
    await page.getByRole("tab", { name: "Invitations" }).click();
    const invite = page.getByRole("button", { name: "Invite a member" });
    const role = page.getByRole("combobox", { name: "Role", exact: true });
    await invite.click();
    await role.click();
    await page.getByRole("option", { name: "Administrator" }).click();
    await page.getByRole("textbox", { name: "Email", exact: true }).fill("reviewer@example.test");
    await page.getByRole("button", { name: "Create invitation" }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(role).toContainText("Administrator");
    await page.keyboard.press("Escape");
    await invite.click();
    await expect(role).toContainText("Viewer");
});

for (const [role, locale] of [
    ["OWNER", "en"],
    ["VIEWER", "en"],
    ["OWNER", "zh"],
    ["VIEWER", "zh"],
] as const) {
    const zh = locale === "zh";
    test(`workspace member roster keeps columns during retry for a local ${role}${zh ? " (zh dark)" : ""}`, async ({
        page,
    }) => {
        await consoleFixture(page, locale, role);
        const retry = zh ? "重试成员列表" : "Retry members";
        const theme = zh ? "dark" : "light";
        await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), theme);
        await page.route("**/api/v1/me", (route) =>
            route.fulfill({
                json: {
                    accountId: user.id,
                    email: user.email,
                    displayName: user.displayName,
                    systemAdmin: false,
                    createdAt: workspace.createdAt,
                    expiresAt: "2099-01-01T00:00:00Z",
                    workspaces: [membership({ ...workspace, role })],
                },
            }),
        );
        const reads: string[] = [];
        const resume = Promise.withResolvers<void>();
        const items = ["ACTIVE", "DISABLED"].map((status, index) => ({
            userId: `33333333-3333-4333-8333-33333333333${index}`,
            displayName: `Reviewer ${index}`,
            email: `reviewer${index}@example.test`,
            userDisabled: false,
            role: "VIEWER",
            status,
            revision: 1,
        }));
        const unexpected: string[] = [];
        page.on("request", (request) => {
            const path = new URL(request.url()).pathname;
            if (path === "/api/v1/admin/users" || (path.endsWith("/members") && request.method() !== "GET"))
                unexpected.push(path);
        });
        await page.route(`**/api/v1/workspaces/${workspace.id}/members?*`, async (route) => {
            const url = new URL(route.request().url());
            if (url.searchParams.get("q") === "review") {
                reads.push(url.href);
                if (reads.length === 1)
                    return route.fulfill({
                        status: 503,
                        json: { code: "UNAVAILABLE", message: "Member list unavailable" },
                    });
                await resume.promise;
            }
            return route.fulfill({ json: { items, page: 1, size: 10, total: items.length, totalPages: 1 } });
        });
        await page.goto("/workspaces?tab=members");
        const table = page.getByRole("table", { name: zh ? "成员" : "Members", exact: true });
        const search = page.getByRole("searchbox", { name: zh ? "搜索用户" : "Search users" });
        const count = role === "OWNER" ? 6 : 5;
        const state = table.getByRole("cell");
        await expect(table.locator("tbody tr")).toHaveCount(2);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await search.fill("review");
        try {
            await expect(page.getByRole("button", { name: retry })).toBeVisible();
            await expect(table.getByRole("columnheader")).toHaveCount(count);
            await expect(state).toHaveAttribute("colspan", String(count));
            await expect(state.getByRole("alert")).toBeVisible();
            await expect(table).not.toContainText("reviewer0@example.test");
            await expect(page.getByRole("button", { name: zh ? "下载" : "Download", exact: true })).toBeDisabled();
            await state.getByRole("button", { name: retry }).press("Enter");
            await expect(search).toBeFocused();
            await expect(state.getByRole("status")).toBeVisible();
            await expect(state).toHaveAttribute("colspan", String(count));
            await expect(state).toHaveCSS("height", "48px");
        } finally {
            resume.resolve();
        }
        const rows = table.locator("tbody tr");
        await expect(rows).toHaveCount(2);
        await expect(rows.first().locator('[data-tone="success"]')).toHaveText(zh ? "启用" : "Active");
        await expect(rows.last().locator('[data-tone="neutral"]')).toHaveText(zh ? "已禁用" : "Disabled");
        await expect(rows.first().getByRole("cell")).toHaveCount(count);
        await expect(search).toHaveValue("review");
        await expect(search).toBeFocused();
        expect(reads).toHaveLength(2);
        expect(reads[1]).toBe(reads[0]);
        expect(unexpected).toEqual([]);
    });
}

test("retrying either directory restores focus to the original search", async ({ page }) => {
    await consoleFixture(page);
    await page.goto("/workspaces?tab=members");
    for (const [endpoint, name, label] of [
        ["admin/users", "members", "Search users"],
        ["invitations", "invitations", "Search email"],
    ] as const) {
        if (name === "invitations") await page.getByRole("tab", { name: "Invitations" }).click();
        const search = page.getByRole("searchbox", { name: label });
        await page.route(
            (url) => url.pathname.endsWith("/" + endpoint) && url.searchParams.get("q") === "review",
            (route) => route.fulfill({ status: 503, json: { message: "Unavailable" } }),
            { times: 1 },
        );
        await search.fill("review");
        await page.getByRole("button", { name: "Retry " + name }).click();
        await expect(search).toBeFocused();
        await expect(search).toHaveValue("review");
    }
});

test("retrying a workspace directory or file query returns focus to the surviving field", async ({ page }) => {
    await consoleFixture(page);
    const interrupted = (path: string) =>
        page.route(
            (url) => url.pathname.startsWith("/api/v1/") && url.pathname.endsWith("/" + path),
            (route) => route.fulfill({ status: 503, json: { message: "Unavailable" } }),
            { times: 1 },
        );
    await interrupted("workspaces");
    await page.goto("/workspaces?tab=attachments");
    await page.getByRole("button", { name: "Retry Workspaces" }).click();
    await expect(page.getByRole("combobox", { name: /^Workspace:/ })).toBeFocused();
    const search = page.getByRole("searchbox", { name: "Search filenames" });
    await expect(search).toBeVisible();
    await interrupted("attachment-library");
    await search.fill("review");
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("review");
});

test("member and invitation role filters show the selected count", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    await page.goto("/workspaces?tab=members");
    for (const tableName of ["Members", "Invitations"]) {
        if (tableName === "Invitations") await page.getByRole("tab", { name: "Invitations", exact: true }).click();
        const table = page.getByRole("table", { name: tableName, exact: true });
        const toolbar = page.locator(".vq-data-table").filter({ has: table });
        await toolbar.getByRole("button", { name: "Filter", exact: true }).click();
        const role = page.getByRole("menuitem", { name: "Role", exact: true });
        await role.hover();
        const options = page.getByRole("menuitemcheckbox");
        await options.nth(0).click();
        await options.nth(1).click();
        await expect(role.locator(".vq-table-filter-count")).toHaveText("2");
        await expect(role.locator(".vq-table-filter-count")).toBeInViewport();
        await page.mouse.click(100, 100);
    }
});

test("Workspace invitation search covers records beyond the first server page", async ({ page }) => {
    await installed(page);
    const key = randomUUID();
    const { workspaceId, headers } = await editorScope(page, `invitation-pagination-${key}`);
    const invitations = `/api/v1/workspaces/${workspaceId}/invitations`;
    for (let index = 0; index < 26; index += 1) {
        const response = await page.request.post(invitations, {
            headers,
            data: { email: `invitation-${index}-${key}@example.com`, role: "VIEWER", sendEmail: false },
        });
        expect(response.status()).toBe(201);
    }
    const response = await page.request.get(invitations);
    expect(response.status()).toBe(200);
    const first = await response.json();
    const second = await page.request.get(invitations, { params: { page: 2, size: 25 } });
    expect(second.status()).toBe(200);
    const [older] = (await second.json()).items;
    expect(older.email).toMatch(key);
    expect(first.items.some(({ email }: { email: string }) => email === older.email)).toBe(false);

    await page.goto("/workspaces?tab=members");
    await chooseWorkspace(page, workspaceId);
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    const table = page.getByRole("table", { name: "Invitations" });
    const pagination = page.getByRole("navigation", { name: "Invitations" });
    await expect(table.getByRole("row")).toHaveCount(11);
    await pagination.getByRole("button", { name: "Next" }).click();
    await expect(pagination.getByRole("button", { name: "2", exact: true })).toHaveAttribute("aria-current", "page");
    const search = page.getByRole("searchbox", { name: "Search email" });
    await search.fill(older.email);
    await expect(table.getByRole("row")).toHaveCount(2);
    await expect(table.getByRole("cell", { name: older.email })).toBeVisible();
    await expect(pagination.getByRole("button", { name: "Previous" })).toBeDisabled();
    await expect(pagination.getByRole("button", { name: "Next" })).toBeDisabled();
    await search.fill(`unmatched-${key}`);
    await expect(table.getByRole("columnheader", { name: "Email", exact: true })).toBeVisible();
    await expect(table.getByRole("cell", { name: "No data", exact: true })).toHaveAttribute("colspan", "8");

    const wrapper = page.locator(".vq-data-table").filter({ has: table });
    const size = wrapper.getByRole("combobox", { name: "Rows per page", exact: true });
    await size.click();
    await page.getByRole("option", { name: "5", exact: true }).click();
    const visited: number[] = [];
    page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === invitations && url.searchParams.get("q") === key) {
            expect(url.searchParams.get("size")).toBe("5");
            visited.push(Number(url.searchParams.get("page")));
        }
    });
    await search.fill(key);
    await expect(pagination.getByRole("spinbutton")).toHaveCount(0);
    await expect(wrapper.getByText("Showing 1 to 5 of 26 entries", { exact: true })).toBeVisible();
    await pagination.getByRole("button", { name: "5", exact: true }).click();
    await expect(wrapper.getByText("Showing 21 to 25 of 26 entries", { exact: true })).toBeVisible();
    await pagination.getByRole("button", { name: "6", exact: true }).click();
    await expect(pagination.getByRole("button", { name: "6", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(wrapper.getByText("Showing 26 to 26 of 26 entries", { exact: true })).toBeVisible();
    expect(visited).toEqual([1, 5, 6]);
    await wrapper.getByRole("button", { name: "All", exact: true }).click();
    await expect(pagination.getByRole("button", { name: "1", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(size).toContainText("5");
    await expect(search).toHaveValue("");
    await wrapper.getByRole("button", { name: "Filter", exact: true }).press("Enter");
    await page.getByRole("menuitem", { name: "Status", exact: true }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "Revoked", exact: true }).press("Enter");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(table.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    await wrapper.getByRole("button", { name: "All", exact: true }).click();
    await expect(table.getByRole("row")).toHaveCount(6);
    await expect(wrapper.getByText("Showing 1 to 5 of 26 entries", { exact: true })).toBeVisible();
});

/**
 * Member filtering resolves permission scope, role, and page number through real directory requests.
 * Restoring the current table keeps the page size and the other table's independent search.
 */
test("Members filters use server roles and reset only the current table", async ({ page }) => {
    await installed(page);
    const key = randomUUID();
    const { workspaceId } = await editorScope(page, `members-filter-${key}`);
    await page.goto("/workspaces?tab=members");
    await chooseWorkspace(page, workspaceId);
    const table = page.getByRole("table", { name: "Members", exact: true });
    const wrapper = page.locator(".vq-data-table").filter({ has: table });
    await expectDirectoryColumns(table, 3, 2);
    const search = wrapper.getByRole("searchbox", { name: "Search users", exact: true });
    const invitationSearch = page.getByRole("searchbox", { name: "Search email", exact: true });
    const size = wrapper.getByRole("combobox", { name: "Rows per page", exact: true });
    await size.click();
    await page.getByRole("option", { name: "5", exact: true }).click();
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    await invitationSearch.fill(key);
    await page
        .getByRole("tablist", { name: "Members", exact: true })
        .getByRole("tab", { name: "Members", exact: true })
        .click();
    await search.fill(key);
    await expect(table.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    const filter = wrapper.getByRole("button", { name: "Filter", exact: true });
    await filter.press("Enter");
    await page.getByRole("menuitem", { name: "Role", exact: true }).press("ArrowRight");
    const owner = page.getByRole("menuitemcheckbox", { name: "Owner", exact: true });
    const viewer = page.getByRole("menuitemcheckbox", { name: "Viewer", exact: true });
    await owner.press("Enter");
    await expect(owner).toHaveAttribute("aria-checked", "true");
    const selectedRoles = page.waitForResponse((response) => {
        const { pathname, searchParams } = new URL(response.url());
        return (
            pathname === "/api/v1/admin/users" &&
            searchParams.get("workspaceId") === workspaceId &&
            searchParams.get("role") === "OWNER,VIEWER" &&
            searchParams.get("size") === "5"
        );
    });
    await viewer.press("Enter");
    expect((await selectedRoles).ok()).toBe(true);
    await expect(owner).toHaveAttribute("aria-checked", "true");
    await expect(viewer).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(filter).toBeFocused();
    const resetRequest = page.waitForResponse((response) => {
        const { pathname, searchParams } = new URL(response.url());
        return (
            pathname === "/api/v1/admin/users" &&
            searchParams.get("workspaceId") === workspaceId &&
            searchParams.get("size") === "5" &&
            ["q", "role", "membership", "disabled", "systemAdmin", "cursor"].every((key) => !searchParams.has(key))
        );
    });
    await wrapper.getByRole("button", { name: "All", exact: true }).click();
    expect((await resetRequest).ok()).toBe(true);
    await expect(search).toHaveValue("");
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    await expect(invitationSearch).toHaveValue(key);
    await page
        .getByRole("tablist", { name: "Members", exact: true })
        .getByRole("tab", { name: "Members", exact: true })
        .click();
    await expect(size).toContainText("5");
    await expect(wrapper.locator('[aria-current="page"]')).toHaveText("1");
});

test("Run history search retains the real empty result and clears on Workspace change", async ({ page }) => {
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `report-search-${randomUUID()}`);
    const response = await createWorkspace(page.request, headers, {
        key: `report-search-${randomUUID()}`,
        name: "Second report search scope",
    });
    const otherId: string = response.workspaceId;
    await page.goto("/reports");
    await chooseWorkspace(page, workspaceId);
    const search = page.getByRole("searchbox", { name: "Search run history" });
    await expect(search).toBeVisible();
    await search.fill("completed");
    await expect(page.getByText("No data", { exact: true })).toBeVisible();
    await chooseWorkspace(page, otherId);
    await expect(search).toHaveValue("");
    await expect(page.getByText("No data", { exact: true })).toBeVisible();
});

/**
 * A page-two background read must never expose revoked actions. A transient failure keeps the
 * authorized member snapshot readable. Retry the same page with search focus preserved.
 */
for (const locale of ["en", "zh"] as const) {
    const zh = locale === "zh";
    for (const invitations of [false, true]) {
        const kind = invitations ? "invitations" : "members";
        test(`workspace ${kind} retain headers on failed page 2 refresh (${locale})`, async ({ page }) => {
            await page.setViewportSize({ width: 1280, height: 800 });
            await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), zh ? "dark" : "light");
            await consoleFixture(page, locale);
            const path = invitations ? `/api/v1/workspaces/${workspace.id}/invitations` : "/api/v1/admin/users";
            const reads: string[] = [];
            const writes: string[] = [];
            const resume = Promise.withResolvers<void>();
            await page.route(
                (url) => url.pathname === path,
                async (route) => {
                    const request = route.request();
                    if (request.method() !== "GET") {
                        writes.push(request.method());
                        return route.abort();
                    }
                    const url = new URL(request.url());
                    const number = Number(url.searchParams.get("page"));
                    if (number === 2) {
                        reads.push(url.search);
                        if (reads.length >= 2 && reads.length <= 4) {
                            return route.fulfill({
                                status: reads.length === 3 ? 403 : 503,
                                json: { message: reads.length === 3 ? "Access denied" : "Directory offline" },
                            });
                        }
                        if (reads.length === 5) await resume.promise;
                    }
                    const items = Array.from({ length: 10 }, (_, index) => {
                        const record = (number - 1) * 10 + index + 1;
                        const common = {
                            id: `365bb738-6efb-435d-a782-${String(record).padStart(12, "0")}`,
                            email: `review${record}@example.test`,
                            role: "EDITOR",
                            createdAt: workspace.createdAt,
                        };
                        return invitations
                            ? { ...common, status: "PENDING", expiresAt: "2099-01-01T00:00:00Z" }
                            : {
                                  ...common,
                                  displayName: `Reviewer ${record}`,
                                  isMember: true,
                                  disabled: false,
                                  systemAdmin: false,
                                  membershipRevision: 1,
                              };
                    });
                    return route.fulfill({ json: { items, page: number, size: 10, total: 21, totalPages: 3 } });
                },
            );
            await page.goto("/workspaces?tab=members");
            const title = invitations ? (zh ? "邀请" : "Invitations") : zh ? "成员" : "Members";
            if (invitations) await page.getByRole("tab", { name: title, exact: true }).click();
            const table = page.getByRole("table", { name: title, exact: true });
            const search = page.getByRole("searchbox", {
                name: invitations ? (zh ? "搜索邮箱" : "Search email") : zh ? "搜索用户" : "Search users",
            });
            await search.fill("review");
            const directory = page.locator(".vq-data-table").filter({ has: table });
            const pages = directory.locator(".vq-page");
            await expect(pages).toHaveText(["1", "2", "3"]);
            await pages.nth(1).press("Enter");
            const row = table.getByRole("row").filter({ hasText: "review11@example.test" });
            const action = row.getByRole("button", {
                name: invitations ? (zh ? "吊销邀请" : "Revoke invitation") : zh ? "编辑成员关系" : "Edit membership",
            });
            const invite = page.getByRole("button", { name: zh ? "邀请成员" : "Invite a member", exact: true });
            await expect(action).toBeEnabled();
            const columns = await table.getByRole("columnheader").count();
            const retry = page.getByRole("button", {
                name: invitations ? (zh ? "重试邀请列表" : "Retry invitations") : zh ? "重试成员列表" : "Retry members",
            });
            try {
                await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
                await expect(retry).toBeVisible();
                await expect(action).toHaveCount(0);
                await expect(table.getByRole("columnheader")).toHaveCount(columns);
                if (!invitations) {
                    await expect(row).toBeVisible();
                    await expect(pages.nth(1)).toHaveAttribute("aria-current", "page");
                } else {
                    await expect(row).toHaveCount(0);
                    await expect(pages).toHaveText(["1"]);
                }
                await retry.press("Enter");
                await expect(search).toBeFocused();
                const state = table.getByRole("cell").filter({ has: retry });
                await expect(state).toHaveAttribute("colspan", String(columns));
                await expect(table).not.toContainText("review11@example.test");
                await expect(table.getByRole("columnheader")).toHaveCount(columns);
                await expect(state.getByRole("alert")).toBeVisible();
                await expect(state).toHaveCSS("height", "48px");
                await expect(pages).toHaveText(["1"]);
                await expect(directory.locator(".vq-data-table-count")).toContainText(zh ? "共 0 条" : "of 0 entries");
                if (invitations) await expect(invite).toBeDisabled();
                await retry.press("Enter");
                await expect(search).toBeFocused();
                await expect(state.getByRole("alert")).toContainText("Directory offline");
                await expect(row).toHaveCount(0);
                await expect(pages).toHaveText(["1"]);
                if (invitations) await expect(invite).toBeDisabled();
                await retry.press("Enter");
                await expect(search).toBeFocused();
                await expect(table.getByRole("status")).toBeVisible();
                await expect(table.getByRole("cell")).toHaveCSS("height", "48px");
                if (invitations) await expect(invite).toBeDisabled();
            } finally {
                resume.resolve();
            }
            await expect(action).toBeEnabled();
            if (invitations) await expect(invite).toBeEnabled();
            await expect(pages.nth(1)).toHaveAttribute("aria-current", "page");
            await expect(search).toBeFocused();
            await expect(search).toHaveValue("review");
            expect(reads).toEqual(Array(5).fill(reads[0]));
            expect(new URLSearchParams(reads[0]).get("q")).toBe("review");
            expect(writes).toEqual([]);
        });
    }
}

/**
 * The file history drawer has no search field. On retry the surviving table, or the originating
 * catalog's search input, must retain focus even while its error row is replaced by a spinner.
 */
for (const locale of ["en", "zh"] as const) {
    const zh = locale === "zh";
    test(`attachment catalog and version history keep an error row and focus on retry (${locale})`, async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), zh ? "dark" : "light");
        await consoleFixture(page, locale);
        const root = `/api/v1/workspaces/${workspace.id}/attachment-library`;
        const record = {
            id: randomUUID(),
            name: "review.txt",
            source: "LIBRARY",
            type: "text",
            uploader: user.displayName,
            version: 11,
            references: 1,
            createdAt: workspace.createdAt,
            sizeBytes: 5,
        };
        const catalog = zh ? "附件管理" : "Attachment library";
        const history = zh ? "版本历史" : "Version history";
        const search = page.getByRole("searchbox", { name: zh ? "搜索文件名" : "Search filenames" });
        const trigger = page.getByRole("button", { name: history, exact: true });
        const sheet = page.getByRole("dialog", { name: history, exact: true });
        const writes: string[] = [];
        const cases = [
            { title: catalog, endpoint: root, items: [record], total: 1 },
            {
                title: history,
                endpoint: root + "/" + record.id + "/versions",
                items: [{ ...record, version: 1 }],
                total: 11,
            },
        ];
        for (const { title, endpoint, items, total } of cases) {
            const reads: string[] = [];
            const gate = Promise.withResolvers<void>();
            const versions = title === history;
            await page.route(
                (url) => url.pathname === endpoint,
                async (route) => {
                    const request = route.request();
                    if (request.method() !== "GET") {
                        writes.push(request.method());
                        return route.abort();
                    }
                    const url = new URL(request.url());
                    const number = Number(url.searchParams.get("page"));
                    const target = versions ? number === 2 : url.searchParams.get("q") === "review";
                    if (target) {
                        reads.push(url.search);
                        if (reads.length === 2) return route.fulfill({ status: 503, json: { message: "Unavailable" } });
                        if (reads.length === 3) await gate.promise;
                    }
                    const rows =
                        versions && number === 1
                            ? Array.from({ length: 10 }, (_, i) => ({ ...record, id: randomUUID(), version: 11 - i }))
                            : items;
                    return route.fulfill({
                        json: { items: rows, page: number, size: 10, total, totalPages: Math.ceil(total / 10) },
                    });
                },
            );
            const table = page.getByRole("table", { name: title, exact: true });
            const wrapper = page.locator(".vq-data-table").filter({ has: table });
            if (versions) {
                await trigger.press("Enter");
                await expect(sheet).toBeVisible();
                await expect(sheet).toHaveCSS("width", "425px");
                await wrapper.locator(".vq-page").nth(1).press("Enter");
            } else {
                await page.goto("/workspaces?tab=attachments");
                await search.fill("review");
            }
            await expect.poll(() => reads.length).toBe(1);
            await expect(table.getByRole("cell", { name: versions ? "V1" : "V11", exact: true })).toBeVisible();
            const columns = await table.getByRole("columnheader").count();
            const retry = page.getByRole("button", { name: zh ? "重试" : "Retry", exact: true });
            const state = table.getByRole("cell");
            const target = versions ? wrapper.locator(".table-scroll") : search;
            try {
                await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
                await expect(retry).toBeVisible();
                await expect(table.getByRole("columnheader")).toHaveCount(columns);
                await expect(state).toHaveAttribute("colspan", String(columns));
                await expect(state).toHaveCSS("height", "48px");
                await expect(state.getByRole("alert")).toContainText(
                    zh ? "无法加载附件信息" : "Could not load attachments",
                );
                await expect(wrapper.locator(".vq-page")).toHaveText(["1"]);
                await retry.press("Enter");
                await expect(target).toBeFocused();
                await expect(state.getByRole("status")).toBeVisible();
                await expect(state).toHaveCSS("height", "48px");
            } finally {
                gate.resolve();
            }
            await expect(table.getByRole("cell", { name: versions ? "V1" : "V11", exact: true })).toBeVisible();
            await expect(target).toBeFocused();
            expect(reads).toEqual(Array(3).fill(reads[0]));
            if (versions) {
                await expect(wrapper.locator(".vq-page").nth(1)).toHaveAttribute("aria-current", "page");
                await page.keyboard.press("Escape");
                await expect(trigger).toBeFocused();
            }
        }
        expect(writes).toEqual([]);
    });
}

/**
 * A revoked read grant must remove old version actions but keep the identity form, table headings
 * and requested page. A retry can only repeat the metadata read and must focus its own search.
 */
for (const locale of ["en", "zh"] as const) {
    const zh = locale === "zh";
    for (const type of ["auth-adapters", "credentials"] as const) {
        const credential = type === "credentials";
        test(`workspace ${type} keep version headers through denied refresh (${locale})`, async ({ page }) => {
            await page.setViewportSize({ width: 1280, height: 800 });
            await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), zh ? "dark" : "light");
            await consoleFixture(page, locale);
            const reads: string[] = [];
            const writes: string[] = [];
            const gate = Promise.withResolvers<void>();
            await page.route(
                (url) => url.pathname === `/api/v1/workspaces/${workspace.id}/${type}`,
                async (route) => {
                    const request = route.request();
                    if (request.method() !== "GET") {
                        writes.push(request.method());
                        return route.abort();
                    }
                    const url = new URL(request.url());
                    const number = Number(url.searchParams.get("page"));
                    if (number === 2) {
                        reads.push(url.search);
                        if (reads.length === 2) return route.fulfill({ status: 403, json: { message: "Denied" } });
                        if (reads.length === 3) await gate.promise;
                    }
                    const items = Array.from({ length: 10 }, (_, index) => {
                        const row = (number - 1) * 10 + index + 1;
                        const key = `reader-${row}`;
                        const versionId = `365bb738-6efb-435d-a782-${String(row).padStart(12, "0")}`;
                        const common = { versionId, createdAt: workspace.createdAt, revoked: false };
                        return credential
                            ? { ...common, secretRef: key, allowedIdentityIds: [workspace.id] }
                            : {
                                  ...common,
                                  configuration: {
                                      kind: "HTTP_BEARER",
                                      identityPath: "/" + key,
                                      identityPointer: "/id",
                                  },
                              };
                    });
                    return route.fulfill({ json: { items, page: number, size: 10, total: 20, totalPages: 2 } });
                },
            );
            await page.goto("/workspaces?tab=auth-credentials");
            if (credential) await page.getByRole("tab", { name: zh ? "凭证固定版本" : "Credential versions" }).click();
            const search = page.getByRole("searchbox", {
                name: credential
                    ? zh
                        ? "搜索凭证版本"
                        : "Search credential versions"
                    : zh
                      ? "搜索适配器版本"
                      : "Search adapter versions",
            });
            const collection = page.locator(".vq-data-table").filter({ has: search });
            const table = collection.getByRole("table");
            const columns = credential ? 6 : 7;
            const pages = collection.locator(".vq-page");
            const row = table.getByRole("row").filter({ hasText: "reader-11" });
            await search.fill("reader");
            await expect(pages).toHaveText(["1", "2"]);
            await pages.nth(1).press("Enter");
            await expect(row.getByRole("button").last()).toBeEnabled();
            try {
                await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
                const retry = collection.getByRole("button", { name: zh ? "重试" : "Retry", exact: true });
                await expect(retry).toBeVisible();
                await expect(row).toHaveCount(0);
                await expect(table.getByRole("columnheader")).toHaveCount(columns);
                const state = table.getByRole("cell");
                await expect(state).toHaveCSS("height", "48px");
                await expect(state).toHaveAttribute("colspan", String(columns));
                await expect(pages).toHaveText(["1"]);
                await retry.press("Enter");
                await expect(search).toBeFocused();
                await expect(state).toHaveCSS("height", "48px");
                await expect(retry).toHaveCount(0);
                gate.resolve();
                await expect(row).toBeVisible();
                await expect(search).toBeFocused();
                await expect(search).toHaveValue("reader");
                await expect(pages.last()).toHaveAttribute("aria-current", "page");
                expect(reads).toHaveLength(3);
                expect(new URLSearchParams(reads[0]).get("q")).toBe("reader");
                expect(new Set(reads).size).toBe(1);
                expect(writes).toEqual([]);
            } finally {
                gate.resolve();
            }
        });
    }
}

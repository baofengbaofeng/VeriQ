import { createWorkspace } from "../support/control-session";
/**
 * Verify cross-page search and scope reset of console tables through a real workspace; invitations are created
 * by the server and the report empty state comes from the actual run-list endpoint.
 */
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test, editorScope } from "../support/editor-fixture";
import { chooseWorkspace } from "../support/console-controls";
import { installed } from "../support/install-console";
import { consoleFixture, membership, workspace } from "../support/mock-console";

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
    await expect(page.getByRole("button", { name: "Copy Workspace ID" })).toBeFocused();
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

/**
 * Verify cross-page search and scope reset of console tables through a real workspace; invitations are created
 * by the server and the report empty state comes from the actual run-list endpoint.
 */
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test, editorScope } from "../support/editor-fixture";
import { chooseWorkspace } from "../support/console-controls";
import { installed } from "../support/install-console";
import { consoleFixture } from "../support/mock-console";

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
    const first = (await response.json()).data;
    const second = await page.request.get(invitations, { params: { page: 2, size: 25 } });
    expect(second.status()).toBe(200);
    const [older] = (await second.json()).data.items;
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
    await expect(table.getByRole("cell", { name: "No matching invitations", exact: true })).toHaveAttribute(
        "colspan",
        "8",
    );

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
    await expect(table.getByRole("cell", { name: "No matching invitations", exact: true })).toBeVisible();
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
    await expect(table.getByRole("cell", { name: "No matching users", exact: true })).toBeVisible();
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
    const response = await page.request.post("/api/v1/workspaces", {
        headers,
        data: { key: `report-search-${randomUUID()}`, name: "Second report search scope" },
    });
    expect(response.status()).toBe(201);
    const otherId: string = (await response.json()).data.id;
    await page.goto("/reports");
    await chooseWorkspace(page, workspaceId);
    const search = page.getByRole("searchbox", { name: "Search run history" });
    await expect(search).toBeVisible();
    await search.fill("completed");
    await expect(page.getByText("No matching runs", { exact: true })).toBeVisible();
    await chooseWorkspace(page, otherId);
    await expect(search).toHaveValue("");
    await expect(page.getByText("No runs in this Workspace", { exact: true })).toBeVisible();
});

/**
 * The table empty-state regression uses the real workspace and filter results, then reads browser-computed
 * text boundaries and available list width, covering the normal page entry.
 */
import { randomUUID } from "node:crypto";
import { expect, test as browserTest, type Locator, type Page } from "../../support/interactive-test";
import { acknowledgeOperation, editorScope } from "../support/editor-fixture";
import { chooseWorkspace } from "../support/console-controls";
import { installed } from "../support/install-console";
import { tableDownload } from "../support/table-download";

const test = browserTest.extend<{ workspaceId: string }>({
    workspaceId: [
        async ({ page }, use) => {
            await installed(page);
            const { workspaceId } = await editorScope(page, `table-empty-${randomUUID()}`);
            await use(workspaceId);
        },
        { auto: true },
    ],
});

/**
 * After loading their normal routes, select a new space with the real workspace directory, avoiding reuse
 * of an administrator's temporary preference or a list scope left by the previous case.
 */
async function openEmptyWorkspace(page: Page, path: string, workspaceId: string) {
    await page.goto(path);
    await chooseWorkspace(page, workspaceId);
}

/**
 * Check real headers, cross-column cells, and text coordinates, ruling out hints outside the table or a
 * layout that fills the row background yet leaves the text left-aligned.
 */
async function expectEmptyTable(message: Locator) {
    await expect(message).toBeVisible();
    const layout = await message.evaluate((element) => {
        const table = element.closest("table");
        const header = table?.tHead?.rows[0];
        if (!(element instanceof HTMLTableCellElement) || !element.closest("tbody") || !table || !header) {
            throw new Error("Empty message must be a cell below the table header");
        }
        const range = document.createRange();
        range.selectNodeContents(element);
        const text = range.getBoundingClientRect();
        const bounds = table.getBoundingClientRect();
        const headerBounds = header.getBoundingClientRect();
        return {
            columns: header.cells.length,
            spans: element.colSpan,
            headerHeight: headerBounds.height,
            below: text.top >= headerBounds.bottom,
            offset: Math.abs(text.left + text.width / 2 - (bounds.left + bounds.width / 2)),
        };
    });
    expect(layout.columns).toBeGreaterThan(0);
    expect(layout.spans).toBe(layout.columns);
    expect(layout.headerHeight).toBeGreaterThan(0);
    expect(layout.below).toBe(true);
    expect(layout.offset).toBeLessThanOrEqual(1);
    await expect(message).toHaveCSS("text-align", "center");
}

test("empty resource table centers its message", async ({ page, workspaceId }) => {
    await openEmptyWorkspace(page, "/resources/datasets", workspaceId);
    await expectEmptyTable(page.getByRole("cell", { name: "No data", exact: true }));
});

test("empty system users table centers its filtered result", async ({ page }) => {
    await page.goto("/admin/users");
    const search = page.getByLabel("Search email or display name");
    await search.fill(`no-user-${randomUUID()}`);
    await search.press("Enter");
    await expectEmptyTable(page.getByRole("cell", { name: "No data", exact: true }));
});

test("employee exports bind the downloaded rows to the selected directory", async ({ page, workspaceId }) => {
    const email = "browser-admin@example.com";
    const scopes: string[] = [];
    for (const members of [false, true]) {
        if (members) await openEmptyWorkspace(page, "/workspaces?tab=members", workspaceId);
        else await page.goto("/admin/users");
        const search = members
            ? page.getByPlaceholder("Search users")
            : page.getByLabel("Search email or display name");
        const table = page.locator(".vq-data-table").filter({ has: search });
        const read = (download: boolean) =>
            page.waitForResponse((response) => {
                const { pathname, searchParams } = new URL(response.url());
                return (
                    pathname === "/api/v1/admin/users" &&
                    searchParams.get("q") === email &&
                    searchParams.get("export") === (download ? "true" : null)
                );
            });
        const listed = read(false);
        await search.fill(email);
        if (!members) await search.press("Enter");
        const view = await (await listed).json();
        expect(view.total).toBe(1);
        expect(view.exportPageDigests).toBeUndefined();
        await expect(table.getByRole("row").filter({ hasText: email })).toHaveCount(1);
        const result = read(true);
        const pending = page.waitForEvent("download");
        await table.getByRole("button", { name: "Download", exact: true }).click();
        const response = await result;
        expect(response.status()).toBe(200);
        expect(new URL(response.url()).searchParams.get("workspaceId")).toBe(members ? workspaceId : null);
        const batch = await response.json();
        expect(batch).toMatchObject({ page: 1, size: 100, total: 1, totalPages: 1 });
        expect(batch.exportPageDigests).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
        expect(batch.exportScope).toMatch(/^[0-9a-f]{64}$/);
        scopes.push(batch.exportScope);
        const file = await pending;
        const rows = await tableDownload(page, file);
        expect(rows).toHaveLength(2);
        expect(rows[1][1]).toBe(email);
        if (members) expect(rows[1][0]).toBe(view.items[0].id);
        await file.delete();
    }
    expect(scopes[0]).not.toBe(scopes[1]);
});

test("create users with the selected platform role and reset the default on reopen", async ({ page, workspaceId }) => {
    await page.goto("/admin/users");
    for (const administrator of [true, false]) {
        const email = `role-${randomUUID()}@example.com`;
        await page.getByRole("button", { name: "Create user", exact: true }).click();
        const form = page.getByRole("dialog", { name: "Create user" });
        const role = form.getByRole("combobox", { name: "Platform role", exact: true });
        await expect(role).toHaveText(/Standard user/);
        if (administrator) {
            await role.click();
            await expect(page.getByRole("option")).toHaveText(["Standard user", "System administrator"]);
            await page.getByRole("option", { name: "System administrator", exact: true }).click();
        }
        await form.getByRole("textbox", { name: "Email", exact: true }).fill(email);
        await form.getByRole("textbox", { name: "Display name", exact: true }).fill("Role acceptance");
        await form.getByLabel("Initial password (at least 12 characters)").fill("Browser role password 123!");
        const created = page.waitForResponse(
            (response) => response.url().endsWith("/api/v1/admin/users") && response.request().method() === "POST",
        );
        await form.getByRole("button", { name: "Create user", exact: true }).click();
        const response = await created;
        expect(response.status()).toBe(201);
        expect(response.request().postDataJSON().systemAdmin).toBe(administrator);
        expect((await response.json()).systemAdmin).toBe(administrator);
        await acknowledgeOperation(page, "User created");
        const directory = await page.request.get("/api/v1/admin/users", { params: { q: email, workspaceId } });
        expect((await directory.json()).items).toEqual([
            expect.objectContaining({ email, systemAdmin: administrator, isMember: false }),
        ]);
    }
});

test("system user roles and permissions accept independent multiple selections", async ({ page }) => {
    await page.goto("/admin/users");
    const table = page.getByRole("table", { name: "All users" });
    await expect(table.getByRole("cell", { name: "System administrator", exact: true }).first()).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Users per page" })).toContainText("10");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("menuitem", { name: "Role", exact: true }).hover();
    await page.getByRole("menuitemcheckbox", { name: "System administrator", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Standard user", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("menuitem", { name: "Permission", exact: true }).hover();
    await page.getByRole("menuitemcheckbox", { name: "System administrators", exact: true }).click();
    const requested = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
            url.pathname === "/api/v1/admin/users" && url.searchParams.get("permissions") === "administrator,standard"
        );
    });
    await page.getByRole("menuitemcheckbox", { name: "Users without system administration", exact: true }).click();
    const response = await requested;
    expect(response.ok(), await response.text()).toBe(true);
    const params = new URL(response.url()).searchParams;
    expect(params.get("accountRole")).toBe("administrator,standard");
    expect(params.get("size")).toBe("10");
    expect(params.get("page")).toBe("1");
});

test("empty Workspace member user table centers its filtered result", async ({ page, workspaceId }) => {
    await openEmptyWorkspace(page, "/workspaces?tab=members", workspaceId);
    await page.getByPlaceholder("Search users").fill(`no-member-${randomUUID()}`);
    await expectEmptyTable(page.getByRole("cell", { name: "No data", exact: true }));
});

test("empty Workspace invitations table centers its message", async ({ page, workspaceId }) => {
    await openEmptyWorkspace(page, "/workspaces?tab=members", workspaceId);
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    await expectEmptyTable(page.getByRole("cell", { name: "No data", exact: true }));
});

test("empty Workspace AI provider table centers its message", async ({ page, workspaceId }) => {
    await openEmptyWorkspace(page, "/workspaces?tab=ai-providers", workspaceId);
    await expectEmptyTable(page.getByRole("cell", { name: "No data", exact: false }));
});

test("empty AI call history table centers its message", async ({ page, workspaceId }) => {
    await openEmptyWorkspace(page, "/ai/history", workspaceId);
    await expectEmptyTable(page.getByRole("cell", { name: "No data", exact: true }));
});

test("empty run history retains its table and centered message", async ({ page, workspaceId }) => {
    await openEmptyWorkspace(page, "/reports", workspaceId);
    await expectEmptyTable(page.getByRole("cell", { name: "No data", exact: true }));
});

test("empty execution plans retain their table and centered message", async ({ page, workspaceId }) => {
    await openEmptyWorkspace(page, "/execution-plans", workspaceId);
    await expectEmptyTable(page.getByRole("cell", { name: "No data", exact: true }));
});

import { expectFailure, loginSession, currentSession, identityFixture } from "../support/control-session";
/**
 * The admin page uses real accounts, sessions, and authorized workspace data to check page replacement,
 * filter-wide visible summaries, and empty-table layout, without forging server cursors.
 */
import { randomUUID } from "node:crypto";
import { tableDownload } from "../support/table-download";
import { expect, type Locator, type Page } from "@playwright/test";
import { test, acknowledgeOperation, editorScope } from "../support/editor-fixture";
import { acknowledgeBrowserAudit } from "../support/browser-audit";
import { chooseLanguage, expectDirectoryColumns, setConsoleTheme } from "../support/console-controls";
import { installed } from "../support/install-console";

/**
 * Set the page size through the shared dropdown's accessible options; later cases verify the new setting with
 * real list responses and visible results.
 */
async function choosePageSize(page: Page, label: string, size: string) {
    await page.getByRole("combobox", { name: label, exact: true }).click();
    await page.getByRole("option", { name: size, exact: true }).click();
}

const fixtureAdmin = { email: "browser-admin@example.com", password: "Browser password 123!" };

/**
 * Measure the password form through the normal account route, providing only synthetic account read
 * responses; no password-change request is sent and no real account is written.
 */
test("password editing stays inside a centered modal on both viewport sizes", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const user = {
        id: randomUUID(),
        email: `password-layout-${randomUUID()}@example.test`,
        displayName: "Password layout account",
        createdAt: "2026-01-01T00:00:00Z",
        systemAdmin: false,
        disabled: false,
    };
    await page.route("**/api/v1/**", async (route) => {
        expect(route.request().method()).toBe("GET");
        const { pathname } = new URL(route.request().url());
        const empty = { items: [], page: 1, size: 25, total: 0, totalPages: 0 };
        const response: Record<string, unknown> = {
            "/api/v1/setup": { initialized: true },
            "/api/v1/me": identityFixture(user),
        };
        await route.fulfill({ json: response[pathname] ?? empty });
    });
    await acknowledgeBrowserAudit(page);
    await page.goto("/account");
    await page.getByRole("button", { name: "Change password", exact: true }).click();
    const current = page.locator('input[name="currentPassword"]');
    const next = page.locator('input[name="newPassword"]');
    const submit = page.getByRole("button", { name: "Change password and sign out", exact: true });
    await expect(current).toHaveAttribute("autocomplete", "current-password");
    await expect(next).toHaveAttribute("autocomplete", "new-password");
    await expect(current).toHaveAccessibleName("Current password");
    await expect(next).toHaveAccessibleName("New password (at least 12 characters)");
    await expect(current).toHaveAccessibleDescription("Enter the password you currently use to sign in.");
    await expect(next).toHaveAccessibleDescription(/12 characters/);
    const positions = async () => {
        const [currentBox, nextBox, submitBox] = await Promise.all([
            current.boundingBox(),
            next.boundingBox(),
            submit.boundingBox(),
        ]);
        if (!currentBox || !nextBox || !submitBox) throw new Error("Expected visible password form controls");
        return { currentBox, nextBox, submitBox };
    };
    for (const theme of ["light", "dark"] as const) {
        await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
        const { currentBox, nextBox, submitBox } = await positions();
        const dialogBounds = await page.getByRole("dialog", { name: "Change password", exact: true }).boundingBox();
        if (!dialogBounds) throw new Error("Expected password dialog bounds");
        for (const box of [currentBox, nextBox]) {
            const left = box.x - dialogBounds.x;
            const right = dialogBounds.x + dialogBounds.width - box.x - box.width;
            expect(left).toBeGreaterThan(0);
            expect(left).toBeCloseTo(right, 1);
        }
        expect(nextBox.width).toBe(currentBox.width);
        expect(nextBox.y).toBeGreaterThan(currentBox.y + currentBox.height);
        expect(submitBox.y).toBeGreaterThan(nextBox.y + nextBox.height);
        const dialog = await page.getByRole("dialog", { name: "Change password", exact: true }).boundingBox();
        if (!dialog) throw new Error("Expected password dialog bounds");
        for (const box of [currentBox, nextBox, submitBox]) {
            expect(box.x).toBeGreaterThanOrEqual(dialog.x);
            expect(box.x + box.width).toBeLessThanOrEqual(dialog.x + dialog.width);
        }
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    const { currentBox, nextBox, submitBox } = await positions();
    const narrowDialog = await page.getByRole("dialog", { name: "Change password", exact: true }).boundingBox();
    if (!narrowDialog) throw new Error("Expected narrow password dialog bounds");
    for (const box of [currentBox, nextBox]) {
        expect(box.x - narrowDialog.x).toBeCloseTo(narrowDialog.x + narrowDialog.width - box.x - box.width, 1);
    }
    expect(nextBox.y).toBeGreaterThan(currentBox.y + currentBox.height);
    expect(submitBox.y).toBeGreaterThan(nextBox.y + nextBox.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
});

/**
 * The create action opens a centralized modal from the user directory and preserves input when the real
 * service rejects a duplicate email, so an administrator can correct it and resubmit directly.
 * Both successful saves and every permission change verify the server read-back, then check the user-visible
 * result notice and focus restoration.
 */
test("user creation and changes are acknowledged from the directory", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installed(page);
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill(fixtureAdmin.email);
    await page.getByLabel("Password").fill(fixtureAdmin.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Personal information", exact: true })).toBeVisible();
    const { headers } = await currentSession(page.request);
    const displayName = `Directory user ${randomUUID()}`;
    const email = `user-drawer-${randomUUID()}@example.test`;
    const duplicate = `duplicate-${randomUUID()}@example.test`;
    const password = "Synthetic drawer password 123!";
    const existing = await page.request.post("/api/v1/admin/users", {
        headers,
        data: { email: duplicate, displayName: "Existing account", password, systemAdmin: false },
    });
    expect(existing.status()).toBe(201);
    await page.goto("/admin/users");
    const table = page.getByRole("table", { name: "All users", exact: true });
    await expect(table).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "User", exact: true })).toHaveCSS("font-size", "12px");
    const filters = page.getByRole("form", { name: "User list filters" });
    await expect(filters.getByRole("searchbox", { name: "Search email or display name" })).toHaveAttribute(
        "placeholder",
        "Search email or display name",
    );
    await expect(filters.getByRole("button", { name: /^Help for/ })).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Email", exact: true })).toHaveCount(0);
    const create = page.getByRole("button", { name: "Create user", exact: true });
    await create.click();
    const drawer = page.getByRole("dialog", { name: "Create user", exact: true });
    await expect(drawer).toHaveCSS("width", "400px");
    await expect(drawer).toHaveCSS("border-radius", "16px");
    const emailField = drawer.getByRole("textbox", { name: "Email", exact: true });
    await emailField.fill(duplicate);
    await drawer.getByRole("textbox", { name: "Display name", exact: true }).fill(displayName);
    await drawer.getByLabel("Initial password (at least 12 characters)").fill(password);
    const submit = drawer.getByRole("button", { name: "Create user", exact: true });
    const conflict = page.waitForResponse(
        (response) => response.request().method() === "POST" && response.url().endsWith("/api/v1/admin/users"),
    );
    await submit.click();
    const conflictResponse = await conflict;
    await expectFailure(conflictResponse, 409, "STATE_CONFLICT");
    await acknowledgeOperation(page, "Request conflicts with existing data", "failed");
    await expect(emailField).toHaveValue(duplicate);
    await emailField.fill(email);
    await submit.click();
    await acknowledgeOperation(page, "User created");
    await expect(drawer).toHaveCount(0);
    await expect(create).toBeFocused();

    /**
     * The same email is always located through a real directory query; continue operating on that row after
     * each write, confirming that the switches are driven by the re-read state.
     */
    const search = page.getByLabel("Search email or display name");
    await search.fill(email);
    await search.press("Enter");
    const row = table.getByRole("row", { name: new RegExp(displayName) });
    const enabled = row.getByRole("switch", { name: `Enabled for ${displayName}` });
    const admin = row.getByRole("switch", { name: `Administrator permission for ${displayName}` });
    await enabled.click();
    await page
        .getByRole("dialog", { name: "Disable user", exact: true })
        .getByRole("button", { name: "Confirm" })
        .click();
    await acknowledgeOperation(page, "User disabled");
    await expect(enabled).not.toBeChecked();
    await expect(row.getByRole("button", { name: "Reset link", exact: true })).toBeDisabled();
    await enabled.click();
    await page
        .getByRole("dialog", { name: "Enable user", exact: true })
        .getByRole("button", { name: "Confirm" })
        .click();
    await acknowledgeOperation(page, "User enabled");
    await expect(enabled).toBeChecked();
    await expect(row.getByRole("button", { name: "Reset link", exact: true })).toBeEnabled();
    await admin.click();
    await page
        .getByRole("dialog", { name: "Grant administrator permission", exact: true })
        .getByRole("button", { name: "Confirm" })
        .click();
    await acknowledgeOperation(page, "System administrator permission granted");
    await expect(admin).toBeChecked();
    await admin.click();
    await page
        .getByRole("dialog", { name: "Remove administrator permission", exact: true })
        .getByRole("button", { name: "Confirm" })
        .click();
    await acknowledgeOperation(page, "System administrator permission removed");
    await expect(admin).not.toBeChecked();

    /**
     * Switch to the dark theme and constrain the table container, then read its column widths, ensuring that long names
     * and the action column expand only within the directory scroll area, with no horizontal page scroll.
     */
    await setConsoleTheme(page, true);
    await chooseLanguage(page, "zh");
    const localizedTable = page.getByRole("table", { name: "全部用户", exact: true });
    await expect(localizedTable).toBeVisible();
    await expect(page.getByRole("button", { name: "创建用户", exact: true })).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expectDirectoryColumns(localizedTable, 1, 2);
    await localizedTable.locator("..").evaluate((element) => (element.style.maxInlineSize = "20rem"));
    await expect
        .poll(() =>
            localizedTable.evaluate((element) => {
                const scroller = element.parentElement;
                if (!scroller) return false;
                return (
                    scroller.scrollWidth > scroller.clientWidth &&
                    document.documentElement.scrollWidth === document.documentElement.clientWidth
                );
            }),
        )
        .toBe(true);
});

test("administrator filters apply to the complete result and next page replaces the rows", async ({ page }) => {
    await installed(page);
    const { headers } = await editorScope(page, `user-table-${randomUUID()}`);
    const nickname = `User filter ${randomUUID()}`;
    const accounts = [0, 1].map((index) => ({
        email: `user-table-${randomUUID()}@example.test`,
        displayName: `${nickname} ${index}`,
    }));
    for (const account of accounts) {
        const response = await page.request.post("/api/v1/admin/users", {
            headers,
            data: {
                ...account,
                password: "Page fixture password 123!",
                systemAdmin: false,
            },
        });
        expect(response.status()).toBe(201);
    }
    await page.goto("/admin/users");
    const search = page.getByLabel("Search email or display name");
    await search.fill(nickname);
    await choosePageSize(page, "Users per page", "1");
    await search.press("Enter");
    const rows = page.getByRole("table").locator("tbody tr");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(nickname);
    const user = rows.first().getByRole("cell", { name: /^User filter/ });
    await expect(user).toHaveCSS("white-space", "nowrap");
    await expect(user.locator(".vq-avatar")).toHaveCSS("border-radius", "50%");
    const currentEmail = async () => {
        const displayName = (await user.locator(".vq-admin-user-name").textContent()) ?? "";
        return accounts.find((account) => account.displayName === displayName)?.email ?? "";
    };
    const first = (await rows.first().textContent()) ?? "";
    const firstEmail = await currentEmail();
    const pages = page.getByRole("navigation", { name: "User table pagination" });
    const nextResponse = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/v1/admin/users" && url.searchParams.get("page") === "2";
    });
    await pages.getByRole("button", { name: "Next" }).click();
    expect((await nextResponse).status()).toBe(200);
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(nickname);
    await expect(rows.first()).not.toHaveText(first);
    await expect(page.getByText("Showing 2 to 2 of 2 entries", { exact: true })).toBeVisible();
    const secondEmail = await currentEmail();
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    const download = await downloading;
    const sheet = await tableDownload(page, download);
    expect(sheet[0]).toEqual(["Display name", "Email", "Access"]);
    expect(secondEmail).toBeTruthy();
    expect(firstEmail).toBeTruthy();
    expect(sheet.flat()).toContain(secondEmail);
    expect(sheet.flat()).toContain(firstEmail);
    await pages.getByRole("button", { name: "Previous" }).click();
    await expect(rows.first()).toHaveText(first);
});

test("account sessions can be searched, paginated and revoked individually", async ({ page, browser, baseURL }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    await editorScope(page, `session-table-${randomUUID()}`);
    const userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0";
    const other = await browser.newContext({ baseURL, userAgent });
    try {
        const setup = await other.request.get("/api/v1/setup");
        await loginSession(other.request, new URL(setup.url()).origin, fixtureAdmin);
        await page.goto("/account");
        const search = page.getByRole("searchbox", { name: "Search sessions" });
        const revoke = page.getByRole("button", { name: "Revoke all sessions and sign out" });
        const table = page.getByRole("table", { name: "Active sessions" });
        await expect(table).toBeVisible();
        const [searchBox, revokeBox, tableBox] = await Promise.all([
            search.locator("..").boundingBox(),
            revoke.boundingBox(),
            table.boundingBox(),
        ]);
        if (!searchBox || !revokeBox || !tableBox) throw new Error("Expected visible session controls");
        expect(Math.abs(searchBox.y + searchBox.height / 2 - (revokeBox.y + revokeBox.height / 2))).toBeLessThan(1);
        expect(searchBox.x + searchBox.width).toBeLessThan(revokeBox.x);
        expect(revokeBox.x + revokeBox.width).toBeLessThanOrEqual(tableBox.x + tableBox.width);
        await revoke.click();
        const confirmation = page.getByRole("dialog", { name: "Revoke all sessions and sign out" });
        await expect(confirmation).toBeVisible();
        await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(confirmation).toHaveCount(0);
        await choosePageSize(page, "Sessions per page", "1");
        const rows = table.locator("tbody tr");
        const pager = page.getByRole("navigation", { name: "Session table pagination" });
        await expect(rows).toHaveCount(1);
        await pager.getByRole("button", { name: "Next" }).click();
        await expect(pager.locator('[aria-current="page"]')).toHaveText("2");
        await search.fill("This session");
        await expect(rows).toHaveCount(1);
        await expect(rows.first()).toContainText("This session");
        await expect(pager.getByRole("button", { name: "Next" })).toBeDisabled();
        await expect(rows.first().getByRole("button", { name: "Revoke session", exact: true })).toHaveCount(0);
        const device = "Firefox 128.0 / Windows";
        await search.fill(device);
        const target = rows.filter({ hasText: device });
        await expect(target.locator("time")).toHaveCount(3);
        const revokeTarget = target.getByRole("button", { name: "Revoke session", exact: true });
        const revokeDialog = page.getByRole("dialog", { name: "Revoke session", exact: true });
        await revokeTarget.click();
        await expect(revokeDialog).toContainText(device);
        await revokeDialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(revokeTarget).toBeFocused();
        expect((await other.request.get("/api/v1/me")).status()).toBe(200);
        await revokeTarget.click();
        await revokeDialog.getByRole("button", { name: "Revoke session", exact: true }).click();
        await acknowledgeOperation(page, "Session revoked");
        await expect(target).toHaveCount(0);
        expect((await other.request.get("/api/v1/me")).status()).toBe(401);
        expect((await page.request.get("/api/v1/me")).status()).toBe(200);
        await search.fill("This session");
        await expect(rows.first()).toContainText("This session");
        await expect(page).toHaveURL("/account");
    } finally {
        await other.close();
    }
});

test("workspace identity tables search across pages without displaying credential values", async ({ page }) => {
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `identity-tables-${randomUUID()}`);
    const workspace = `/api/v1/workspaces/${workspaceId}`;
    for (let index = 0; index < 11; index++) {
        const adapter = await page.request.post(`${workspace}/auth-adapters`, {
            headers,
            data: { configuration: { kind: "HTTP_BEARER", identityPath: `/me${index}`, identityPointer: "/id" } },
        });
        expect(adapter.status()).toBe(201);
        const credential = await page.request.post(`${workspace}/credentials`, {
            headers,
            data: { secretRef: `sample_${index}`, allowedIdentityIds: ["reader"], value: { token: "private-fixture" } },
        });
        expect(credential.status()).toBe(201);
    }
    await page.goto(`/workspaces?tab=auth-credentials&workspaceId=${workspaceId}`);
    const adapterTable = page.getByRole("table", { name: "Authentication adapter versions" });
    await expect(adapterTable.locator("tbody tr")).toHaveCount(10);
    await choosePageSize(page, "Rows per page", "25");
    await expect(adapterTable.locator("tbody tr")).toHaveCount(11);
    await choosePageSize(page, "Rows per page", "10");
    await expect(adapterTable.locator("tbody tr")).toHaveCount(10);
    const adapterPages = page.getByRole("navigation", { name: "Adapter table pagination" });
    await adapterPages.getByRole("button", { name: "Next" }).click();
    await expect(adapterTable.locator("tbody tr")).toHaveCount(1);
    const adapterSearch = page.getByRole("searchbox", { name: "Search adapter versions" });
    await expect(adapterSearch).toHaveAttribute("placeholder", "Search adapter versions");
    await expect(page.locator(".vq-data-table-toolbar:visible .vq-field-hint")).toHaveCount(0);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(adapterTable.locator("tbody tr")).toHaveCount(10);
    await adapterSearch.fill("/me10");
    await expect(adapterTable.getByRole("cell", { name: "/me10", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Credential versions", exact: true }).click();
    const credentials = page.getByRole("table", { name: "Credential version list" });
    await expect(credentials.locator("tbody tr")).toHaveCount(10);
    await choosePageSize(page, "Rows per page", "25");
    await expect(credentials.locator("tbody tr")).toHaveCount(11);
    await choosePageSize(page, "Rows per page", "10");
    await expect(credentials.locator("tbody tr")).toHaveCount(10);
    const credentialPages = page.getByRole("navigation", { name: "Credential table pagination" });
    await credentialPages.getByRole("button", { name: "Next" }).click();
    await expect(credentials.locator("tbody tr")).toHaveCount(1);
    const credentialSearch = page.getByRole("searchbox", { name: "Search credential versions" });
    await expect(credentialSearch).toHaveAttribute("placeholder", "Search credential versions");
    await expect(page.locator(".vq-data-table-toolbar:visible .vq-field-hint")).toHaveCount(0);
    await credentialSearch.fill("sample_10");
    await expect(credentialPages.locator('[aria-current="page"]')).toHaveText("1");
    await expect(credentials.locator("tbody tr")).toHaveCount(1);
    await expect(credentials.getByRole("cell", { name: "sample_10", exact: true })).toBeVisible();
    await expect(credentials).not.toContainText("private-fixture");
    const download = page.waitForEvent("download");
    await page
        .getByRole("tabpanel", { name: "Credential versions", exact: true })
        .getByRole("button", { name: "Download", exact: true })
        .click();
    const sheet = await tableDownload(page, await download);
    expect(sheet.flat()).toContain("sample_10");
    expect(sheet.flat()).not.toContain("sample_0");
    expect(sheet.flat()).not.toContain("private-fixture");
    await credentialSearch.fill("private-fixture");
    await expect(credentials).toContainText("No data");
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(credentialSearch).toHaveValue("");
    await expect(credentials.locator("tbody tr")).toHaveCount(10);
    await page.getByRole("tab", { name: "Authentication adapters", exact: true }).click();
    await expect(adapterSearch).toHaveValue("/me10");
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(adapterSearch).toHaveValue("");
});

async function expectVersionFieldsVisible(dialog: Locator) {
    const body = dialog.locator(".vq-workspace-dialog-body");
    await expect(body.getByRole("row")).toHaveCount(5);
    const overflow = await body.evaluate((element) => element.scrollHeight - element.clientHeight);
    expect(overflow).toBe(0);
    await expect(body.getByRole("row").last()).toBeInViewport({ ratio: 1 });
}

/**
 * Compare rendered typography and section spacing with the workspace's standard confirmation dialog.
 */
test("credential version dialogs match workspace dialog typography and spacing", async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `credential-dialog-${randomUUID()}`);
    const response = await page.request.post(`/api/v1/workspaces/${workspaceId}/credentials`, {
        headers,
        data: { secretRef: "layout_example", allowedIdentityIds: ["reader"], value: { token: "synthetic-layout" } },
    });
    expect(response.status()).toBe(201);
    const { versionId } = await response.json();
    const longRef = `long_${"x".repeat(120)}`;
    const longVersion = await page.request.post(`/api/v1/workspaces/${workspaceId}/credentials`, {
        headers,
        data: {
            secretRef: longRef,
            allowedIdentityIds: Array.from({ length: 40 }, (_, i) => "layout_reader_" + i),
            value: { token: "synthetic-long-reference" },
        },
    });
    expect(longVersion.status()).toBe(201);
    const longVersionId: string = (await longVersion.json()).versionId;

    const measure = (dialog: Locator) =>
        dialog.evaluate(async (element) => {
            await Promise.all(element.getAnimations().map((animation) => animation.finished));
            const heading = element.querySelector(".vq-card-heading");
            const title = heading?.querySelector("h2");
            const firstBody = heading?.nextElementSibling;
            const actions = element.lastElementChild;
            const lastBody = actions?.previousElementSibling;
            const button = actions?.lastElementChild;
            if (!heading || !title || !firstBody || !lastBody || !button) throw new Error("Incomplete dialog layout");
            const textStyle = (node: Element) => {
                const { fontSize, lineHeight } = getComputedStyle(node);
                return { fontSize, lineHeight };
            };
            const outer = element.getBoundingClientRect();
            const action = button.getBoundingClientRect();
            return {
                frame: {
                    title: textStyle(title),
                    button: textStyle(button),
                    top: heading.getBoundingClientRect().top - outer.top,
                    headingGap: firstBody.getBoundingClientRect().top - heading.getBoundingClientRect().bottom,
                    actionGap: action.top - lastBody.getBoundingClientRect().bottom,
                    bottom: outer.bottom - action.bottom,
                },
                body: textStyle(firstBody),
                fields: Array.from(element.querySelectorAll("tbody th, tbody td, tbody code"), textStyle),
                bodyWeight: getComputedStyle(firstBody).fontWeight,
                valueWeights: Array.from(
                    element.querySelectorAll("tbody td"),
                    (value) => getComputedStyle(value).fontWeight,
                ),
            };
        });

    for (const [language, width] of [
        ["en", 1280],
        ["zh", 1280],
    ] as const) {
        await page.goto(`/workspaces?tab=basic&workspaceId=${workspaceId}`);
        if (language === "zh") await chooseLanguage(page, "zh");
        await page.setViewportSize({ width, height: 800 });
        const archiveName = /^(Archive Workspace|归档工作区)$/;
        await page.getByRole("button", { name: archiveName, exact: true }).click();
        const archive = page.getByRole("dialog", { name: archiveName });
        const reference = await measure(archive);
        await archive.getByRole("button", { name: /^(Cancel|取消)$/ }).click();

        await page.getByRole("tab", { name: /^(Authentication and credentials|认证与凭证)$/ }).click();
        await page.getByRole("tab", { name: /^(Credential versions|凭证固定版本)$/ }).click();
        const referenceLabel = language === "zh" ? "引用 Key" : "Secret ref";
        await expect(page.getByRole("textbox", { name: referenceLabel, exact: true })).toBeVisible();
        await expect(page.getByRole("columnheader", { name: referenceLabel, exact: true })).toBeVisible();
        const details = page.getByRole("button", {
            name: new RegExp(`^(Credential details for ${versionId}|查看凭证版本 ${versionId} 的详情)$`),
        });
        await details.press("Enter");
        const detailsDialog = page.getByRole("dialog", { name: /^(Credential version details|凭证版本详情)$/ });
        const summary = detailsDialog.getByRole("table");
        await expect(summary.getByRole("columnheader")).toHaveCount(0);
        await expect(detailsDialog.locator(".vq-data-table")).toHaveCSS("border-top-width", "0px");
        const labels = summary.getByRole("rowheader");
        await expect(labels).toHaveText(
            language === "zh"
                ? ["引用 Key：", "版本 ID：", "允许身份：", "状态：", "创建时间："]
                : ["Secret ref:", "Version ID:", "Allowed identities:", "Status:", "Created:"],
        );
        await expect(labels.first()).toHaveCSS("font-weight", "600");
        const values = summary.getByRole("cell");
        await expect(values).toHaveCount(5);
        await expect(values.first()).toHaveCSS("border-bottom-width", "0px");
        await expect(labels.first()).toHaveCSS("border-bottom-width", "0px");
        await expect(values.nth(0)).toHaveText("layout_example");
        await expect(values.nth(1)).toHaveText(versionId);
        await expect(values.nth(2)).toHaveText("reader");
        await expect(values.nth(3)).toHaveText(language === "zh" ? "有效" : "Active");
        await expect(values.nth(4).locator("time")).toBeVisible();
        await expect(detailsDialog.getByRole("combobox")).toHaveCount(0);
        await expect(detailsDialog.getByRole("navigation")).toHaveCount(0);
        expect(
            await summary.evaluate((table) => table.parentElement?.scrollWidth === table.parentElement?.clientWidth),
        ).toBe(true);
        const columnLayout = await summary.evaluate((table) => {
            const labels = [...table.querySelectorAll("th")];
            const metrics = (cell: Element) => {
                const range = document.createRange();
                range.selectNodeContents(cell.firstElementChild ?? cell);
                const style = getComputedStyle(cell);
                const bounds = range.getBoundingClientRect();
                return {
                    textWidth: bounds.width,
                    wraps: bounds.height > parseFloat(style.lineHeight) + 2,
                };
            };
            const labelWidth = labels[0]?.getBoundingClientRect().width ?? 0;
            const maxLabelWidth = Math.max(...labels.map((label) => metrics(label).textWidth));
            return {
                labelWidth,
                labelExtra: labelWidth - Math.max(100, maxLabelWidth),
                wrappedCells: [...table.querySelectorAll("th, td")].filter((cell) => metrics(cell).wraps).length,
            };
        });
        expect(columnLayout.wrappedCells).toBe(0);
        expect(columnLayout.labelWidth).toBeGreaterThanOrEqual(100);
        expect(columnLayout.labelExtra).toBeLessThanOrEqual(10);
        const detailLayout = await measure(detailsDialog);
        await expect(detailsDialog).toHaveCSS("width", "560px");
        await expectVersionFieldsVisible(detailsDialog);
        const versionFits = await detailsDialog
            .locator("code")
            .filter({ hasText: versionId })
            .evaluate((code) => {
                const row = code.parentElement;
                return Boolean(row && code.getBoundingClientRect().right <= row.getBoundingClientRect().right + 1);
            });
        expect(versionFits).toBe(true);
        await detailsDialog.getByRole("button", { name: /^(Close|关闭)$/ }).click();
        await expect(details).toBeFocused();

        const revoke = page
            .getByRole("row")
            .filter({ has: details })
            .getByRole("button", { name: /^(Revoke|撤销)$/ });
        await revoke.press("Enter");
        const revokeDialog = page.getByRole("dialog", { name: /^(Revoke credential version|撤销凭证版本)$/ });
        const revokeLayout = await measure(revokeDialog);
        await expect(revokeDialog).not.toContainText("layout_example");
        await expect(revokeDialog).not.toContainText(versionId);
        await expect(revokeDialog.locator("dl, code")).toHaveCount(0);
        await revokeDialog.getByRole("button", { name: /^(Cancel|取消)$/ }).click();
        await expect(revoke).toBeFocused();

        for (const layout of [detailLayout, revokeLayout]) {
            // Detail tables and confirmation prompts have different intrinsic heights.
            expect(layout.frame.title).toEqual(reference.frame.title);
            expect(layout.frame.button).toEqual(reference.frame.button);
            expect(layout.frame.top).toBeCloseTo(layout.frame.bottom, 0);
            expect(layout.frame.headingGap).toBeGreaterThan(0);
            expect(layout.frame.actionGap).toBeGreaterThan(0);
            expect(layout.body).toEqual(reference.body);
        }
        expect(detailLayout.fields.length).toBeGreaterThan(0);
        for (const field of detailLayout.fields) expect(field).toEqual(reference.body);
        expect(detailLayout.valueWeights).toEqual(Array(5).fill(reference.bodyWeight));

        await page.getByRole("combobox", { name: /^(Operation|创建或轮换)$/ }).click();
        await page.getByRole("option", { name: /^(New version|新版本)$/ }).click();
        const picker = page.getByRole("combobox", { name: referenceLabel, exact: true });
        await picker.click();
        await expect(page.getByRole("option", { name: "layout_example", exact: true })).toBeVisible();
        await picker.press("Escape");
    }
    await page.getByRole("button", { name: `查看凭证版本 ${longVersionId} 的详情`, exact: true }).press("Enter");
    const longDetails = page.getByRole("dialog", { name: "凭证版本详情", exact: true });
    const reference = longDetails.getByRole("cell").first();
    await expect(reference).toHaveText(longRef);
    const longLayout = await reference.evaluate((cell) => {
        const scroll = cell.closest(".table-scroll");
        const text = document.createRange();
        text.selectNodeContents(cell);
        return {
            overflow: scroll ? scroll.scrollWidth - scroll.clientWidth : -1,
            wraps: text.getBoundingClientRect().height > parseFloat(getComputedStyle(cell).lineHeight) + 2,
        };
    });
    expect(longLayout).toEqual({ overflow: 0, wraps: true });
    const body = longDetails.locator(".vq-workspace-dialog-body");
    const close = longDetails.getByRole("button", { name: "关闭", exact: true });
    const lastRow = body.getByRole("row").last();
    await expect(lastRow).not.toBeInViewport();
    await expect(close).toBeInViewport({ ratio: 1 });
    await lastRow.scrollIntoViewIfNeeded();
    await expect(lastRow).toBeInViewport({ ratio: 1 });
    await expect(close).toBeInViewport({ ratio: 1 });
});

/**
 * Load only requested pages of distinct references and use a server search hit to submit a real rotation.
 */
test("credential reference combobox searches and loads server batches of 100", async ({ page }) => {
    test.setTimeout(90_000);
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `credential-refs-${randomUUID()}`);
    const path = `/api/v1/workspaces/${workspaceId}/credentials`;
    const names = Array.from({ length: 101 }, (_, index) => `picker_${String(index).padStart(3, "0")}`);
    const value = { token: "synthetic-reference-fixture" };
    for (let start = 0; start < names.length; start += 10) {
        await Promise.all(
            names.slice(start, start + 10).map(async (secretRef) => {
                const result = await page.request.post(path, {
                    headers,
                    data: { secretRef, allowedIdentityIds: ["reader"], value },
                });
                expect(result.status(), await result.text()).toBe(201);
            }),
        );
    }
    const versionPath = `${path}/picker_100/versions`;
    expect(
        (await page.request.post(versionPath, { headers, data: { allowedIdentityIds: ["reader"], value } })).status(),
    ).toBe(201);

    await page.goto(`/workspaces?tab=auth-credentials&workspaceId=${workspaceId}`);
    await page.getByRole("tab", { name: "Credential versions", exact: true }).click();
    await page.getByRole("textbox", { name: "Secret ref", exact: true }).fill("unsaved_create_key");
    const operation = page.getByRole("combobox", { name: "Operation", exact: true });
    await operation.click();
    await page.getByRole("option", { name: "New version", exact: true }).click();
    const picker = page.getByRole("combobox", { name: "Secret ref", exact: true });
    await expect(picker).toHaveJSProperty("tagName", "INPUT");
    const listbox = page.getByRole("listbox").filter({ has: page.getByRole("option", { name: /^picker_/ }) });
    const pageRead = (pageNumber: number, search: string | null = null) =>
        page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
                response.request().method() === "GET" &&
                url.pathname === path &&
                url.searchParams.get("distinctRef") === "true" &&
                url.searchParams.get("size") === "100" &&
                url.searchParams.get("page") === String(pageNumber) &&
                url.searchParams.get("q") === search
            );
        });

    const first = pageRead(1);
    await picker.click();
    expect((await first).status()).toBe(200);
    await expect(listbox.getByRole("option")).toHaveCount(100);
    await expect(listbox.getByRole("option", { name: "picker_100", exact: true })).toHaveCount(1);
    const all = await page.request.get(path, { headers, params: { distinctRef: true, page: 2, size: 100 } });
    const oldest = (await all.json()).items[0].secretRef;
    await expect(listbox.getByRole("option", { name: oldest, exact: true })).toHaveCount(0);
    const next = pageRead(2);
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    expect((await next).status()).toBe(200);
    await expect(listbox.getByRole("option")).toHaveCount(101);
    await expect(listbox.getByRole("option", { name: oldest, exact: true })).toHaveCount(1);
    await page.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(listbox.getByRole("option")).toHaveCount(100);
    const searched = pageRead(1, "picker_100");
    await picker.fill("picker_100");
    expect((await searched).status()).toBe(200);
    await expect(listbox.getByRole("option")).toHaveCount(1);
    await picker.press("ArrowDown");
    await picker.press("Enter");
    await expect(picker).toHaveValue("picker_100");

    await operation.click();
    await page.getByRole("option", { name: "Create reference", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Secret ref", exact: true })).toHaveValue("unsaved_create_key");
    await operation.click();
    await page.getByRole("option", { name: "New version", exact: true }).click();
    await expect(picker).toHaveValue("picker_100");
    await page.getByLabel("Allowed identities").fill("reader");
    await page.getByLabel("Bearer token").fill("synthetic-rotation");
    const write = page.waitForResponse(
        (response) => new URL(response.url()).pathname === versionPath && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Save credential version", exact: true }).click();
    expect((await write).status()).toBe(201);
    await acknowledgeOperation(page, "Credential saved:");
});

/**
 * Switch a writable real workspace to the archived state, read both version summaries and details through
 * existing admin permissions, and confirm that only read entries remain after archiving.
 */
test("archived workspace shows authentication and credential versions read-only", async ({ page }) => {
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `identity-archive-${randomUUID()}`);
    const base = `/api/v1/workspaces/${workspaceId}`;
    const configuration = {
        kind: "HTTP_SESSION",
        identityPath: "/identity-archive",
        identityPointer: "/id",
        loginPath: "/archive-test-login",
    };
    const adapter = await page.request.post(`${base}/auth-adapters`, { headers, data: { configuration } });
    expect(adapter.status()).toBe(201);
    const adapterId: string = (await adapter.json()).versionId;
    const syntheticToken = "archive-table-synthetic-test-value";
    const credential = await page.request.post(`${base}/credentials`, {
        headers,
        data: { secretRef: "archived_example", allowedIdentityIds: ["reader"], value: { token: syntheticToken } },
    });
    expect(credential.status()).toBe(201);
    const credentialId: string = (await credential.json()).versionId;

    await page.goto(`/workspaces?tab=auth-credentials&workspaceId=${workspaceId}`);
    const outerTab = page.getByRole("tab", { name: "Authentication and credentials", exact: true });
    const identity = page.getByRole("tabpanel", { name: "Authentication and credentials", exact: true });
    async function expectActionIcon(button: Locator, title: string) {
        await expect(button).toHaveText("");
        await expect(button).not.toHaveAttribute("title", /.+/);
        await button.hover();
        await expect(page.getByRole("tooltip")).toHaveText(title);
        await page.keyboard.press("Escape");
        await page.mouse.move(0, 0);
        await expect(page.getByRole("tooltip")).toHaveCount(0);
        await expect(button.locator('svg[aria-hidden="true"]')).toBeVisible();
    }
    await expect(identity.getByRole("button", { name: "Create adapter version" })).toBeVisible();
    await expectActionIcon(identity.getByRole("button", { name: `Adapter details for ${adapterId}` }), "Details");
    const revokeAdapter = identity.getByRole("button", { name: "Revoke", exact: true });
    await expectActionIcon(revokeAdapter, "Revoke");
    await revokeAdapter.press("Enter");
    const revokeAdapterDialog = page.getByRole("dialog", { name: "Revoke adapter version" });
    await expect(revokeAdapterDialog).not.toContainText(adapterId);
    await revokeAdapterDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(revokeAdapter).toBeFocused();
    const credentialTab = identity.getByRole("tab", { name: "Credential versions", exact: true });
    await credentialTab.click();
    await expect(identity.getByRole("combobox", { name: "Operation", exact: true })).toBeVisible();
    const kind = identity.getByRole("combobox", { name: "Credential type", exact: true });
    const token = identity.getByLabel("Bearer token");
    await expect(token).toBeVisible();
    const [kindBox, tokenBox] = await Promise.all([kind.boundingBox(), token.boundingBox()]);
    if (!kindBox || !tokenBox) throw new Error("Credential type and token must both be visible");
    expect(Math.abs(kindBox.width - tokenBox.width)).toBeLessThanOrEqual(1);
    await kind.click();
    await page.getByRole("option", { name: "HTTP_SESSION", exact: true }).click();
    await expect(token).toHaveCount(0);
    const credentialForm = identity.getByRole("tabpanel", { name: "Credential versions", exact: true });
    const username = credentialForm.getByLabel("Username");
    const password = credentialForm.getByLabel("Password");
    await expect(password).toBeVisible();
    const [sessionKind, usernameBox, passwordBox] = await Promise.all([
        kind.boundingBox(),
        username.boundingBox(),
        password.boundingBox(),
    ]);
    if (!sessionKind || !usernameBox || !passwordBox) throw new Error("Expected all three session credential fields");
    expect(Math.abs(sessionKind.width - usernameBox.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(usernameBox.width - passwordBox.width)).toBeLessThanOrEqual(1);
    await expect(identity.getByRole("button", { name: "Save credential version" })).toBeVisible();
    await expectActionIcon(identity.getByRole("button", { name: `Credential details for ${credentialId}` }), "Details");
    await expectActionIcon(identity.getByRole("button", { name: "Revoke", exact: true }), "Revoke");

    await page.getByRole("tab", { name: "Basic information", exact: true }).click();
    await page.getByRole("button", { name: "Archive Workspace", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: "Archive Workspace", exact: true });
    await confirm.getByRole("button", { name: "Archive Workspace", exact: true }).click();
    await acknowledgeOperation(page, "Workspace archived");
    const rejected = await page.request.post(`${base}/auth-adapters`, { headers, data: { configuration } });
    expect(rejected.status()).toBe(409);
    expect((await rejected.json()).code).toBe("WORKSPACE_ARCHIVED");

    /**
     * Persist the actually returned version number; after archiving, observe a re-read of the same version,
     * preventing a stale cache from masking a failed query.
     */
    const read = (name: string) =>
        page.waitForResponse(
            (response) =>
                response.request().method() === "GET" && new URL(response.url()).pathname === `${base}/${name}`,
        );
    const adapterRead = read("auth-adapters");
    const credentialRead = read("credentials");
    await outerTab.click();
    await expect(identity).toContainText("Archived Workspaces are read-only.");
    const adapters = identity.getByRole("table", { name: "Authentication adapter versions" });
    await expect(adapters.getByRole("cell", { name: adapterId.slice(-12), exact: true })).toBeVisible();
    expect((await adapterRead).status()).toBe(200);
    const credentialPage = await credentialRead;
    expect(credentialPage.status()).toBe(200);
    expect(JSON.stringify(await credentialPage.json())).not.toContain(syntheticToken);
    await expect(identity.getByRole("button", { name: "Create adapter version" })).toHaveCount(0);
    await expect(identity.getByRole("button", { name: "Revoke", exact: true })).toHaveCount(0);
    await expect(identity.getByRole("navigation", { name: "Adapter table pagination" })).toBeVisible();
    await identity.getByRole("searchbox", { name: "Search adapter versions" }).fill(adapterId);
    await adapters.getByRole("button", { name: `Adapter details for ${adapterId}` }).click();
    const adapterDetails = page.getByRole("dialog", { name: "Authentication adapter details" });
    const adapterFields = adapterDetails.getByRole("table", { name: "Authentication adapter details" });
    await expectVersionFieldsVisible(adapterDetails);
    await expect(adapterFields.getByRole("rowheader")).toHaveCount(5);
    await expect(adapterFields.getByRole("columnheader")).toHaveCount(0);
    await expect(adapterFields.getByRole("rowheader", { name: "Version ID:", exact: true })).toHaveCSS(
        "font-weight",
        "600",
    );
    await expect(adapterFields.getByRole("cell", { name: adapterId, exact: true }).locator("code")).toHaveCSS(
        "white-space",
        "normal",
    );
    await expect(adapterFields.getByRole("cell", { name: "/archive-test-login", exact: true })).toHaveCSS(
        "font-weight",
        "400",
    );
    await adapterDetails.getByRole("button", { name: "Close" }).click();

    await credentialTab.click();
    const credentials = identity.getByRole("table", { name: "Credential version list" });
    await expect(credentials.getByRole("cell", { name: "archived_example", exact: true })).toBeVisible();
    await expect(identity.getByRole("combobox", { name: "Operation", exact: true })).toHaveCount(0);
    await expect(identity.getByRole("button", { name: "Save credential version" })).toHaveCount(0);
    await expect(identity.getByRole("button", { name: "Revoke", exact: true })).toHaveCount(0);
    await expect(identity.getByRole("navigation", { name: "Credential table pagination" })).toBeVisible();
    await identity.getByRole("searchbox", { name: "Search credential versions" }).fill("reader");
    await credentials.getByRole("button", { name: `Credential details for ${credentialId}` }).click();
    const credentialDetails = page.getByRole("dialog", { name: "Credential version details" });
    await expectVersionFieldsVisible(credentialDetails);
    await expect(credentialDetails).toContainText("reader");
    await expect(credentialDetails).not.toContainText(syntheticToken);
});

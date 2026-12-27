import { loginSession, currentSession as browserSession } from "../support/control-session";
// A default single worker first performs real installation on an empty database, then runs business cases
// that prepare test accounts through the API.
import { profileButton, signOut } from "../support/console-controls";
import { test, expect, type APIResponse, type Locator, type Page, type Route } from "../../support/interactive-test";
import type { PlatformComponents } from "@veriq/contracts";
import { writeFile } from "node:fs/promises";
import { holdAuthResponse } from "../support/hold-auth-response";
import { withCleanup } from "../support/case-profile-cleanup";
import { restoreTestAdmin, type TestAdminRecovery } from "../support/restore-test-admin";

// This real browser flow uses a one-time reset link; explicit screenshots continue to mask that field, so
// automatic collection records neither the token nor network responses.
test.use({ screenshot: "off", trace: "off", video: "off" });

const ownedCleanups = new Set<() => Promise<void>>();
let pendingAdminRecovery: TestAdminRecovery | undefined;

/**
 * Barrier cleanup is registered as a single awaitable promise; the normal finally and the post-timeout hook
 * reuse the same settlement and must not forward the same already-handled request twice.
 * Completed tasks unregister immediately; failures are still rethrown unchanged, never fabricating page
 * cancellation, sign-out, or role-restoration success by ignoring route errors or retrying requests.
 */
function ownCleanup(action: () => Promise<void>): () => Promise<void> {
    let completion: Promise<void> | undefined;
    const cleanup = () => {
        completion ??= action().finally(() => ownedCleanups.delete(cleanup));
        return completion;
    };
    ownedCleanups.add(cleanup);
    return cleanup;
}

/**
 * Each cleanup must get its own chance to run; earlier failures are merged with later ones through the existing
 * settler, preserving original objects, order, and primary cause without masking the body exception.
 * Here only the test's own barriers and evidence tasks are released serially; other handlers are not cleared,
 * and no real backend failure is downgraded to an ignorable result.
 */
async function settleCleanups(...actions: (() => Promise<void>)[]): Promise<void> {
    const [next, ...remaining] = actions;
    if (next) await withCleanup(next, () => settleCleanups(...remaining));
}

test.beforeEach(() => {
    ownedCleanups.clear();
    pendingAdminRecovery = undefined;
});

/**
 * Failure recovery uses a separate settlement phase of the native test-teardown hook, which body timeouts
 * cannot skip; on success the normal GUI path does not restore roles through the API.
 * First release and await the barriers owned by the current test, then restore the known target with the
 * already-created backup administrator; the framework preserves body errors, and the helper preserves recovery
 * and release errors.
 */
test.afterEach(async ({ page: _page }, testInfo) => {
    const recovery = pendingAdminRecovery;
    pendingAdminRecovery = undefined;
    await withCleanup(
        () => settleCleanups(...ownedCleanups),
        async () => {
            if (testInfo.status !== testInfo.expectedStatus && recovery) await restoreTestAdmin(recovery);
        },
    );
});

/**
 * The barrier delays only the first matching path and specified method's real local response; later requests
 * reach the backend directly. Held status, headers, and body are returned to the browser unchanged, and
 * release can be called repeatedly to cover failure cleanup paths.
 */
async function holdBackendResponse(page: Page, pathname: string, method = "GET") {
    let resolveHeld!: (response: APIResponse) => void;
    let releaseResponse!: () => void;
    let complete!: () => void;
    let captured = false;
    const held = new Promise<APIResponse>((resolve) => {
        resolveHeld = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        releaseResponse = resolve;
    });
    const done = new Promise<void>((resolve) => {
        complete = resolve;
    });
    const origin = new URL(page.url()).origin;
    const match = (url: URL) => url.origin === origin && url.pathname === pathname;
    const handler = async (route: Route) => {
        if (captured || route.request().method() !== method) {
            await route.continue();
            return;
        }
        captured = true;
        try {
            const response = await route.fetch();
            resolveHeld(response);
            await gate;
            await route.fulfill({ response });
        } finally {
            complete();
        }
    };
    await page.route(match, handler);
    return {
        held,
        release: ownCleanup(async () => {
            releaseResponse();
            if (captured) await done;
            await page.unroute(match, handler);
        }),
    };
}

/**
 * The request barrier pauses the first matching path and method's local request before the real backend handles
 * it, and on release continues sending the original content without constructing a response; repeated release
 * and finally cleanup both wait for the request to actually leave the handler, avoiding dangling routes.
 */
async function holdOutgoingRequest(page: Page, pathname = "/api/v1/logout", method = "POST") {
    let resolveHeld!: () => void;
    let releaseRequest!: () => void;
    let complete!: () => void;
    let captured = false;
    const held = new Promise<void>((resolve) => {
        resolveHeld = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        releaseRequest = resolve;
    });
    const done = new Promise<void>((resolve) => {
        complete = resolve;
    });
    const origin = new URL(page.url()).origin;
    const match = (url: URL) => url.origin === origin && url.pathname === pathname;
    const handler = async (route: Route) => {
        if (captured || route.request().method() !== method) {
            await route.continue();
            return;
        }
        captured = true;
        resolveHeld();
        try {
            await gate;
            await route.continue();
        } finally {
            complete();
        }
    };
    await page.route(match, handler);
    return {
        held,
        forward: ownCleanup(async () => {
            releaseRequest();
            if (captured) await done;
            await page.unroute(match, handler);
        }),
    };
}

async function confirmUserChange(page: Page, control: Locator, title: string) {
    await control.click();
    await page.getByRole("dialog", { name: title, exact: true }).getByRole("button", { name: "Confirm" }).click();
}

async function selectUserFilter(page: Page, label: string, option: string) {
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("menuitem", { name: label, exact: true }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: option, exact: true }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
}

test("real setup, login, account, administration and one-time reset", async ({ page, browser, baseURL }, testInfo) => {
    test.setTimeout(360_000);
    /**
     * While the result dialog is open business controls should not receive operations; the test first verifies
     * this submission's text, then closes through the real confirm button.
     */
    const acknowledge = async (name: string, message: string) => {
        const result = page.getByRole("dialog", { name, exact: true });
        await expect(result).toContainText(message);
        await result.getByRole("button", { name: "OK", exact: true }).click();
    };
    const pageSize = async (label: string, size: string) => {
        await page.getByRole("combobox", { name: label, exact: true }).click();
        await page.getByRole("option", { name: size, exact: true }).click();
    };
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Set up VeriQ" })).toBeVisible();
    const installationSecret = page.getByRole("textbox", { name: "Installation secret", exact: true });
    await page.getByRole("button", { name: "Create administrator" }).click();
    await expect(installationSecret).toBeFocused();
    await expect(installationSecret).toHaveAttribute("aria-invalid", "true");
    await installationSecret.fill("wrong-secret");
    await expect(installationSecret).not.toHaveAttribute("aria-invalid", "true");
    await page.getByRole("textbox", { name: "Administrator email", exact: true }).fill("browser-admin@example.com");
    await page.getByRole("textbox", { name: /^Display name/ }).fill("Browser Administrator");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Create administrator" }).click();
    await acknowledge("Operation failed", "Installation secret is invalid");
    await page
        .getByRole("textbox", { name: "Installation secret", exact: true })
        .fill(process.env.VERIQ_TEST_INSTALLATION_SECRET ?? "veriq-local-isolated-test-setup-only-0001");
    await page.getByRole("button", { name: "Create administrator" }).click();
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("incorrect");
    await page.getByRole("button", { name: "Sign in" }).click();
    await acknowledge("Operation failed", "Email or password is incorrect");
    await page.getByLabel("Password").fill("Browser password 123!");
    const loginNavigations: string[] = [];
    const recordLoginNavigation = (frame: import("@playwright/test").Frame) => {
        if (frame === page.mainFrame()) loginNavigations.push(new URL(frame.url()).pathname);
    };
    page.on("framenavigated", recordLoginNavigation);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toContainText("Browser Administrator");
    const sessionTable = page.getByRole("table", { name: "Active sessions" });
    await expect(sessionTable).toContainText("This session");
    expect(loginNavigations.filter((path) => path === "/account")).toHaveLength(1);
    page.off("framenavigated", recordLoginNavigation);
    if (!baseURL) throw new Error("Expected the configured VeriQ test URL");
    const origin = baseURL;
    const otherContext = await browser.newContext({ baseURL });
    await loginSession(otherContext.request, origin, {
        email: "browser-admin@example.com",
        password: "Browser password 123!",
    });
    await otherContext.close();
    await page.reload();
    await expect(sessionTable).toContainText("Other session");
    const sessionLimits = page.getByRole("combobox", { name: "Sessions per page", exact: true });
    await pageSize("Sessions per page", "1");
    await expect(sessionTable.locator("tbody tr")).toHaveCount(1);
    const sessionPages = page.getByRole("navigation", { name: "Session table pagination" });
    await sessionPages.getByRole("button", { name: "Next" }).click();
    await expect(sessionPages.locator('[aria-current="page"]')).toHaveText("2");
    await expect(sessionTable.locator("tbody tr")).toHaveCount(1);

    await page.getByRole("link", { name: "Users", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Users", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Create user", exact: true }).click();
    await page.getByRole("textbox", { name: "Email" }).fill("browser-user@example.com");
    await page.getByRole("textbox", { name: /^Display name/ }).fill("Browser User");
    await page.getByLabel("Password").fill("Initial password 123!");
    await page.getByRole("button", { name: "Create user" }).click();
    await acknowledge("Operation succeeded", "User created");
    const row = page.getByRole("row", { name: /Browser User/ });
    await expect(row).toContainText("Browser User");
    await pageSize("Users per page", "1");
    await expect(page.getByRole("table").getByRole("row")).toHaveCount(2);
    const userPages = page.getByRole("navigation", { name: "User table pagination" });
    await userPages.getByRole("button", { name: "Next" }).click();
    await expect(userPages.locator('[aria-current="page"]')).toHaveText("2");
    await expect(page.getByRole("table").getByRole("row")).toHaveCount(2);
    const userSearch = page.getByLabel("Search email or display name");
    const userFilters = page.getByRole("button", { name: "Filter", exact: true });
    await userSearch.fill("browser-user");
    await userSearch.press("Enter");
    await expect(row).toBeVisible();
    await expect(page.getByRole("row", { name: /Browser Administrator/ })).toHaveCount(0);
    await selectUserFilter(page, "Account status", "Disabled");
    await expect(page.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    await pageSize("Users per page", "25");
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(row).toBeVisible();

    const currentUserRow = page.getByRole("row", { name: /Browser Administrator/ });
    for (const control of [
        currentUserRow.getByRole("switch", { name: /^Enabled for / }),
        currentUserRow.getByRole("switch", { name: /^Administrator permission for / }),
        currentUserRow.getByRole("button", { name: "Reset link", exact: true }),
        currentUserRow.getByRole("button", { name: "Revoke sessions", exact: true }),
    ]) {
        await expect(control).toBeDisabled();
    }
    const memberAdmin = row.getByRole("switch", { name: /^Administrator permission for / });
    const memberEnabled = row.getByRole("switch", { name: /^Enabled for / });
    await confirmUserChange(page, memberAdmin, "Grant administrator permission");
    await acknowledge("Operation succeeded", "System administrator permission granted");
    await expect(memberAdmin).toBeChecked();
    await confirmUserChange(page, memberAdmin, "Remove administrator permission");
    await acknowledge("Operation succeeded", "System administrator permission removed");
    await confirmUserChange(page, memberEnabled, "Disable user");
    await acknowledge("Operation succeeded", "User disabled");
    await expect(memberEnabled).not.toBeChecked();
    await confirmUserChange(page, memberEnabled, "Enable user");
    await acknowledge("Operation succeeded", "User enabled");
    const revokeSessions = row.getByRole("button", { name: "Revoke sessions", exact: true });
    await revokeSessions.click();
    const revokePrompt = page.getByRole("dialog", { name: "Revoke sessions", exact: true });
    await expect(revokePrompt).toContainText("Browser User");
    await revokePrompt.getByRole("button", { name: "Cancel" }).click();
    await expect(revokeSessions).toBeFocused();
    await revokeSessions.press("Enter");
    await revokePrompt.getByRole("button", { name: "Revoke sessions", exact: true }).click();
    await acknowledge("Operation succeeded", "Sessions revoked");
    await expect(revokeSessions).toBeFocused();
    await row.getByRole("button", { name: "Reset link", exact: true }).click();
    let link: string;
    try {
        const dialog = page.getByRole("dialog", { name: "One-time reset link", exact: true });
        const field = dialog.getByRole("textbox", { name: "Reset link", exact: true });
        await expect(dialog.getByRole("button", { name: "Copy link", exact: true })).toBeVisible();
        link = await field.inputValue();
        await page.screenshot({ path: testInfo.outputPath("admin-users.png"), fullPage: true, mask: [field] });
        await dialog.getByRole("button", { name: "Close", exact: true }).click();
    } catch {
        // The automatic failure snapshot should not contain the copy area; screenshots and close exceptions
        // are uniformly reported in this step, avoiding exposing the input field's value.
        await page.close();
        throw new Error("Could not open, mask or dismiss the administrator reset link");
    }
    expect(link.includes("/reset/confirm#token=")).toBe(true);
    await expect(row.getByRole("button", { name: "Reset link", exact: true })).toBeFocused();
    await signOut(page);
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.goto(link);
    await expect(page.getByRole("heading", { name: "Choose a new password" })).toBeVisible();
    await page.locator('input[name="newPassword"]').fill("Changed password 123!");
    await page.getByRole("button", { name: "Update password" }).click();
    await acknowledge("Operation succeeded", "Password updated");
    await page.getByRole("link", { name: "Sign in", exact: true }).last().click();
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("browser-user@example.com");
    await page.getByLabel("Password").fill("Changed password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toContainText("Browser User");
    await expect(page.getByRole("link", { name: "Users", exact: true })).toHaveCount(0);
    await page.goto("/admin/users");
    await expect(page.getByRole("alert")).toContainText("System administrator permission");
    await page.goto("/account");
    await expect(page.getByRole("heading", { level: 1, name: "Profile", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Change password", exact: true }).click();
    await page.getByLabel("Current password").fill("Changed password 123!");
    await page.locator('input[name="newPassword"]').fill("Final password 123!");
    const passwordNavigations: string[] = [];
    const recordPasswordNavigation = (frame: import("@playwright/test").Frame) => {
        if (frame === page.mainFrame()) passwordNavigations.push(new URL(frame.url()).pathname);
    };
    page.on("framenavigated", recordPasswordNavigation);
    await page.getByRole("button", { name: "Change password and sign out" }).click();
    await acknowledge(
        "Operation succeeded",
        "Password updated. Your previous sessions have been revoked. Sign in with your new password",
    );
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    expect(passwordNavigations.filter((path) => path === "/login")).toHaveLength(1);
    page.off("framenavigated", recordPasswordNavigation);
    await page.getByRole("link", { name: "Forgot password?" }).click();
    await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("unknown@example.com");
    await page.getByRole("button", { name: "Request password reset" }).click();
    await acknowledge("Operation succeeded", "If this account is eligible");
    await page.goto(link);
    await expect(page.getByRole("heading", { name: "Choose a new password" })).toBeVisible();
    await page.locator('input[name="newPassword"]').fill("Rejected password 123!");
    await page.getByRole("button", { name: "Update password" }).click();
    await acknowledge("Operation failed", "Reset link is invalid or expired");
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("browser-user@example.com");
    await page.getByLabel("Password").fill("Final password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("button", { name: "Revoke all sessions and sign out" }).click();
    const revoke = page.getByRole("dialog", { name: "Revoke all sessions and sign out" });
    await revoke.getByRole("button", { name: "Revoke all sessions and sign out", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.goto("/reset/confirm");
    await expect(page.getByRole("alert")).toContainText("missing its token");

    /**
     * First preserve the existing installation, reset, password-change, and revocation loop, then create a
     * second real administrator to exercise changes to another administrator under a different session.
     */
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toContainText("Browser Administrator");
    await page.getByRole("link", { name: "Users", exact: true }).click();
    await page.getByRole("button", { name: "Create user", exact: true }).click();
    await page.getByRole("textbox", { name: "Email" }).fill("browser-second-admin@example.com");
    await page.getByRole("textbox", { name: /^Display name/ }).fill("Second Administrator");
    await page.getByLabel("Password").fill("Second password 123!");
    await page.getByRole("combobox", { name: "Platform role", exact: true }).click();
    await page.getByRole("option", { name: "System administrator", exact: true }).click();
    await page.getByRole("button", { name: "Create user" }).click();
    await acknowledge("Operation succeeded", "User created");
    await expect(page.getByRole("row", { name: /Second Administrator/ })).toBeVisible();
    await expect(page.getByRole("switch", { name: "Administrator permission for Second Administrator" })).toBeChecked();

    /**
     * Page size re-reads committed conditions. A filter selection applies the current search and retains page size.
     * A later unsubmitted search draft does not affect paging.
     */
    const userQueries: URL[] = [];
    const recordUsers = (request: import("@playwright/test").Request) => {
        const url = new URL(request.url());
        if (request.method() === "GET" && url.pathname === "/api/v1/admin/users") userQueries.push(url);
    };
    page.on("request", recordUsers);
    await userSearch.fill("browser-");
    await userFilters.click();
    await expect(page.getByRole("menuitem", { name: "Account status", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Permission", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    const resized = page.waitForResponse(
        (response) =>
            response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/admin/users",
    );
    await pageSize("Users per page", "1");
    expect((await resized).status()).toBe(200);
    expect(userQueries).toHaveLength(1);
    expect(userQueries[0].searchParams.get("q")).toBeNull();
    const applied = page.waitForResponse(
        (response) =>
            response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/admin/users",
    );
    await selectUserFilter(page, "Account status", "Enabled");
    expect((await applied).status()).toBe(200);
    await expect(page.getByRole("table").getByRole("row")).toHaveCount(2);
    await expect(userFilters).toBeFocused();
    expect(userQueries).toHaveLength(2);
    expect(userQueries[1].searchParams.get("page")).toBe("1");
    await userSearch.fill("unsubmitted-draft");
    expect(userQueries).toHaveLength(2);
    const more = page.waitForResponse(
        (response) =>
            response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/admin/users",
    );
    await userPages.getByRole("button", { name: "Next" }).click();
    expect((await more).status()).toBe(200);
    await expect(userPages.locator('[aria-current="page"]')).toHaveText("2");
    await expect(page.getByRole("table").getByRole("row")).toHaveCount(2);
    await expect(userPages.getByRole("button", { name: "Next" })).toBeEnabled();
    expect(userQueries).toHaveLength(3);
    expect(userQueries[2].searchParams.get("q")).toBe("browser-");
    expect(userQueries[2].searchParams.get("disabled")).toBe("false");
    expect(userQueries[2].searchParams.get("size")).toBe("1");
    expect(userQueries[2].searchParams.get("page")).toBe("2");
    page.off("request", recordUsers);
    await pageSize("Users per page", "25");
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(page.getByRole("row", { name: /Browser Administrator/ })).toBeVisible();
    await expect(userSearch).toHaveValue("");

    const { user } = await browserSession(page.request);
    pendingAdminRecovery = {
        origin,
        targetId: user.accountId,
        targetEmail: "browser-admin@example.com",
        backupEmail: "browser-second-admin@example.com",
        backupPassword: "Second password 123!",
    };
    const backupContext = await browser.newContext({ baseURL });
    try {
        const backup = await backupContext.newPage();
        await backup.goto("/login");
        await backup.getByRole("textbox", { name: "Email" }).fill("browser-second-admin@example.com");
        await backup.getByLabel("Password").fill("Second password 123!");
        await backup.getByRole("button", { name: "Sign in" }).click();
        await backup.getByRole("link", { name: "Users", exact: true }).click();
        const primaryAdmin = backup.getByRole("switch", { name: "Administrator permission for Browser Administrator" });
        await confirmUserChange(backup, primaryAdmin, "Remove administrator permission");
        const result = backup.getByRole("dialog", { name: "Operation succeeded", exact: true });
        await expect(result).toContainText("System administrator permission removed");
        await result.getByRole("button", { name: "OK", exact: true }).click();
        await page.reload();
        // A privilege change invalidates the employee's entire session generation.
        await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
        expect((await page.request.get("/api/v1/me")).status()).toBe(401);
        expect((await page.request.get("/api/v1/admin/users")).status()).toBe(401);
        await confirmUserChange(backup, primaryAdmin, "Grant administrator permission");
        await expect(result).toContainText("System administrator permission granted");
        await result.getByRole("button", { name: "OK", exact: true }).click();
        await expect(primaryAdmin).toBeChecked();
        pendingAdminRecovery = undefined;
    } finally {
        await backupContext.close();
    }
    // Restoring the role must not revive cookies issued to the old generation.
    expect((await page.request.get("/api/v1/me")).status()).toBe(401);
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("browser-user@example.com");
    await page.getByLabel("Password").fill("Final password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toContainText("Browser User");

    /**
     * The first-screen session request injects a network fault only once, verifying retry accesses the real
     * backend; then delay the old account's list response, confirming that switching identity cancels the old load.
     */
    await page.getByRole("link", { name: "Workspace settings", exact: true }).click();
    await page.route(
        (url) =>
            url.origin === origin &&
            url.pathname === "/api/v1/account/sessions" &&
            url.searchParams.get("page") === "1" &&
            url.searchParams.get("size") === "10",
        (route) => (route.request().method() === "GET" ? route.abort("failed") : route.continue()),
        { times: 1 },
    );
    await page.getByRole("button", { name: "Browser User", exact: true }).click();
    await page.getByRole("menuitem", { name: "Account settings", exact: true }).click();
    await expect(page.getByRole("button", { name: "Retry sessions" })).toBeVisible();
    await page.getByRole("button", { name: "Retry sessions" }).click();
    await expect(sessionTable.locator("tbody tr")).toHaveCount(1);
    await expect(sessionLimits).toBeEnabled();
    await expect(sessionLimits).toContainText("10");
    await page.getByRole("link", { name: "Workspace settings", exact: true }).click();
    const sessionBarrier = await holdBackendResponse(page, "/api/v1/account/sessions");
    const verifySessionOwnership = async () => {
        type SessionPage = PlatformComponents["schemas"]["AccountSessionsDTO"];
        await profileButton(page).click();
        await page.getByRole("menuitem", { name: "Account settings", exact: true }).click();
        const held = await sessionBarrier.held;
        expect(held.status()).toBe(200);
        const previous = ((await held.json()) as SessionPage).items;
        await signOut(page);
        await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
        await page.getByRole("textbox", { name: "Email" }).fill("browser-second-admin@example.com");
        await page.getByLabel("Password").fill("Second password 123!");
        await page.getByRole("button", { name: "Sign in" }).click();
        await expect(page.locator("dl")).toContainText("Second Administrator");
        const currentPage = await page.request.get("/api/v1/account/sessions", { params: { page: 1, size: 25 } });
        expect(currentPage.status()).toBe(200);
        const current = ((await currentPage.json()) as SessionPage).items;
        const priorIds = new Set(previous.map((session) => session.id));
        expect(current.filter((session) => session.current)).toHaveLength(1);
        expect(current.some((session) => priorIds.has(session.id))).toBe(false);
        await expect(sessionTable.locator("tbody tr")).toHaveCount(current.length);
        await sessionBarrier.release();
        await expect(sessionLimits).toBeEnabled();
        await expect(sessionLimits).toContainText("10");
        await expect(sessionTable.locator("tbody tr")).toHaveCount(current.length);
        await expect(sessionTable.getByRole("button", { name: "This session", exact: true })).toBeDisabled();
        await expect(sessionPages.getByRole("button", { name: "Next" })).toBeDisabled();
    };
    await withCleanup(verifySessionOwnership, async () => {
        await sessionBarrier.release();
    });

    /**
     * Typing in an ordinary password field does not re-probe installation, identity, or session.
     */
    const idleReads: string[] = [];
    const recordIdle = (request: import("@playwright/test").Request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() === "GET" && ["/api/v1/setup", "/api/v1/me", "/api/v1/account/sessions"].includes(path))
            idleReads.push(path);
    };
    await expect(sessionLimits).toBeEnabled();
    await expect(sessionLimits).toContainText("10");
    const changePassword = page.getByRole("button", { name: "Change password", exact: true });
    await changePassword.click();
    const passwordDialog = page.getByRole("dialog", { name: "Change password", exact: true });
    page.on("request", recordIdle);
    await passwordDialog.getByLabel("Current password").fill("Second password 123!");
    await passwordDialog.locator('input[name="newPassword"]').fill("Unsubmitted password 123!");
    expect(idleReads).toHaveLength(0);
    page.off("request", recordIdle);
    await page.keyboard.press("Escape");
    await expect(passwordDialog).toBeHidden();
    await expect(changePassword).toBeFocused();
    await signOut(page);
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();

    /**
     * When an old sign-out has succeeded on the real backend but its response is still held, let an earlier
     * session read get a real 401. The browser transport read stays independent of the account view because
     * the inbox stream can learn of revocation first and unmount that view. Another account must establish a
     * visible identity before the old response is released.
     */
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toContainText("Browser Administrator");
    await expect(sessionTable).toContainText("This session");
    await page.getByRole("link", { name: "Users", exact: true }).click();
    const backupAdmin = page.getByRole("switch", { name: "Administrator permission for Second Administrator" });
    await confirmUserChange(page, backupAdmin, "Remove administrator permission");
    await acknowledge("Operation succeeded", "System administrator permission removed");
    await expect(backupAdmin).not.toBeChecked();
    await page.getByRole("link", { name: "Workspace settings", exact: true }).click();
    const oldRead = await holdOutgoingRequest(page, "/api/v1/account/sessions", "GET");
    const oldLogoutResponse = await holdAuthResponse(page, "/api/v1/logout", "POST");
    const releaseOldLogout = ownCleanup(oldLogoutResponse.release);
    const newerLoginEvents: { event: string; path?: string; status?: number }[] = [];
    const recordNewerLogin = (response: import("@playwright/test").Response) => {
        const path = new URL(response.url()).pathname;
        if (["/api/v1/account/sessions", "/api/v1/logout", "/api/v1/login", "/api/v1/me"].includes(path))
            newerLoginEvents.push({ event: "response", path, status: response.status() });
    };
    page.on("response", recordNewerLogin);
    const forwardReadAfterLogout = async () => {
        await oldRead.held;
        newerLoginEvents.push({ event: "old-sessions-get-held-before-backend" });
        await signOut(page);
        const realLogout = await oldLogoutResponse.held;
        expect(realLogout.status).toBe(200);
        newerLoginEvents.push({
            event: "old-logout-real200-held-after-revocation",
            status: realLogout.status,
        });
        await oldRead.forward();
    };
    const verifyNewerLogin = async () => {
        const [expiredRead] = await Promise.all([
            page.evaluate(async () => {
                const path = "/src/features/accounts/adapters.ts";
                const { accountApi } = await import(/* @vite-ignore */ path);
                try {
                    await accountApi.sessions({ page: 1, size: 25 });
                    return null;
                } catch (error) {
                    if (!(error instanceof Error && "status" in error && "code" in error)) throw error;
                    return { status: error.status, code: error.code };
                }
            }),
            forwardReadAfterLogout(),
        ]);
        expect(expiredRead).toEqual({ status: 401, code: "AUTHENTICATION_REQUIRED" });
        await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
        newerLoginEvents.push({ event: "real-sessions401-and-signin-before-old-logout-release" });
        await page.getByRole("textbox", { name: "Email" }).fill("browser-user@example.com");
        await page.getByLabel("Password").fill("Final password 123!");
        const cancelledLogout = page.waitForEvent(
            "requestfailed",
            (request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/v1/logout",
        );
        const genuineLogin = page.waitForResponse(
            (response) =>
                response.request().method() === "POST" && new URL(response.url()).pathname === "/api/v1/login",
        );
        await page.getByRole("button", { name: "Sign in" }).click();
        expect((await genuineLogin).status()).toBe(200);
        newerLoginEvents.push({ event: "different-user-login200-before-old-logout-release" });
        await expect(page.locator("dl")).toContainText("Browser User");
        await expect(sessionTable.locator("tbody tr")).toHaveCount(1);
        await expect(sessionLimits).toBeEnabled();
        await expect(sessionLimits).toContainText("10");
        newerLoginEvents.push({ event: "new-account-visible-before-old-logout-release" });
        const cancelled = await cancelledLogout;
        expect(cancelled.failure()?.errorText).toMatch(/ABORTED|CANCELLED/i);
        await releaseOldLogout();
        newerLoginEvents.push({
            event: "old-logout-cancelled-before-new-login-held-response-settled",
        });
        const currentSession = await page.evaluate(async () => {
            const path = "/src/features/accounts/adapters.ts";
            const { accountApi } = await import(/* @vite-ignore */ path);
            return (await accountApi.session()).user.email;
        });
        expect(currentSession).toBe("browser-user@example.com");
        // Workspace creation requires a system administrator. Exercise a permitted
        // preference write to verify the current identity's cookie, Origin and CSRF.
        await expect(page.getByRole("button", { name: "Add workspace", exact: true })).toHaveCount(0);
        await profileButton(page).click();
        await page.getByRole("menuitem", { name: "Theme", exact: true }).hover();
        const save = page.waitForResponse(
            (response) =>
                response.request().method() === "PATCH" &&
                new URL(response.url()).pathname === "/api/v1/account/preferences",
        );
        const theme = await page.locator("html").getAttribute("data-theme");
        await page
            .getByRole("menuitemradio", { name: theme === "dark" ? "Light theme" : "Dark theme", exact: true })
            .click();
        expect((await save).status()).toBe(200);
        expect(
            await page.evaluate(async () => {
                const path = "/src/features/accounts/adapters.ts";
                const { accountApi } = await import(/* @vite-ignore */ path);
                return (await accountApi.session()).user.email;
            }),
        ).toBe("browser-user@example.com");
    };
    await withCleanup(verifyNewerLogin, async () => {
        await settleCleanups(oldRead.forward, releaseOldLogout, async () => {
            page.off("response", recordNewerLogin);
            const eventPath = testInfo.outputPath("newer-login-events.json");
            await writeFile(eventPath, JSON.stringify(newerLoginEvents, null, 2));
            await testInfo.attach("newer-login-events", {
                path: eventPath,
                contentType: "application/json",
            });
        });
    });
});

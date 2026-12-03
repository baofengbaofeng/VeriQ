/**
 * The browser follows real production page routes while the test provides isolated responses at the HTTP
 * boundary, verifying console interaction without a database.
 */
import { expect, test, type Page } from "@playwright/test";
import type { Runtime } from "../src/features/runtimes/adapters";
const workspace = {
    id: "11111111-1111-4111-8111-111111111111",
    key: "example",
    name: "Example workspace",
    role: "OWNER",
    archived: false,
    createdAt: "2026-01-01T00:00:00Z",
};
const user = {
    id: "22222222-2222-4222-8222-222222222222",
    email: "owner@example.com",
    displayName: "Owner",
    systemAdmin: true,
    disabled: false,
};
const pageData = (items: unknown[] = []) => ({ items, page: 1, size: 25, total: items.length, totalPages: 1 });
async function consoleFixture(page: Page, language = "en", role = "OWNER") {
    await page.addInitScript((language) => localStorage.setItem("veriq.language", language), language);
    await page.route("**/api/v1/**", async (route) => {
        const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
        const selected = { ...workspace, role };
        let data: unknown = pageData();
        if (path === "/setup") data = { initialized: true };
        else if (path === "/auth/session") data = { csrfToken: "fixture" };
        else if (path === "/account") data = user;
        else if (path === "/workspaces") data = pageData([selected]);
        else if (path === "/workspaces/" + workspace.id) data = selected;
        else if (path === "/notifications/stream") return route.fulfill({ contentType: "text/event-stream", body: "" });
        else if (path === "/notifications")
            data = { ...pageData(), unreadCount: 0, readThrough: "2026-01-01T00:00:00Z" };
        return route.fulfill({ json: { data } });
    });
}

/**
 * After a selected shared member is disabled it can still be removed from the real device form; saving submits
 * only the remaining valid members and does not automatically add authorization.
 */
test("a device owner can remove a grant for an inactive member", async ({ page }) => {
    await consoleFixture(page);
    const inactive = "33333333-3333-4333-8333-333333333333";
    const current = "44444444-4444-4444-8444-444444444444";
    const id = "55555555-5555-4555-8555-555555555555";
    const base = `/api/v1/workspaces/${workspace.id}`;
    const member = {
        userId: current,
        role: "EDITOR",
        status: "ACTIVE",
        email: "current@example.com",
        displayName: "Current member",
        userDisabled: false,
    };
    let runtime: Runtime = {
        id,
        ownerId: user.id,
        ownerType: "USER",
        workspaceId: workspace.id,
        name: "Test device",
        location: "CONNECTED_LOCAL",
        trustStatus: "USER_REGISTERED",
        status: "OFFLINE",
        capabilities: { os: "linux", arch: "x64", engineVersion: "1.0.0", browsers: [] },
        capabilitiesSource: "DEVICE_REPORTED",
        sharedWithWorkspace: false,
        sharedWithUserIds: [inactive, current],
        allowCredentialDelivery: false,
        canManage: true,
    };
    await page.route(`**${base}/runtimes?*`, (route) => route.fulfill({ json: { data: pageData([runtime]) } }));
    await page.route(`**${base}/members?*`, (route) => {
        const query = new URL(route.request().url()).searchParams;
        expect(query.get("active")).toBe("true");
        expect(query.get("userDisabled")).toBe("false");
        return route.fulfill({ json: { data: pageData(query.get("userId") === inactive ? [] : [member]) } });
    });
    await page.route(`**${base}/runtimes/${id}/grants`, (route) => {
        const data = route.request().postDataJSON();
        expect(data).toEqual({ workspaceId: workspace.id, userIds: [current], sharedWithWorkspace: false });
        runtime = { ...runtime, sharedWithUserIds: data.userIds };
        return route.fulfill({ json: { data: runtime } });
    });
    await page.goto(`/runtimes?workspaceId=${workspace.id}`);
    await page.getByRole("button", { name: "Manage device" }).click();
    const form = page.getByRole("dialog", { name: "Test device" });
    await expect(form.getByRole("checkbox", { name: /Current member/ })).toBeChecked();
    const unavailable = form.getByRole("checkbox", { name: /Unavailable member/ });
    await expect(unavailable).toBeChecked({ timeout: 3000 });
    await unavailable.click();
    await expect(unavailable).toHaveCount(0);
    await form.getByRole("button", { name: "Save sharing" }).click();
    await expect(page.getByRole("dialog", { name: "Operation succeeded" })).toContainText("Sharing updated.");
});

for (const language of ["en", "zh"]) {
    test(`password editing is modal and preserves input after rejection (${language})`, async ({ page }) => {
        await consoleFixture(page, language);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        await page.route("**/api/v1/account/password", async (route) => {
            await gate;
            await route.fulfill({
                status: 409,
                json: { error: { code: "PASSWORD_REJECTED", message: "Password rejected" } },
            });
        });
        await page.goto("/account");
        const trigger = page.getByRole("button", {
            name: language === "en" ? "Change password" : "修改密码",
            exact: true,
        });
        const table = page.getByRole("table");
        await expect(table).toBeVisible();
        const before = await table.boundingBox();
        await trigger.click();
        const form = page.getByRole("dialog", {
            name: language === "en" ? "Change password" : "修改密码",
            exact: true,
        });
        await expect(form).toBeVisible();
        await form.locator('input[name="currentPassword"]').fill("previous-secret");
        await form.locator('input[name="newPassword"]').fill("next-secret-1234");
        await form
            .getByRole("button", { name: language === "en" ? "Change password and sign out" : "修改密码并退出登录" })
            .click();
        const result = page.locator(".vq-operation-result");
        await expect(result).toHaveAttribute("data-result", "pending");
        release();
        await expect(result).toHaveAttribute("data-result", "failure");
        await result.getByRole("button", { name: language === "en" ? "OK" : "确定", exact: true }).click();
        await expect(form.locator('input[name="newPassword"]')).toHaveValue("next-secret-1234");
        await page.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
        expect((await table.boundingBox())?.y).toBe(before?.y);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
}
test("provider directory opens creation in a modal and keeps rejected values", async ({ page }) => {
    await consoleFixture(page);
    await page.route("**/ai/providers", async (route) =>
        route.request().method() === "POST"
            ? route.fulfill({
                  status: 409,
                  json: { error: { code: "PROVIDER_REJECTED", message: "Provider rejected" } },
              })
            : route.fulfill({ json: { data: pageData() } }),
    );
    await page.goto("/workspaces?tab=ai-providers");
    await expect(page.getByRole("table", { name: "Provider", exact: true })).toBeVisible();
    await expect(page.getByLabel("Write-only API key", { exact: true })).toHaveCount(0);
    const trigger = page.getByRole("button", { name: "New provider", exact: true });
    await trigger.click();
    const form = page.getByRole("dialog", { name: "New provider", exact: true });
    await expect(form.getByRole("textbox", { name: "Name", exact: true })).toBeFocused();
    await form.getByRole("textbox", { name: "Name", exact: true }).fill("Example model");
    await form.getByRole("textbox", { name: "Model", exact: true }).fill("example-model");
    await form.getByLabel("Write-only API key", { exact: true }).fill("keep-on-failure");
    await form.getByRole("button", { name: "Save provider", exact: true }).click();
    const result = page.locator(".vq-operation-result");
    await expect(result).toHaveAttribute("data-result", "failure");
    await page.clock.install({ time: new Date("2026-11-29T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-11-29T00:00:01Z"));
    await result.getByRole("button", { name: "OK", exact: true }).press("Enter");
    await expect(form.getByLabel("Write-only API key", { exact: true })).toHaveValue("keep-on-failure");
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    await page.clock.runFor(1);
    await expect(trigger).toBeFocused();
});
/**
 * Focus restoration after form unmount may land after the user's next action; check the focus in the filter
 * submenu and search box separately, and verify the menu exits level by level.
 */
test("closing a provider form preserves focus in a newly opened filter submenu and search field", async ({ page }) => {
    await consoleFixture(page);
    await page.goto("/workspaces?tab=ai-providers");
    const panel = page.getByRole("tabpanel", { name: "AI providers", exact: true });
    const create = panel.getByRole("button", { name: "New provider", exact: true });
    const form = page.getByRole("dialog", { name: "New provider", exact: true });
    const filter = panel.getByRole("button", { name: "Filter", exact: true });
    await create.press("Enter");
    await expect(form.getByRole("textbox", { name: "Name", exact: true })).toBeFocused();
    await page.clock.install({ time: new Date("2026-11-29T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-11-29T00:00:01Z"));
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    await filter.press("Enter");
    const adapter = page.getByRole("menuitem", { name: "Adapter", exact: true });
    await adapter.press("ArrowRight");
    const all = page.getByRole("menuitemradio", { name: "All", exact: true });
    await expect(all).toBeFocused();
    await page.clock.runFor(1);
    await expect(all).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(adapter).toBeFocused();
    await page.keyboard.press("Escape");
    await page.clock.runFor(1);
    await expect(filter).toBeFocused();

    await create.press("Enter");
    await expect(form.getByRole("textbox", { name: "Name", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    const search = panel.getByRole("searchbox", { name: "Search providers", exact: true });
    await search.fill("example");
    await page.clock.runFor(1);
    await expect(search).toBeFocused();
});

test("administrator creation uses a centered modal and restores focus", async ({ page }) => {
    await consoleFixture(page);
    await page.goto("/admin/users");
    const trigger = page.getByRole("button", { name: "Create user", exact: true });
    await trigger.click();
    const form = page.getByRole("dialog", { name: "Create user", exact: true });
    await expect(form).toHaveClass(/vq-workspace-dialog/);
    await expect(form.getByRole("textbox", { name: "Email", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
});
test("viewer sees provider directory without write controls", async ({ page }) => {
    await consoleFixture(page, "en", "VIEWER");
    await page.goto("/workspaces?tab=ai-providers");
    await expect(page.getByRole("table", { name: "Provider", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "New provider", exact: true })).toHaveCount(0);
    await expect(page.getByText("Provider configuration is read-only.", { exact: true })).toBeVisible();
});

test("notification filters submit backend conditions and see all clears the query", async ({ page }) => {
    await consoleFixture(page);
    const queries: URL[] = [];
    await page.route("**/api/v1/notifications?*", async (route) => {
        queries.push(new URL(route.request().url()));
        await route.fulfill({ json: { data: { ...pageData(), unreadCount: 0, readThrough: "2026-01-01T00:00:00Z" } } });
    });
    await page.goto("/notifications");
    await expect(page.getByRole("table", { name: "Notifications", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("menuitem", { name: "Filter notifications", exact: true }).hover();
    await page.getByRole("menuitemradio", { name: "Unread notifications", exact: true }).click();
    await expect
        .poll(() =>
            queries.some((url) => url.searchParams.get("unread") === "true" && url.searchParams.get("page") === "1"),
        )
        .toBe(true);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "See all", exact: true }).click();
    await expect.poll(() => queries.at(-1)?.searchParams.has("unread")).toBe(false);
    await expect(page.getByText("No notifications yet.", { exact: true })).toBeVisible();
});
test("AI history and purpose use localized business values", async ({ page }) => {
    await consoleFixture(page, "zh");
    await page.route("**/ai/generations?*", async (route) =>
        route.fulfill({
            json: {
                data: pageData([
                    {
                        id: "generation",
                        purpose: "CASE_DRAFT",
                        status: "SUCCEEDED",
                        createdAt: "2026-01-01T00:00:00Z",
                        costState: "UNKNOWN",
                    },
                ]),
            },
        }),
    );
    await page.goto("/ai");
    const table = page.getByRole("table");
    await expect(table.getByRole("cell", { name: "用例草稿", exact: true })).toBeVisible();
    await expect(table.getByRole("cell", { name: "已完成", exact: true })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "用途", exact: true })).toContainText("用例草稿");
});

test("Agent model settings keep the same feedback dialog and rejected selection", async ({ page }) => {
    await consoleFixture(page);
    const model = { id: "33333333-3333-4333-8333-333333333333", name: "Example model", model: "model", enabled: true };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route("**/agent/settings", async (route) => {
        if (route.request().method() === "PUT") {
            await gate;
            return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Synthetic conflict" } });
        }
        return route.fulfill({
            json: { data: { defaultProviderId: null, agentProviderId: null, providerStatus: "UNCONFIGURED" } },
        });
    });
    await page.route("**/ai/providers?*", async (route) => route.fulfill({ json: { data: pageData([model]) } }));
    await page.goto("/account");
    await page.getByRole("button", { name: "Test Agent", exact: true }).click();
    const trigger = page.getByRole("button", { name: "Model settings", exact: true });
    await trigger.click();
    const settings = page.getByRole("dialog", { name: "Model settings", exact: true });
    await settings.getByRole("combobox", { name: "Workspace default provider", exact: true }).click();
    await page.getByRole("option", { name: "Example model · model", exact: true }).click();
    await settings.getByRole("button", { name: "Save model settings", exact: true }).click();
    const result = page.locator(".vq-operation-result");
    await expect(result).toHaveAttribute("data-result", "pending");
    await page.keyboard.press("Escape");
    await expect(result).toHaveAttribute("data-result", "pending");
    release();
    await expect(result).toHaveAttribute("data-result", "failure");
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(settings.getByRole("combobox", { name: "Workspace default provider", exact: true })).toHaveValue(
        "Example model · model",
    );
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
});
test("workspace creation waits for a confirmed result and retains a rejected draft", async ({ page }) => {
    await consoleFixture(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route("**/api/v1/workspaces", async (route) => {
        if (route.request().method() === "GET") return route.fallback();
        await gate;
        return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Workspace rejected" } });
    });
    await page.goto("/account");
    const trigger = page.getByRole("button", { name: "Add workspace", exact: true });
    await trigger.click();
    const form = page.getByRole("dialog", { name: "Add workspace", exact: true });
    await expect(form.getByRole("textbox", { name: "Key", exact: true })).toBeFocused();
    await form.getByRole("textbox", { name: "Key", exact: true }).fill("preserved_workspace");
    await form.getByRole("textbox", { name: "Name", exact: true }).fill("Preserved workspace");
    await form.getByRole("button", { name: "Create Workspace", exact: true }).click();
    const result = page.locator(".vq-operation-result");
    await expect(result).toHaveAttribute("data-result", "pending");
    const original = await result.elementHandle();
    await page.keyboard.press("Escape");
    await expect(result).toHaveAttribute("data-result", "pending");
    release();
    await expect(result).toHaveAttribute("data-result", "failure");
    expect(await result.evaluate((node, previous) => node === previous, original)).toBe(true);
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(form.getByRole("textbox", { name: "Key", exact: true })).toHaveValue("preserved_workspace");
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
});
test("administrator user creation completes in the original waiting dialog", async ({ page }) => {
    await consoleFixture(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route("**/api/v1/admin/users", async (route) => {
        await gate;
        return route.fulfill({ status: 201, json: { data: { ...user, id: "new-user" } } });
    });
    await page.goto("/admin/users");
    const trigger = page.getByRole("button", { name: "Create user", exact: true });
    await trigger.click();
    const form = page.getByRole("dialog", { name: "Create user", exact: true });
    await form.getByRole("textbox", { name: "Email", exact: true }).fill("new@example.com");
    await form.getByRole("textbox", { name: "Display name", exact: true }).fill("Example user");
    await form.getByLabel("Initial password (at least 12 characters)").fill("new-secret-1234");
    await form.getByRole("button", { name: "Create user", exact: true }).click();
    const result = page.locator(".vq-operation-result");
    await expect(result).toHaveAttribute("data-result", "pending");
    const original = await result.elementHandle();
    release();
    await expect(result).toHaveAttribute("data-result", "success");
    expect(await result.evaluate((node, previous) => node === previous, original)).toBe(true);
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(trigger).toBeFocused();
});
for (const succeeds of [true, false]) {
    test(`report evidence download keeps one waiting and result dialog (${succeeds ? "success" : "failure"})`, async ({
        page,
    }) => {
        await consoleFixture(page);
        const runId = "44444444-4444-4444-8444-444444444444";
        const run = { id: runId, state: "FINISHED", source: "MANUAL", outcome: "PASSED" };
        const header = {
            run,
            statistics: { caseCount: 1, firstPassCount: 1, retryPassCount: 0, infrastructureErrorCount: 0 },
            gateAtExecution: { passed: true },
            gateNow: { passed: true },
        };
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        await page.route("**/api/v1/workspaces/*/**", async (route) => {
            const path = new URL(route.request().url()).pathname;
            if (path.endsWith("/report/header")) return route.fulfill({ json: { data: header } });
            if (path.endsWith("/events/stream"))
                return route.fulfill({
                    contentType: "text/event-stream",
                    body: "event: header\ndata: " + JSON.stringify(header) + "\n\n",
                });
            if (path.endsWith("/report/cases"))
                return route.fulfill({
                    json: {
                        data: pageData([
                            {
                                id: "case",
                                state: "FINISHED",
                                outcome: "PASSED",
                                attempts: [
                                    {
                                        id: "attempt",
                                        attemptNo: 1,
                                        phase: "FINISHED",
                                        outcome: "PASSED",
                                        facts: {},
                                        compensations: [],
                                    },
                                ],
                            },
                        ]),
                    },
                });
            if (path.endsWith("/display"))
                return route.fulfill({
                    json: { data: { environment: {}, display: { title: "Example case", caseKey: "case", steps: [] } } },
                });
            if (path.endsWith("/history"))
                return route.fulfill({ json: { data: { items: [], nextSequence: 0, hasMore: false } } });
            if (path.endsWith("/artifacts"))
                return route.fulfill({
                    json: { data: pageData([{ id: "artifact", kind: "TRACE", state: "AVAILABLE", sizeBytes: 24 }]) },
                });
            if (path.endsWith("/artifacts/artifact")) {
                await gate;
                return succeeds
                    ? route.fulfill({ body: "synthetic evidence", contentType: "application/zip" })
                    : route.fulfill({ status: 500, json: { message: "Synthetic evidence rejection" } });
            }
            return route.fallback();
        });
        await page.goto(`/reports?workspaceId=${workspace.id}&runId=${runId}`);
        await page.getByRole("button", { name: /^Attempt 1/ }).click();
        const trigger = page.getByRole("button", { name: /^Download Trace/ });
        await trigger.click();
        const result = page.locator(".vq-operation-result");
        await expect(result).toHaveAttribute("data-result", "pending");
        const original = await result.elementHandle();
        release();
        await expect(result).toHaveAttribute("data-result", succeeds ? "success" : "failure");
        expect(await result.evaluate((node, previous) => node === previous, original)).toBe(true);
        await result.getByRole("button", { name: "OK", exact: true }).click();
        await expect(trigger).toBeFocused();
    });
}
test("inviting a member keeps one feedback dialog before handing over the private link", async ({ page }) => {
    await consoleFixture(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route("**/workspaces/*/invitations", async (route) => {
        await gate;
        return route.fulfill({
            status: 201,
            json: {
                data: { invitationUrl: "https://example.invalid/invite#token=private-fixture", delivery: "SKIPPED" },
            },
        });
    });
    await page.goto("/workspaces?tab=members");
    const trigger = page.getByRole("button", { name: "Invite a member", exact: true });
    await trigger.click();
    const form = page.getByRole("dialog", { name: "Invite a member", exact: true });
    await form.getByRole("textbox", { name: "Email", exact: true }).fill("member@example.com");
    await form.getByRole("button", { name: "Create invitation", exact: true }).click();
    const result = page.locator(".vq-operation-result");
    await expect(result).toHaveAttribute("data-result", "pending");
    const original = await result.elementHandle();
    release();
    await expect(result).toHaveAttribute("data-result", "success");
    expect(await result.evaluate((node, previous) => node === previous, original)).toBe(true);
    await expect(result).not.toContainText("private-fixture");
    await result.getByRole("button", { name: "OK", exact: true }).click();
    const link = page.getByRole("dialog", { name: "Invitation link", exact: true });
    await expect(link).toBeVisible();
    await expect(form).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
});
test("AI accepted generation remains pending until its confirmed terminal state", async ({ page }) => {
    await consoleFixture(page);
    const model = { id: "33333333-3333-4333-8333-333333333333", name: "Example model", model: "model", enabled: true };
    const generation = {
        id: "generation",
        purpose: "CASE_DRAFT",
        status: "RUNNING",
        output: {},
        original: {},
        createdAt: "2026-01-01T00:00:00Z",
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route("**/ai/providers?*", async (route) => route.fulfill({ json: { data: pageData([model]) } }));
    await page.route("**/ai/context", async (route) =>
        route.fulfill({
            json: {
                data: { context: {}, provenance: {}, inputTokenBound: 10, reservedUsd: 0.1, contextHash: "context" },
            },
        }),
    );
    await page.route("**/ai/generations", async (route) => route.fulfill({ json: { data: generation } }));
    await page.route("**/ai/generations/generation", async (route) => {
        await gate;
        return route.fulfill({ json: { data: { ...generation, status: "SUCCEEDED" } } });
    });
    await page.goto("/ai");
    await page
        .getByRole("textbox", { name: "Requirement / expected-result basis", exact: true })
        .fill("Review an example case");
    await page.getByRole("button", { name: "Review selected context and estimate", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Operation succeeded", exact: true })
        .getByRole("button", { name: "OK", exact: true })
        .click();
    await page.getByRole("button", { name: "Generate with reviewed context", exact: true }).click();
    const result = page.locator(".vq-operation-result");
    await expect(result).toHaveAttribute("data-result", "pending");
    const original = await result.elementHandle();
    release();
    await expect(result).toHaveAttribute("data-result", "success");
    expect(await result.evaluate((node, previous) => node === previous, original)).toBe(true);
    await expect(result).toContainText("Generation completed. Review the proposed output.");
});
test("AI unresolved progress is dismissed when its workspace view leaves", async ({ page }) => {
    await consoleFixture(page);
    // Only shorten the observation window for the generation state, verifying that a pending hint remains after
    // polling ends, then collapse the hint through the real leave-workspace flow.
    await page.addInitScript(() => {
        const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
        AbortSignal.timeout = (milliseconds) => nativeTimeout(milliseconds === 40_000 ? 20 : milliseconds);
    });
    const model = { id: "33333333-3333-4333-8333-333333333333", name: "Example model", model: "model", enabled: true };
    let historyReads = 0;
    await page.route("**/ai/providers?*", async (route) => route.fulfill({ json: { data: pageData([model]) } }));
    await page.route("**/ai/context", async (route) =>
        route.fulfill({
            json: {
                data: { context: {}, provenance: {}, inputTokenBound: 10, reservedUsd: 0.1, contextHash: "context" },
            },
        }),
    );
    await page.route("**/ai/generations?*", async (route) => {
        historyReads++;
        return route.fulfill({ json: { data: pageData() } });
    });
    await page.route("**/ai/generations", async (route) =>
        route.fulfill({
            json: {
                data: { id: "generation", purpose: "CASE_DRAFT", status: "RUNNING", createdAt: "2026-01-01T00:00:00Z" },
            },
        }),
    );
    await page.goto("/account");
    await page.getByRole("link", { name: "AI", exact: true }).click();
    await page
        .getByRole("textbox", { name: "Requirement / expected-result basis", exact: true })
        .fill("Review an example case");
    await page.getByRole("button", { name: "Review selected context and estimate", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Operation succeeded", exact: true })
        .getByRole("button", { name: "OK", exact: true })
        .click();
    await page.getByRole("button", { name: "Generate with reviewed context", exact: true }).click();
    await expect.poll(() => historyReads).toBeGreaterThanOrEqual(2);
    const result = page.locator(".vq-operation-result");
    await expect(result).toHaveAttribute("data-result", "pending");
    await page.goBack();
    await expect(page).toHaveURL(/\/account$/);
    await expect(result).toHaveCount(0);
});

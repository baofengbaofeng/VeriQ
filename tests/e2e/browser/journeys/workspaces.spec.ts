import {
    workspaceDirectory,
    submitWorkspace,
    renameWorkspace,
    loginSession,
    workspaceResponse,
    createWorkspace,
    expectFailure,
    currentSession,
} from "../support/control-session";
import { installed } from "../support/install-console";
import { randomUUID } from "node:crypto";
import { acknowledgeOperation, test, origin as testOrigin } from "../support/editor-fixture";
import {
    chooseWorkspace,
    openWorkspaceMenu,
    selectedWorkspaceId,
    signOut,
    workspacePicker,
} from "../support/console-controls";
import { expect } from "@playwright/test";
import { withCleanup } from "../support/case-profile-cleanup";

// Invitation links are delivered once in the browser; screenshots, tracing, and video are disabled so
// evidence automatically collected by tests does not retain the token in the link.
test.use({ screenshot: "off", trace: "off", video: "off" });

test("workspace receipts reject invalid writes and replay only the original operation", async ({ page, baseURL }) => {
    if (!baseURL) throw new Error("Expected the configured test origin");
    await installed(page);
    const { request } = page;
    const login = await loginSession(request, new URL(baseURL).origin, {
        email: "browser-admin@example.com",
        password: "Browser password 123!",
    });
    const { user, headers } = await currentSession(request);
    expect(user.accountId).toBe(login.user.accountId);
    const key = "receipt-" + randomUUID();
    const input = { key, name: "Receipt check", requestId: randomUUID() };
    const directory = () => workspaceDirectory(request, { page: 1, size: 10, q: key });
    const invalid = await submitWorkspace(request, headers, { ...input, name: " " });
    await expectFailure(invalid, 422, "INVALID_INPUT");
    const stale = { ...headers, "X-CSRF-Token": randomUUID() };
    await expectFailure(await submitWorkspace(request, stale, input), 403, "FORBIDDEN");
    expect((await directory()).total).toBe(0);

    const created = await createWorkspace(request, headers, input);
    expect(await createWorkspace(request, headers, input)).toEqual(created);
    const reused = await submitWorkspace(request, headers, { ...input, name: "Conflicting replay" });
    await expectFailure(reused, 409, "STATE_CONFLICT");
    expect((await directory()).items).toEqual([created]);

    const { workspaceId, revision } = created;
    const change = { name: "Updated", expectedRevision: revision, requestId: randomUUID() };
    const updated = await renameWorkspace(request, headers, workspaceId, change);
    expect(await renameWorkspace(request, headers, workspaceId, change)).toEqual(updated);
    const outdated = await submitWorkspace(request, headers, {
        workspaceId,
        name: "Stale",
        expectedRevision: revision,
    });
    await expectFailure(outdated, 409, "STATE_CONFLICT");
    expect((await directory()).items).toEqual([updated]);
});

test("real Workspace selection, invitation acceptance and member permissions", async ({ page, browser }, testInfo) => {
    test.setTimeout(90_000);
    const suffix = randomUUID().slice(0, 10);
    const operatorEmail = `workspace-operator-${suffix}@example.com`;
    const viewerEmail = `workspace-viewer-${suffix}@example.com`;
    await installed(page);
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toBeVisible();
    // Keep the unrelated space created by the shared administrator, then switch to this case's independent
    // operator to observe the empty state; spaces left by other suites continue to exist, and this also
    // verifies the administrator identity does not automatically gain member permission for unrelated spaces.
    const { headers: setupHeaders } = await currentSession(page.request);
    const unrelated = await createWorkspace(page.request, setupHeaders, {
        key: `workspace-fixture-unrelated-${suffix}`,
        name: "Retained unrelated Workspace",
    });
    const unrelatedId = unrelated.workspaceId;
    const isolated = await page.request.post("/api/v1/admin/users", {
        headers: setupHeaders,
        data: {
            email: operatorEmail,
            displayName: "Workspace test operator",
            password: "Workspace operator password 123!",
            systemAdmin: true,
        },
    });
    expect(isolated.status(), await isolated.text()).toBe(201);
    await signOut(page);
    await page.getByRole("textbox", { name: "Email" }).fill(operatorEmail);
    await page.getByLabel("Password").fill("Workspace operator password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toContainText("Workspace test operator");
    await expectFailure(await page.request.get("/api/v1/workspaces/" + unrelatedId), 403, "FORBIDDEN");
    await page.getByRole("link", { name: "Workspace settings", exact: true }).click();
    await expect(page.getByText("No Workspaces yet.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Add workspace", exact: true }).click();
    await page.getByLabel("Key").fill(`browser-alpha-${suffix}`);
    await page
        .getByRole("dialog", { name: "Add workspace", exact: true })
        .getByRole("textbox", { name: "Name", exact: true })
        .fill("Browser Alpha");
    await page.getByRole("button", { name: "Create Workspace", exact: true }).click();
    const createdWorkspace = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    await expect(createdWorkspace).toContainText("Workspace created");
    await createdWorkspace.getByRole("button", { name: "OK", exact: true }).click();
    await expect(page.getByRole("article")).toContainText("Browser Alpha");
    const alpha = await selectedWorkspaceId(page);
    await page.getByRole("button", { name: "Add workspace", exact: true }).click();
    await page.getByLabel("Key").fill(`browser-beta-${suffix}`);
    await page
        .getByRole("dialog", { name: "Add workspace", exact: true })
        .getByRole("textbox", { name: "Name", exact: true })
        .fill("Browser Beta");
    await page.getByRole("button", { name: "Create Workspace", exact: true }).click();
    await expect(createdWorkspace).toContainText("Workspace created");
    await createdWorkspace.getByRole("button", { name: "OK", exact: true }).click();
    await expect(page.getByRole("article")).toContainText("Browser Beta");
    const beta = await selectedWorkspaceId(page);
    await chooseWorkspace(page, alpha);
    await expect(page.getByRole("article")).toContainText("Browser Alpha");
    await page.getByRole("tab", { name: "Members", exact: true }).first().click();
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    await page.getByRole("button", { name: "Invite a member", exact: true }).click();
    const inviteDialog = page.getByRole("dialog", { name: "Invite a member", exact: true });
    await inviteDialog.getByRole("textbox", { name: "Email", exact: true }).fill(viewerEmail);
    await inviteDialog.getByRole("combobox", { name: "Role", exact: true }).click();
    await page.getByRole("option", { name: "Viewer", exact: true }).click();
    await page.route(
        (url) => url.pathname === `/api/v1/workspaces/${alpha}`,
        (route) =>
            route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({ code: "UNAVAILABLE", message: "Retry workspace details" }),
            }),
        { times: 1 },
    );
    const created = page.waitForResponse(
        (response) =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === `/api/v1/workspaces/${alpha}/invitations`,
    );
    await page.getByRole("button", { name: "Create invitation" }).click();
    const createdInvite = await created;
    expect(createdInvite.status()).toBe(201);
    const invitation: string = (await createdInvite.json()).invitationUrl;
    const invitationDialog = page.getByRole("dialog", { name: "Invitation link", exact: true });
    const invitationField = invitationDialog.getByRole("textbox", { name: "Invitation link", exact: true });
    const confirmDelivery = async (expected: string) => {
        try {
            await acknowledgeOperation(page, "Invitation created");
            expect((await invitationField.inputValue()) === expected).toBe(true);
            await invitationDialog.press("Escape");
            await expect(invitationDialog).toBeHidden();
        } catch (error) {
            await page.close();
            throw error;
        }
    };
    await confirmDelivery(invitation);
    await page.getByRole("button", { name: "Retry Workspace", exact: true }).click();
    const invitationRow = page
        .getByRole("table", { name: "Invitations", exact: true })
        .getByRole("row")
        .filter({ hasText: viewerEmail });
    await expect(invitationRow).toContainText("Pending");
    await page.getByRole("tab", { name: "Basic information" }).click();
    await page.getByRole("tab", { name: "AI providers" }).click();
    await page.getByRole("tab", { name: "Members", exact: true }).first().click();
    await expect(invitationRow).toContainText(viewerEmail);
    await expect(invitationDialog).toHaveCount(0);
    const viewerContext = await browser.newContext();
    const viewer = await viewerContext.newPage();
    await viewer.goto(invitation);
    await expect(viewer.getByRole("heading", { name: "Accept Workspace invitation" })).toBeVisible();
    expect(new URL(viewer.url()).hash).toBe("");
    await viewer.getByLabel("Create a new account").check();
    await viewer.getByLabel("Display name").fill("Workspace Viewer");
    await viewer.getByLabel("Password").fill("Viewer password 123!");
    await viewer.getByRole("button", { name: "Accept invitation" }).click();
    await acknowledgeOperation(viewer, "Invitation accepted");
    await expect(viewer.getByRole("main").locator('p[role="status"]')).toContainText("Invitation accepted");
    await viewer.goto("/login");
    await expect(viewer.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await viewer.getByRole("textbox", { name: "Email" }).fill(viewerEmail);
    await viewer.getByLabel("Password").fill("Viewer password 123!");
    await viewer.getByRole("button", { name: "Sign in" }).click();
    await expect(viewer.locator("dl")).toBeVisible();
    await viewer.getByRole("link", { name: "Workspace settings", exact: true }).click();
    await expect(viewer.getByRole("article")).toContainText("Browser Alpha");
    await expect(viewer.getByRole("article")).toContainText("Your role cannot manage this Workspace or its members.");
    const viewerWorkspace = await viewer.request.get(`/api/v1/workspaces/${alpha}`);
    expect(viewerWorkspace.status()).toBe(200);
    expect((await workspaceResponse(viewerWorkspace)).role).toBe("VIEWER");
    await viewer.getByRole("tab", { name: "Members", exact: true }).first().click();
    const ownMembership = viewer
        .getByRole("table", { name: "Members", exact: true })
        .getByRole("row")
        .filter({ hasText: viewerEmail });
    await expect(ownMembership).toHaveCount(1);
    await expect(ownMembership).toContainText("Workspace Viewer");
    await expect(ownMembership.getByRole("cell", { name: "Viewer", exact: true })).toBeVisible();
    await expect(viewer.getByRole("button", { name: "Create invitation" })).toHaveCount(0);
    await expect(viewer.getByRole("button", { name: "Invite a member", exact: true })).toHaveCount(0);
    await expect(viewer.getByRole("button", { name: "Edit membership", exact: true })).toHaveCount(0);
    await viewer.getByRole("tab", { name: "AI providers" }).click();
    await expect(viewer.getByRole("tabpanel", { name: "AI providers" })).toContainText(
        "Provider configuration is read-only.",
    );
    await expect(viewer.getByRole("button", { name: "Save provider" })).toHaveCount(0);
    await viewer.getByRole("tab", { name: "Basic information" }).click();
    await expect(viewer.getByRole("button", { name: "Rename Workspace" })).toHaveCount(0);
    await page
        .getByRole("tablist", { name: "Members", exact: true })
        .getByRole("tab", { name: "Members", exact: true })
        .click();
    await page.getByRole("searchbox", { name: "Search users", exact: true }).fill(operatorEmail);
    const currentMember = page
        .getByRole("table", { name: "Members", exact: true })
        .getByRole("row")
        .filter({ hasText: operatorEmail });
    const selfRemove = currentMember.getByRole("button", { name: "Remove member", exact: true });
    await expect(selfRemove).toBeDisabled();
    await selfRemove.hover();
    await expect(
        page.getByRole("tooltip").filter({ hasText: "You cannot remove yourself from this Workspace." }),
    ).toBeVisible();
    await page.getByRole("searchbox", { name: "Search users", exact: true }).fill(viewerEmail);
    const member = page
        .getByRole("table", { name: "Members", exact: true })
        .getByRole("row")
        .filter({ hasText: viewerEmail });
    await expect(member).toHaveCount(1);
    await expect(member).toContainText("Workspace Viewer");
    await expect(member).toContainText("Viewer");
    const editMember = member.getByRole("button", { name: "Edit membership", exact: true });
    const removeMember = member.getByRole("button", { name: "Remove member", exact: true });
    await expect(editMember).toHaveText("");
    await expect(removeMember).toHaveText("");
    await expect(editMember.locator("svg")).toBeVisible();
    await expect(removeMember.locator("svg")).toBeVisible();
    await expect(member.locator("td").last()).toHaveCSS("text-align", "end");
    await expect(
        page.getByRole("table", { name: "Members", exact: true }).getByRole("columnheader", { name: "Actions" }),
    ).toHaveText("");
    await member.getByRole("button", { name: "Edit membership", exact: true }).click();
    const membership = page.getByRole("dialog", { name: "Edit membership", exact: true });
    await membership.getByRole("combobox", { name: "Role", exact: true }).click();
    await page.getByRole("option", { name: "Editor", exact: true }).click();
    await membership.getByRole("button", { name: "Save member", exact: true }).click();
    await acknowledgeOperation(page, "Membership updated");
    await expect(member).toContainText("Editor");
    await page.screenshot({
        path: testInfo.outputPath("workspace-active.png"),
        fullPage: true,
        mask: [page.getByRole("textbox", { name: "Invitation link", exact: true })],
    });
    // Hold the real member-list response before switching spaces so the old-scope request is still in flight;
    // the browser must report failure because the product cancels that request, and the old space's member data
    // must not enter the later-selected Beta; a manual interruption must not fabricate passing evidence.
    let releaseOld!: () => void;
    let receivedOld!: () => void;
    const oldReceived = new Promise<void>((resolve) => {
        receivedOld = resolve;
    });
    const oldRelease = new Promise<void>((resolve) => {
        releaseOld = resolve;
    });
    const oldPath = (url: URL) =>
        url.origin === testOrigin &&
        url.pathname === "/api/v1/admin/users" &&
        url.searchParams.get("workspaceId") === alpha &&
        url.searchParams.get("q") === "Workspace Viewer";
    let oldHandled = Promise.resolve();
    await page.route(oldPath, (route) => {
        oldHandled = (async () => {
            const response = await route.fetch();
            try {
                expect(response.status()).toBe(200);
                const users: { email: string; isMember: boolean; role?: string | null }[] = (await response.json())
                    .items;
                expect(users.find((user) => user.email === viewerEmail)).toMatchObject({
                    isMember: true,
                    role: "EDITOR",
                });
                receivedOld();
                await oldRelease;
            } finally {
                // After the product cancels the old request, forwarding completes the already-closed route; here
                // only the real response is reclaimed, and isolation is proven by the cancellation event and
                // later page assertions.
                await response.dispose();
            }
        })();
        return oldHandled;
    });
    const abortedOld = page.waitForEvent("requestfailed", {
        predicate: (request) => request.method() === "GET" && oldPath(new URL(request.url())),
    });
    void abortedOld.catch(() => undefined);
    await withCleanup(
        async () => {
            await page.getByRole("searchbox", { name: "Search users", exact: true }).fill("Workspace Viewer");
            await oldReceived;
            await chooseWorkspace(page, beta);
            expect((await abortedOld).failure()?.errorText).toContain("ERR_ABORTED");
        },
        async () => {
            releaseOld();
            await page.unroute(oldPath);
            await oldHandled;
        },
    );
    await expect(page.getByRole("article")).toContainText("Browser Beta");
    // A system administrator can still view non-member accounts, but must wait for the new space's real filter
    // receipt before checking their member state and management entry. The old space's response was canceled
    // by the product; a temporary empty row during loading must not substitute for the current space's
    // permission facts.
    const betaDirectory = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
            response.request().method() === "GET" &&
            url.origin === testOrigin &&
            url.pathname === "/api/v1/admin/users" &&
            url.searchParams.get("workspaceId") === beta &&
            url.searchParams.get("q") === viewerEmail
        );
    });
    await page.getByRole("searchbox", { name: "Search users", exact: true }).fill(viewerEmail);
    const betaResponse = await betaDirectory;
    expect(betaResponse.status()).toBe(200);
    const betaUsers: { email: string; isMember: boolean; role?: string | null }[] = (await betaResponse.json()).items;
    const betaViewer = betaUsers.find((user) => user.email === viewerEmail);
    expect(betaViewer?.isMember).toBe(false);
    expect(betaViewer?.role ?? null).toBeNull();
    await expect(member).toHaveCount(1);
    await expect(member.getByRole("cell", { name: "Non-member", exact: true })).toBeVisible();
    await expect(member.getByRole("button", { name: "Edit membership", exact: true })).toHaveCount(0);
    await expect(member.getByRole("button", { name: "Remove member", exact: true })).toHaveCount(0);
    // An existing account joins through the invitation page's normal inline login, with the token kept only in
    // component memory; the admin API creates only the real prerequisite account, and accepting the invitation
    // still goes through user operations in an independent browser context, checking the address bar.
    const { headers } = await currentSession(page.request);
    expect(
        (
            await page.request.post("/api/v1/admin/users", {
                headers,
                data: {
                    email: "existing-workspace@example.com",
                    displayName: "Existing Member",
                    password: "Existing password 123!",
                    systemAdmin: false,
                },
            })
        ).status(),
    ).toBe(201);
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    await page.getByRole("button", { name: "Invite a member", exact: true }).click();
    await inviteDialog.getByRole("textbox", { name: "Email", exact: true }).fill("existing-workspace@example.com");
    const existingCreated = page.waitForResponse(
        (response) =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === `/api/v1/workspaces/${beta}/invitations`,
    );
    await inviteDialog.getByRole("button", { name: "Create invitation", exact: true }).click();
    const existingReceipt = await existingCreated;
    expect(existingReceipt.status()).toBe(201);
    const existingInvitation: string = (await existingReceipt.json()).invitationUrl;
    await confirmDelivery(existingInvitation);
    const existingContext = await browser.newContext();
    const existingPage = await existingContext.newPage();
    await existingPage.goto(existingInvitation);
    await expect(existingPage.getByRole("heading", { name: "Accept Workspace invitation" })).toBeVisible();
    expect(new URL(existingPage.url()).hash).toBe("");
    await existingPage.getByRole("textbox", { name: "Email" }).fill("existing-workspace@example.com");
    await existingPage.getByLabel("Password").fill("Existing password 123!");
    await existingPage.getByRole("button", { name: "Accept invitation" }).click();
    await acknowledgeOperation(existingPage, "Invitation accepted");
    const invitationResult = existingPage.getByRole("main").locator('p[role="status"]');
    await expect(invitationResult).toContainText("Invitation accepted");
    const settingsLink = invitationResult.getByRole("link", {
        name: "Open workspace settings to view your membership.",
    });
    await expect(settingsLink).toHaveAttribute("href", "/workspaces?tab=members");
    await settingsLink.click();
    await expect(existingPage.getByRole("tab", { name: "Members", exact: true }).first()).toHaveAttribute(
        "aria-selected",
        "true",
    );
    await expect(workspacePicker(existingPage)).toHaveAttribute("data-workspace-id", beta);
    await existingContext.close();
    await page.getByRole("tab", { name: "Basic information" }).click();
    await page.getByRole("button", { name: "Archive Workspace", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Archive Workspace", exact: true })
        .getByRole("button", { name: "Archive Workspace", exact: true })
        .click();
    await acknowledgeOperation(page, "Workspace archived");
    await expect(page.getByRole("article")).toContainText("Archived");
    await page.getByRole("tab", { name: "AI providers" }).click();
    await expect(page.getByRole("tabpanel", { name: "AI providers" })).toContainText(
        "Provider configuration is read-only.",
    );
    await expect(page.getByRole("button", { name: "New provider" })).toHaveCount(0);
    await page.getByRole("tab", { name: "Members", exact: true }).first().click();
    await expect(page.getByRole("button", { name: "Invite a member", exact: true })).toHaveCount(0);
    await page.screenshot({
        path: testInfo.outputPath("workspace.png"),
        fullPage: true,
    });
    await signOut(page);
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill(viewerEmail);
    await page.getByLabel("Password").fill("Viewer password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toContainText("Workspace Viewer");
    await page.getByRole("link", { name: "Workspace settings", exact: true }).click();
    await expect(page.getByRole("article")).toContainText("Browser Alpha");
    const menu = await openWorkspaceMenu(page);
    await expect(menu.getByRole("option", { name: /Browser Alpha/ })).toHaveAttribute("aria-selected", "true");
    await expect(menu.getByRole("option", { name: /Browser Beta/ })).toHaveCount(0);
    await viewerContext.close();
});

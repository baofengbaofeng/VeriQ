import { acknowledgeOperation, origin as testOrigin, selectResourceOption } from "./editor-fixture";
import {
    chooseWorkspace,
    openWorkspaceMenu,
    selectedWorkspaceId,
    signOut,
    workspacePicker,
} from "./support/console-controls";
import { test, expect, type Route } from "@playwright/test";

// 邀请链接是一次性交付，自动证据不记录浏览器中的令牌。
test.use({ screenshot: "off", trace: "off", video: "off" });

test("real Workspace selection, invitation acceptance and member permissions", async ({ page, browser }, testInfo) => {
    const state = await page.request.get("/api/v1/setup");
    if (!(await state.json()).data.initialized) {
        const csrfToken = (await state.json()).data.csrfToken;
        expect(
            (
                await page.request.post("/api/v1/setup", {
                    headers: {
                        Origin: testOrigin,
                        "X-CSRF-Token": csrfToken,
                    },
                    data: {
                        installationSecret: "browser-operator-secret",
                        email: "browser-admin@example.com",
                        displayName: "Browser Administrator",
                        password: "Browser password 123!",
                    },
                })
            ).status(),
        ).toBe(201);
    }
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toBeVisible();
    // 保留共享管理员创建的无关空间，再切换到本例独立操作者观察空态；这样其它套件留下的空间继续存在，并可同时验证管理员
    // 身份不自动获得无关空间的成员权限。
    const setupSession = (await (await page.request.get("/api/v1/auth/session")).json()).data;
    const setupHeaders = {
        Origin: testOrigin,
        "X-CSRF-Token": setupSession.csrfToken,
    };
    const unrelated = await page.request.post("/api/v1/workspaces", {
        headers: setupHeaders,
        data: {
            key: "workspace-fixture-unrelated",
            name: "Retained unrelated Workspace",
        },
    });
    expect(unrelated.status(), await unrelated.text()).toBe(201);
    const unrelatedId = (await unrelated.json()).data.id;
    const isolated = await page.request.post("/api/v1/admin/users", {
        headers: setupHeaders,
        data: {
            email: "workspace-operator@example.com",
            displayName: "Workspace test operator",
            password: "Workspace operator password 123!",
            systemAdmin: true,
        },
    });
    expect(isolated.status(), await isolated.text()).toBe(201);
    await signOut(page);
    await page.getByRole("textbox", { name: "Email" }).fill("workspace-operator@example.com");
    await page.getByLabel("Password").fill("Workspace operator password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toContainText("Workspace test operator");
    expect((await page.request.get("/api/v1/workspaces/" + unrelatedId)).status()).toBe(403);
    await page.getByRole("link", { name: "Workspace settings", exact: true }).click();
    await expect(page.getByText("No Workspaces yet.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Add workspace", exact: true }).click();
    await page.getByLabel("Key").fill("browser-alpha");
    await page
        .locator("form")
        .filter({ has: page.getByRole("button", { name: "Create Workspace", exact: true }) })
        .getByRole("textbox", { name: "Name", exact: true })
        .fill("Browser Alpha");
    await page
        .getByRole("dialog", { name: "Add workspace", exact: true })
        .getByRole("button", { name: "Create Workspace", exact: true })
        .click();
    await acknowledgeOperation(page, "Workspace created");
    await expect(page.getByRole("article")).toContainText("Browser Alpha");
    const alpha = await selectedWorkspaceId(page);
    await page.getByRole("button", { name: "Add workspace", exact: true }).click();
    await page.getByLabel("Key").fill("browser-beta");
    await page
        .locator("form")
        .filter({ has: page.getByRole("button", { name: "Create Workspace", exact: true }) })
        .getByRole("textbox", { name: "Name", exact: true })
        .fill("Browser Beta");
    await page
        .getByRole("dialog", { name: "Add workspace", exact: true })
        .getByRole("button", { name: "Create Workspace", exact: true })
        .click();
    await acknowledgeOperation(page, "Workspace created");
    await expect(page.getByRole("article")).toContainText("Browser Beta");
    const beta = await selectedWorkspaceId(page);
    await chooseWorkspace(page, alpha);
    await expect(page.getByRole("article")).toContainText("Browser Alpha");
    await page.getByRole("tab", { name: "Members" }).click();
    const inviteButton = page.getByRole("button", { name: "Invite a member", exact: true });
    const inviteForm = page.getByRole("dialog", { name: "Invite a member", exact: true });
    const delivery = page.getByRole("dialog", { name: "Invitation link", exact: true });
    const openInvitation = async (email: string) => {
        await inviteButton.click();
        await inviteForm.getByRole("textbox", { name: "Email", exact: true }).fill(email);
        await expect(inviteForm.getByRole("combobox", { name: "Role", exact: true })).toContainText("Viewer");
    };
    const issueInvitation = async (workspaceId: string) => {
        const created = page.waitForResponse(
            (response) =>
                response.request().method() === "POST" &&
                new URL(response.url()).pathname === `/api/v1/workspaces/${workspaceId}/invitations`,
        );
        await inviteForm.getByRole("button", { name: "Create invitation", exact: true }).click();
        const receipt = await created;
        expect(receipt.status()).toBe(201);
        return (await receipt.json()).data.invitationUrl as string;
    };
    const confirmDelivery = async (expected: string) => {
        try {
            await acknowledgeOperation(page, "Invitation created");
            const link = delivery.getByRole("textbox", { name: "Invitation link", exact: true });
            expect((await link.inputValue()) === expected).toBe(true);
            await page.keyboard.press("Escape");
            await expect(delivery).toBeHidden();
        } catch (error) {
            await page.close();
            throw error;
        }
    };
    await openInvitation("workspace-viewer@example.com");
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
    const invitation = await issueInvitation(alpha);
    const retryWorkspace = page.getByRole("button", { name: "Retry Workspace", exact: true, includeHidden: true });
    await expect(retryWorkspace).toBeAttached();
    await confirmDelivery(invitation);
    await retryWorkspace.click();
    await expect(retryWorkspace).toBeHidden();
    await page.getByRole("tab", { name: "Basic information" }).click();
    await page.getByRole("tab", { name: "AI providers" }).click();
    await page.getByRole("tab", { name: "Members" }).click();
    await expect(delivery).toBeHidden();
    const pending = page
        .getByRole("table", { name: "Invitations", exact: true })
        .getByRole("row")
        .filter({ hasText: "workspace-viewer@example.com" });
    await expect(pending.getByRole("cell", { name: "Pending", exact: true })).toBeVisible();
    const viewerContext = await browser.newContext();
    const viewer = await viewerContext.newPage();
    await viewer.goto(invitation);
    await expect(viewer.getByRole("heading", { name: "Accept Workspace invitation" })).toBeVisible();
    expect(new URL(viewer.url()).hash).toBe("");
    await viewer.getByLabel("Create a new account").check();
    await viewer.getByLabel("Display name").fill("Workspace Viewer");
    await viewer.getByLabel("Password").fill("Viewer password 123!");
    await viewer.getByRole("button", { name: "Accept invitation" }).click();
    await acknowledgeOperation(viewer, "Invitation accepted.");
    await expect(viewer.getByRole("main").getByRole("status")).toContainText("Invitation accepted");
    await viewer.goto("/login");
    await expect(viewer.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await viewer.getByRole("textbox", { name: "Email" }).fill("workspace-viewer@example.com");
    await viewer.getByLabel("Password").fill("Viewer password 123!");
    await viewer.getByRole("button", { name: "Sign in" }).click();
    await expect(viewer.locator("dl")).toBeVisible();
    await viewer.getByRole("link", { name: "Workspace settings", exact: true }).click();
    await expect(viewer.getByRole("article")).toContainText("Browser Alpha");
    const viewerWorkspace = await viewer.request.get(`/api/v1/workspaces/${alpha}`);
    expect(viewerWorkspace.status()).toBe(200);
    expect((await viewerWorkspace.json()).data.role).toBe("VIEWER");
    await viewer.getByRole("tab", { name: "Members" }).click();
    await expect(viewer.getByRole("tabpanel", { name: "Members" })).toContainText("Workspace Viewer");
    await expect(viewer.getByRole("button", { name: "Invite a member", exact: true })).toHaveCount(0);
    await viewer.getByRole("tab", { name: "AI providers" }).click();
    await expect(viewer.getByRole("tabpanel", { name: "AI providers" })).toContainText(
        "Provider configuration is read-only.",
    );
    await expect(viewer.getByRole("button", { name: "Save provider" })).toHaveCount(0);
    await viewer.getByRole("tab", { name: "Basic information" }).click();
    await expect(viewer.getByRole("button", { name: "Rename Workspace" })).toHaveCount(0);
    await page.getByRole("tab", { name: "Basic information", exact: true }).click();
    await page.getByRole("tab", { name: "Members", exact: true }).click();
    const member = page
        .getByRole("table", { name: "Members", exact: true })
        .getByRole("row")
        .filter({ hasText: "workspace-viewer@example.com" });
    await expect(member).toHaveCount(1);
    await expect(member).toContainText("Workspace Viewer");
    await expect(member.getByRole("cell", { name: "Viewer", exact: true })).toBeVisible();
    await member.getByRole("button", { name: "Edit membership", exact: true }).click();
    const membership = page.getByRole("dialog", { name: "Edit membership", exact: true });
    await selectResourceOption(membership.getByRole("combobox", { name: "Role", exact: true }), "Editor");
    await membership.getByRole("button", { name: "Save member", exact: true }).click();
    await acknowledgeOperation(page, "Membership updated");
    await expect(member.getByRole("cell", { name: "Editor", exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("workspace-active.png"), fullPage: true });
    // 在切换空间前持有真实成员列表响应，使旧作用域请求仍在进行；浏览器必须因产品取消该请求而报告失败，旧空间的成员数据
    // 不能进入后来选择的 Beta，不能靠人工中断制造通过证据。
    const oldReceived = Promise.withResolvers<void>();
    const oldRelease = Promise.withResolvers<void>();
    const oldPath = (url: URL) =>
        url.pathname === "/api/v1/admin/users" &&
        url.searchParams.get("workspaceId") === alpha &&
        url.searchParams.get("q") === "workspace-viewer";
    let held: Promise<void> | undefined;
    const holdMembers = (route: Route) => {
        held = (async () => {
            const response = await route.fetch();
            try {
                expect(response.status()).toBe(200);
                oldReceived.resolve();
                await oldRelease.promise;
            } finally {
                // 浏览器自行取消旧空间请求后，只销毁真实旧响应。
                await response.dispose();
            }
        })();
        return held;
    };
    await page.route(oldPath, holdMembers);
    try {
        const abortedOld = page.waitForEvent("requestfailed", {
            predicate: (request) => oldPath(new URL(request.url())),
        });
        await page.getByRole("searchbox", { name: "Search users", exact: true }).fill("workspace-viewer");
        await oldReceived.promise;
        await chooseWorkspace(page, beta);
        expect((await abortedOld).failure()?.errorText).toContain("ERR_ABORTED");
    } finally {
        oldRelease.resolve();
        await held;
        await page.unroute(oldPath, holdMembers);
    }
    await expect(page.getByRole("heading", { name: "Workspaces: Browser Beta", level: 1 })).toBeVisible();
    await expect(member.getByRole("cell", { name: "Non-member", exact: true })).toBeVisible();
    await expect(member.getByRole("button", { name: "Edit membership", exact: true })).toHaveCount(0);
    // 已有账号通过邀请页的正常内联登录完成加入，令牌只保留在组件内存中；管理接口仅建立真实前置账号，后续接受邀请仍走
    // 独立浏览器上下文中的用户操作并核对地址栏。
    const csrf = (await (await page.request.get("/api/v1/auth/session")).json()).data.csrfToken;
    expect(
        (
            await page.request.post("/api/v1/admin/users", {
                headers: { Origin: testOrigin, "X-CSRF-Token": csrf },
                data: {
                    email: "existing-workspace@example.com",
                    displayName: "Existing Member",
                    password: "Existing password 123!",
                    systemAdmin: false,
                },
            })
        ).status(),
    ).toBe(201);
    await openInvitation("existing-workspace@example.com");
    const existingInvitation = await issueInvitation(beta);
    await confirmDelivery(existingInvitation);
    const existingContext = await browser.newContext();
    const existingPage = await existingContext.newPage();
    await existingPage.goto(existingInvitation);
    await expect(existingPage.getByRole("heading", { name: "Accept Workspace invitation" })).toBeVisible();
    expect(new URL(existingPage.url()).hash).toBe("");
    await existingPage.getByRole("textbox", { name: "Email" }).fill("existing-workspace@example.com");
    await existingPage.getByLabel("Password").fill("Existing password 123!");
    await existingPage.getByRole("button", { name: "Accept invitation" }).click();
    await acknowledgeOperation(existingPage, "Invitation accepted.");
    await expect(existingPage.getByRole("main").getByRole("status")).toContainText("Invitation accepted");
    const settingsLink = existingPage.getByRole("link", { name: "Open workspace settings to view your membership." });
    await expect(settingsLink).toHaveAttribute("href", "/workspaces?tab=members");
    await settingsLink.click();
    await expect(existingPage.getByRole("tab", { name: "Members" })).toHaveAttribute("aria-selected", "true");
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
    await page.getByRole("tab", { name: "Members" }).click();
    await expect(page.getByRole("button", { name: "Invite a member", exact: true })).toHaveCount(0);
    await page.screenshot({
        path: testInfo.outputPath("workspace.png"),
        fullPage: true,
    });
    await signOut(page);
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("workspace-viewer@example.com");
    await page.getByLabel("Password").fill("Viewer password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toContainText("Workspace Viewer");
    await page.getByRole("link", { name: "Workspace settings", exact: true }).click();
    await expect(page.getByRole("article")).toContainText("Browser Alpha");
    const menu = await openWorkspaceMenu(page);
    await expect(menu.getByRole("menuitemradio", { name: /Browser Alpha/ })).toBeChecked();
    await expect(menu.getByRole("menuitemradio", { name: /Browser Beta/ })).toHaveCount(0);
    await viewerContext.close();
});

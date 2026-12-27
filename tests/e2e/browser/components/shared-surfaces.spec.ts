import { expect, test } from "../../support/interactive-test";
import { expectTabContentGap } from "../support/console-controls";
import { consoleFixture, membership, pageData, workspace } from "../support/mock-console";

test.use({ viewport: { width: 1280, height: 800 } });

const settingsUrl = `/workspaces?tab=auth-credentials&workspaceId=${workspace.id}`;

for (const language of ["en", "zh"]) {
    test(`page tabs stay 12px below the breadcrumb across routes in ${language}`, async ({ page }) => {
        await consoleFixture(page, language);
        const main = page.getByRole("main");
        const breadcrumb = main.locator(".vq-breadcrumb");
        const tabs = main.getByRole("tablist").first();
        let top: number | undefined;
        for (const path of ["/runtimes", "/execution-plans", "/workspaces?tab=members", "/account"]) {
            await page.goto(path);
            await expect(tabs).toBeVisible();
            const choices = tabs.getByRole("tab");
            await expect(choices.nth(1)).toBeVisible();
            for (const index of [0, 1]) {
                const choice = choices.nth(index);
                await choice.click();
                await expect(choice).toHaveAttribute("aria-selected", "true");
                const [trail, row] = await Promise.all([breadcrumb.boundingBox(), tabs.boundingBox()]);
                if (!trail || !row) throw new Error(`Missing page navigation on ${path}`);
                top ??= row.y;
                expect(row.y - trail.y - trail.height, path).toBeCloseTo(12, 1);
                expect(row.y, path).toBeCloseTo(top, 1);
                await expectTabContentGap(tabs, main.getByRole("tabpanel").first());
            }
        }
    });

    test(`workspace tabs keep the first content aligned in ${language}`, async ({ page }) => {
        await consoleFixture(page, language);
        const permissions = ["view", "manage_environment", "manage_members", "manage_workspace", "manage_role_policy"];
        const roles = { OWNER: permissions, ADMIN: ["view"], EDITOR: ["view"], EXECUTOR: ["view"], VIEWER: ["view"] };
        await page.route(`**/workspaces/${workspace.id}`, (route) =>
            route.fulfill({ json: { ...membership(workspace), permissions } }),
        );
        await page.route(`**/workspaces/${workspace.id}/role-policy`, (route) =>
            route.fulfill({ json: { version: 1, permissions, roles, defaults: roles, ownerFixed: permissions } }),
        );
        await page.goto("/workspaces");
        const main = page.getByRole("main");
        const tabs = main.getByRole("tablist").first();
        const nested = main.getByRole("tablist").nth(1);
        for (const [label, first] of [
            [/^Basic information$|^基本信息$/, ".vq-workspace-overview"],
            [/^Members$|^成员$/, ".vq-settings-tab-header"],
            [/^Authentication and credentials$|^认证与凭证$/, ".vq-identity-manager .vq-default-tabs"],
            [/^AI providers$|^AI 提供方$/i, ".vq-workspace-table-heading"],
            [/^Agent settings$|^Agent 设置$/, ".vq-ai-request-group"],
            [/^Role permissions$|^角色权限$/, ".vq-role-policy .vq-default-tabs"],
            [/^Evidence sources$|^证据来源$/, ".vq-test-evidence-policy"],
        ] as const) {
            await tabs.getByRole("tab", { name: label }).click();
            await expectTabContentGap(tabs, main.locator(first).first());
            const options = nested.getByRole("tab");
            for (const option of await options.all()) {
                await option.click();
                await expectTabContentGap(nested, main.getByRole("tabpanel").nth(1));
            }
        }
    });
}

test("console page containers are invisible in both themes", async ({ page }) => {
    test.setTimeout(90_000);
    await consoleFixture(page);
    await page.route(`**/workspaces/${workspace.id}/quality/dashboard?*`, (route) =>
        route.fulfill({
            json: {
                days: 30,
                startDay: "2026-01-01",
                asOf: "2026-01-30T10:00:00Z",
                runs: { total: 0, finished: 0, passed: 0, failed: 0, unstable: 0 },
                manual: { total: 0, passed: 0, failed: 0, blocked: 0 },
                defects: { total: 0, open: 0, inProgress: 0, readyForRetest: 0, closed: 0 },
                requirements: { total: 0, linked: 0 },
                trend: [],
            },
        }),
    );
    const workspaceQuery = `workspaceId=${workspace.id}`;
    const routes = [
        "/account",
        "/admin/users",
        settingsUrl,
        `/resources/datasets?${workspaceQuery}`,
        `/resources/datasets/33333333-3333-4333-8333-333333333333?${workspaceQuery}`,
        `/quality/dashboard?${workspaceQuery}`,
        `/reports?${workspaceQuery}`,
        "/notifications",
    ];
    for (const path of routes) {
        await page.goto(path);
        const surface = page.locator(
            path === "/account"
                ? ".vq-account [role='tabpanel'] .vq-profile"
                : path.startsWith("/quality/dashboard")
                  ? ".vq-quality-dashboard"
                  : ".vq-content-inner > .panel",
        );
        await expect(surface, path).toBeVisible();
        for (const theme of ["light", "dark"]) {
            await page.locator("html").evaluate((element, theme) => (element.dataset.theme = theme), theme);
            await expect(surface, `${path} (${theme})`).toHaveCSS("border-width", "0px");
            await expect(surface, `${path} (${theme})`).toHaveCSS("box-shadow", "none");
            await expect(surface, `${path} (${theme})`).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
            await expect(surface, `${path} (${theme})`).toHaveCSS("padding", "0px");
        }
    }
    await expect(page.locator(".vq-data-table")).toHaveCSS("border-width", "1px");
});

for (const grants of [[], ["edit"], ["download"], ["edit", "download"]]) {
    test(`identity grants separate editing from export · ${grants.join("+") || "read only"}`, async ({ page }) => {
        await consoleFixture(page, "en", "ADMIN", ["view", "manage_environment", ...grants]);
        const summary = { versionId: "a0000000-0000-4000-8000-000000000001", revoked: false };
        const configuration = { kind: "HTTP_BEARER", identityPath: "/me", identityPointer: "/id" };
        const credential = { ...summary, secretRef: "demo", allowedIdentityIds: ["reader"] };
        for (const [endpoint, row] of [
            ["auth-adapters", { ...summary, configuration }],
            ["credentials", credential],
        ] as const) {
            await page.route(`**/${endpoint}?*`, (route) => {
                const size = Number(new URL(route.request().url()).searchParams.get("size"));
                return route.fulfill({ json: { ...pageData([row]), size } });
            });
        }
        await page.goto(settingsUrl);
        for (const [tab, submit] of [
            ["Authentication adapters", "Create adapter version"],
            ["Credential versions", "Save credential version"],
        ] as const) {
            await page.getByRole("tab", { name: tab, exact: true }).click();
            const panel = page.getByRole("tabpanel", { name: tab, exact: true });
            await expect(panel.getByRole("table")).toContainText("Active");
            const download = panel.getByRole("button", { name: "Download", exact: true });
            await expect(download).toBeEnabled({ enabled: grants.includes("download") });
            if (grants.includes("download")) {
                const pending = page.waitForEvent("download");
                await download.press("Enter");
                const file = await pending;
                expect(file.suggestedFilename()).toMatch(/\.xlsx$/);
                expect(await file.failure()).toBeNull();
            }
            const editable = Number(grants.includes("edit"));
            await expect(panel.getByRole("button", { name: submit, exact: true })).toHaveCount(editable);
            await expect(panel.getByRole("button", { name: /Revoke/ })).toHaveCount(editable);
            if (tab === "Credential versions") {
                await expect(panel.locator("input[type=password]")).toHaveCount(editable);
            }
        }
        if (!grants.includes("edit")) {
            await expect(page.locator(".vq-identity-manager")).toContainText("Edit permission");
            await expect(page.locator(".vq-identity-manager")).not.toContainText("Archived");
        }
    });
}

test("credential forms forget unsaved values when edit access is revoked or the workspace is archived", async ({
    page,
}) => {
    const permissions = ["view", "manage_environment", "edit"];
    await consoleFixture(page, "en", "ADMIN", permissions);
    let archived = false;
    await page.route(`**/workspaces/${workspace.id}`, (route) =>
        route.fulfill({ json: { ...membership(workspace), permissions, archived } }),
    );
    await page.goto(settingsUrl);
    const manager = page.locator(".vq-identity-manager");
    const form = manager.getByRole("tab", { name: "Credential versions" });
    const secret = manager.locator("input[type=password]");
    const refocus = () => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    for (const reason of ["permission", "archived"]) {
        await form.click();
        await expect(secret).toHaveValue("");
        await secret.fill("fixture draft");
        if (reason === "permission") permissions.pop();
        else archived = true;
        await refocus();
        await expect(manager).toContainText(archived ? "Archived Workspaces" : "Edit permission");
        await form.click();
        await expect(secret).toHaveCount(0);
        if (reason === "permission") permissions.push("edit");
        else archived = false;
        await refocus();
        await expect(manager.getByText(/Archived Workspaces|Edit permission/)).toHaveCount(0);
    }
    await form.click();
    await expect(secret).toHaveValue("");
});

test("credential export stops when list access remains but download access expires", async ({ page }) => {
    const grants = ["view", "manage_environment", "download"];
    await consoleFixture(page, "en", "ADMIN", grants);
    const downloads: string[] = [];
    page.on("download", (file) => downloads.push(file.suggestedFilename()));
    let revoked = false;
    await page.route("**/credentials?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        const size = Number(params.get("size"));
        const number = Number(params.get("page"));
        if (size === 100 && number === 2 && !revoked) {
            grants.pop();
            revoked = true;
        }
        const start = (number - 1) * size;
        const items = Array.from({ length: Math.min(size, 101 - start) }, (_, i) => ({
            versionId: "a0000000-0000-4000-8000-" + String(start + i).padStart(12, "0"),
            secretRef: "demo",
            allowedIdentityIds: ["reader"],
            revoked: false,
        }));
        return route.fulfill({ json: { items, page: number, size, total: 101, totalPages: Math.ceil(101 / size) } });
    });
    await page.goto(settingsUrl);
    await page.getByRole("tab", { name: "Credential versions" }).click();
    const panel = page.getByRole("tabpanel", { name: "Credential versions" });
    await panel.getByRole("button", { name: "Download", exact: true }).click();
    await expect(panel.getByRole("alert")).toContainText("Could not export all rows");
    expect(revoked).toBe(true);
    expect(downloads).toEqual([]);
    await expect(panel.getByRole("table").locator("tbody tr")).toHaveCount(10);
});

test("authentication adapters use the shared table columns and frame in both themes", async ({ page }) => {
    await consoleFixture(page);
    const versionId = "a0000000-0000-4000-8000-000000000001";
    await page.route("**/auth-adapters?*", (route) =>
        route.fulfill({
            json: pageData([
                {
                    versionId,
                    configuration: {
                        kind: "HTTP_BEARER",
                        identityPath: `/api/${"wide-path-".repeat(18)}`,
                        identityPointer: "/identity",
                    },
                    revoked: false,
                },
            ]),
        }),
    );
    await page.goto(settingsUrl);
    const table = page.getByRole("table", { name: /^(Authentication adapter versions|认证适配器固定版本)$/ });
    const row = table.locator("tbody tr");
    await expect(row.getByRole("cell").first()).toHaveText("1");
    await expect(row.getByRole("cell").nth(1)).toHaveText("HTTP_BEARER");
    await expect(row.getByRole("cell")).toHaveCount(7);
    await expect(row).toHaveCSS("height", "48px");
    const actions = row.getByRole("cell").last();
    const viewport = table.locator("..");
    const frame = viewport.locator("..");
    for (const [language, theme, actionLabel] of [
        ["en", "light", "Actions"],
        ["zh", "dark", "操作"],
    ] as const) {
        await page.evaluate(
            ([language, theme]) => {
                document.documentElement.dataset.theme = theme;
                window.dispatchEvent(new StorageEvent("storage", { key: "veriq.language", newValue: language }));
            },
            [language, theme],
        );
        const currentTable = frame.getByRole("table");
        const header = currentTable.getByRole("columnheader", { name: actionLabel, exact: true });
        await expect(header).toBeEmpty();
        await expect(header).toHaveCSS(
            "background-color",
            await header.evaluate(
                (element) =>
                    getComputedStyle(
                        element.previousElementSibling ??
                            (() => {
                                throw new Error("Missing test fixture");
                            })(),
                    ).backgroundColor,
            ),
        );

        await viewport.evaluate((element) => (element.scrollLeft = 0));
        const numberBefore = await row.getByRole("cell").first().boundingBox();
        const typeBefore = await row.getByRole("cell").nth(1).boundingBox();
        const actionBefore = await actions.boundingBox();
        const box = await viewport.boundingBox();
        const frameBox = await frame.boundingBox();
        if (!box || !frameBox || !actionBefore || !numberBefore || !typeBefore) throw new Error("Table is incomplete");
        expect(box.width).toBeCloseTo(frameBox.width - 2, 0);
        expect(actionBefore.x + actionBefore.width).toBeCloseTo(box.x + box.width, 0);
        expect(await viewport.evaluate((element) => element.scrollWidth)).toBeGreaterThan(box.width + 100);
        await viewport.evaluate((element) => (element.scrollLeft = element.scrollWidth));
        await expect(row.getByText(versionId.slice(-12))).toBeInViewport();
        expect((await row.getByRole("cell").first().boundingBox())?.x).toBeCloseTo(numberBefore.x, 0);
        expect((await row.getByRole("cell").nth(1).boundingBox())?.x).toBeCloseTo(typeBefore.x, 0);
        expect((await actions.boundingBox())?.x).toBeCloseTo(actionBefore.x, 0);

        const revoke = actions.getByRole("button", { name: /^(Revoke|撤销)$/ });
        const transparent = "rgba(0, 0, 0, 0)";
        await expect(revoke).toHaveCSS("color", theme === "light" ? "rgb(154, 36, 28)" : "rgb(255, 180, 171)");
        await row.getByRole("cell").nth(1).hover();
        await expect(revoke).toHaveCSS("background-color", transparent);
        await revoke.hover();
        await expect(revoke).not.toHaveCSS("background-color", transparent);
    }
});

test("the header Agent stays open and reserves space from 1920 pixels", async ({ page }) => {
    await consoleFixture(page);
    const providerId = "b0000000-0000-4000-8000-000000000001";
    const session = {
        id: "b0000000-0000-4000-8000-000000000002",
        workspaceId: workspace.id,
        title: "Example conversation",
        archived: false,
        createdAt: "2026-01-01T00:00:00Z",
    };
    await page.route("**/agent/settings", (route) =>
        route.fulfill({
            json: {
                defaultProviderId: providerId,
                agentProviderId: null,
                resolvedProviderId: providerId,
                providerStatus: "READY",
            },
        }),
    );
    await page.route("**/agent/sessions?*", (route) =>
        route.fulfill({
            json: pageData(new URL(route.request().url()).searchParams.get("archived") === "true" ? [] : [session]),
        }),
    );
    await page.route(`**/agent/sessions/${session.id}`, (route) => route.fulfill({ json: session }));
    await page.goto(settingsUrl);
    const trigger = page.getByRole("button", { name: "Open Agent window", exact: true });
    const header = page.getByRole("banner");
    const main = page.getByRole("main");
    await expect(trigger).toBeVisible();
    const sidebar = page.getByRole("complementary").first();
    await expect(trigger).toHaveText("Open Agent window");
    await expect(trigger).toHaveCSS("height", "36px");
    await expect(trigger).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(trigger).toHaveCSS("border-top-width", "0px");
    await expect(trigger).toHaveCSS("box-shadow", "none");
    await expect(trigger.locator("use")).toHaveAttribute("href", /#agent-assistant$/);
    await trigger.click();
    const closeTrigger = page.getByRole("button", { name: "Close Agent window", exact: true });
    await expect(closeTrigger).toHaveText("Close Agent window");
    await expect(closeTrigger).toHaveAttribute("aria-expanded", "true");
    await expect(closeTrigger.locator("use")).toHaveAttribute("href", /#agent-assistant$/);
    const agent = page.getByRole("dialog", { name: "Agent", exact: true });
    await expect(agent).toBeFocused();
    await expect(agent).toHaveCSS("border-radius", "16px");
    await expect(agent.getByRole("button", { name: /^(Full width|Minimum width)$/ })).toHaveCount(0);
    await agent.getByRole("button", { name: "Session history", exact: true }).click();
    await agent.getByRole("button", { name: session.title, exact: true }).click();
    const composer = agent.getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("Draft stays visible");
    const sidebarWidth = (await sidebar.boundingBox())?.width;
    for (const width of [1280, 1919, 1920, 2048, 1920]) {
        await page.setViewportSize({ width, height: 800 });
        const dark = width >= 1920;
        await page.evaluate((dark) => (document.documentElement.dataset.theme = dark ? "dark" : "light"), dark);
        await expect(agent).toHaveCSS("background-color", dark ? "rgb(26, 34, 49)" : "rgb(255, 255, 255)");
        const box = await agent.boundingBox();
        const banner = await header.boundingBox();
        const content = await main.boundingBox();
        if (!box || !banner || !content) throw new Error("Agent panel or console layout is missing");
        expect(box.width).toBe(450);
        expect(box.y).toBeGreaterThan(banner.y + banner.height);
        expect(box.x + box.width).toBeCloseTo(banner.x + banner.width - 16, 0);
        expect(content.x + content.width).toBeCloseTo(width >= 1920 ? box.x : banner.x + banner.width, 0);
        expect((await sidebar.boundingBox())?.width).toBe(sidebarWidth);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        await expect(composer).toHaveValue("Draft stays visible");
    }
    const resize = agent.getByRole("separator", { name: "Resize Agent window", exact: true });
    await expect(resize).toHaveAttribute("aria-valuemin", "450");
    const reservedWidth = (await main.boundingBox())?.width;
    const dragHeight = async (distance: number) => {
        const grip = await resize.boundingBox();
        if (!grip) throw new Error("The Agent height handle must be visible");
        const x = grip.x + grip.width / 2;
        const y = grip.y + grip.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x, y + distance, { steps: 5 });
        await page.mouse.up();
    };
    await dragHeight(-300);
    await expect(agent).toHaveCSS("height", "450px");
    await dragHeight(-120);
    await expect(agent).toHaveCSS("height", "450px");
    expect((await main.boundingBox())?.width).toBe(reservedWidth);
    await dragHeight(120);
    await expect(agent).toHaveCSS("height", "570px");
    await expect(resize).toHaveAttribute("aria-valuenow", "570");
    await resize.press("Home");
    await expect(agent).toHaveCSS("height", "450px");
    await resize.press("ArrowDown");
    await expect(agent).toHaveCSS("height", "466px");
    await resize.press("End");
    const stretched = await agent.boundingBox();
    if (!stretched) throw new Error("The Agent window must remain open after resizing");
    expect(stretched.height).toBeGreaterThan(680);
    expect(stretched.y + stretched.height).toBeLessThanOrEqual(800);
    expect(stretched.width).toBe(450);
    expect((await main.boundingBox())?.width).toBe(reservedWidth);
    await main.focus();
    await expect(main).toBeFocused();
    await expect(agent).toBeVisible();
    await main.getByRole("navigation", { name: "Breadcrumb" }).click();
    await expect(agent).toBeVisible();
    await expect(composer).toHaveValue("Draft stays visible");
    await page.evaluate(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: "veriq.language", newValue: "zh" }));
    });
    const localized = page.getByRole("dialog", { name: "Agent", exact: true });
    await expect(localized).toBeVisible();
    const localizedClose = page.getByRole("button", { name: "关闭 Agent 窗口", exact: true });
    await expect(localizedClose).toHaveText("关闭 Agent 窗口");
    await localizedClose.click();
    await expect(localized).toHaveCount(0);
    const localizedTrigger = page.getByRole("button", { name: "打开 Agent 窗口", exact: true });
    await expect(localizedTrigger).toHaveAttribute("aria-expanded", "false");
    await expect(localizedTrigger).toHaveText("打开 Agent 窗口");
    await page.setViewportSize({ width: 1919, height: 800 });
    await localizedTrigger.click();
    await expect(localized).toBeVisible();
    const localizedPicker = localized.getByRole("button", { name: "会话历史", exact: true });
    await localizedPicker.click();
    await localized.getByRole("button", { name: session.title, exact: true }).click();
    const localizedComposer = localized.getByRole("textbox", { name: "消息", exact: true });
    await localizedComposer.fill("Unsent draft\nSecond line");
    await localized.locator('input[type="file"]').setInputFiles({
        name: "draft.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Unsent attachment"),
    });
    await expect(localized.getByText("draft.txt", { exact: true })).toBeVisible();
    await main.focus();
    await expect(localized).toHaveCount(0);
    await expect(main).toBeFocused();
    await localizedTrigger.click();
    await expect(localized.locator(".vq-agent-thread-title")).toHaveText(session.title);
    await expect(localizedComposer).toHaveValue("Unsent draft\nSecond line");
    await expect(localized.getByText("draft.txt", { exact: true })).toBeVisible();
    await localizedComposer.fill("");
    await main.getByRole("navigation", { name: "面包屑导航" }).click();
    await expect(localized).toHaveCount(0);
    await localizedTrigger.click();
    await expect(localized.locator(".vq-agent-thread-title")).toHaveText(session.title);
    await expect(localizedComposer).toHaveValue("");
    await expect(localized.getByText("draft.txt", { exact: true })).toBeVisible();
    await localizedClose.click();
    await localizedTrigger.click();
    // Reopening selects the latest server conversation, but explicit close clears the local draft.
    await expect(localized.locator(".vq-agent-thread-title")).toHaveText(session.title);
    await expect(localized.getByText("draft.txt", { exact: true })).toHaveCount(0);
    await expect(localizedComposer).toHaveValue("");
});

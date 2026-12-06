/**
 * Use the real workspace, resources, and conversation settings to check the right drawer's width, layout,
 * and focus, without calling a model or replacing the application's network responses.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { editorScope } from "../support/editor-fixture";
import { chooseLanguage, chooseWorkspace } from "../support/console-controls";
import { installed } from "../support/install-console";

const viewport = { width: 1440, height: 900 };
test.use({ viewport });

/**
 * After the fixture detail becomes a standalone page, the drawer width control no longer appears; content
 * tab switching still preserves unsaved input and can return to the corresponding list.
 */
test("fixture details retain drafts on the standalone page", async ({ page }) => {
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `sheet-resource-${randomUUID()}`);
    const name = "Drawer fixture";
    const created = await page.request.post(`/api/v1/workspaces/${workspaceId}/resources`, {
        headers,
        data: {
            kind: "FIXTURE",
            name,
            key: "drawer_fixture",
            content: {
                kind: "FIXTURE",
                document: {
                    schemaVersion: "1.0",
                    prepare: { method: "POST", path: "/prepare" },
                    query: { method: "GET", path: "/query" },
                    cleanup: { method: "POST", path: "/cleanup" },
                    inputSchema: { type: "object" },
                    outputSchema: { type: "object" },
                    ttlSeconds: 1800,
                },
            },
        },
    });
    expect(created.status()).toBe(201);
    await page.goto("/resources/fixtures");
    await chooseWorkspace(page, workspaceId);
    const details = page
        .getByRole("table")
        .getByRole("link", { name: "Details for Drawer fixture (drawer_fixture)", exact: true });
    await details.press("Enter");
    await expect(page.getByRole("heading", { name, level: 1, exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const value = page.getByRole("textbox", { name: "Prepare path", exact: true });
    await value.fill("/unsaved");
    await page.getByRole("tab", { name: "Content (JSON)", exact: true }).click();
    await page.getByRole("tab", { name: "Content (Form)", exact: true }).click();
    await expect(value).toHaveValue("/unsaved");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole("navigation", { name: "Breadcrumb", exact: true }).getByRole("link").last().click();
    await expect(page).toHaveURL("/resources/fixtures");
    await details.press("Enter");
    await expect(value).toHaveValue("/prepare");
});

test("Test Agent restores main width when its fixed panel closes", async ({ page }) => {
    await installed(page);
    const { workspaceId } = await editorScope(page, `panel-agent-${randomUUID()}`);
    await chooseWorkspace(page, workspaceId);
    const trigger = page.getByRole("banner").getByRole("button", { name: "Open Agent window", exact: true });
    const panel = page.getByRole("dialog", { name: "Test Agent", exact: true });
    const main = page.locator("#main-content");
    const sidebar = page.locator("#vq-sidebar");
    await page.setViewportSize({ width: 1920, height: viewport.height });
    const originalWidth = (await main.boundingBox())?.width;
    const sidebarWidth = (await sidebar.boundingBox())?.width;
    await trigger.press("Enter");
    await expect(panel).toHaveCSS("width", "450px");
    const panelBox = await panel.boundingBox();
    const contentBox = await main.boundingBox();
    if (!panelBox || !contentBox || originalWidth === undefined) throw new Error("Agent panel layout is missing");
    expect(contentBox.x + contentBox.width).toBeCloseTo(panelBox.x, 0);
    expect((await sidebar.boundingBox())?.width).toBe(sidebarWidth);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect((await main.boundingBox())?.width).toBe(originalWidth);

    await chooseLanguage(page, "zh");
    const localizedTrigger = page.getByRole("banner").getByRole("button", { name: "打开 Agent 窗口", exact: true });
    await localizedTrigger.press("Enter");
    const localizedClose = page.getByRole("banner").getByRole("button", { name: "关闭 Agent 窗口", exact: true });
    await expect(localizedClose).toHaveText("关闭 Agent 窗口");
    await localizedClose.press("Enter");
    await expect(localizedTrigger).toHaveText("打开 Agent 窗口");
});

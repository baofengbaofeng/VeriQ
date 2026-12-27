import { inspectMenus } from "./drill-down";
import { test, expect } from "../../support/interactive-test";
import { consoleFixture, membership, pageData, workspace } from "../support/mock-console";
import { inspectFieldFrames, inspectGeometry } from "./geometry";
import { inspect } from "./inspect";

for (const language of ["zh", "en"]) {
    for (const theme of ["light", "dark"]) {
        test("skill file alignment · " + language + " " + theme, async ({ page }, info) => {
            await consoleFixture(page, language);
            await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), theme);
            const versionId = "33333333-3333-4333-8333-333333333333";
            const skill = {
                versionId,
                name: "Review",
                code: "REVIEW",
                revision: 1,
                enabled: true,
                shared: true,
                uses: 0,
            };
            const files = {
                "SKILL.md": "# Review",
                "README.md": "# Notes",
                "references/checklist.md": "# Checklist",
                "references/report.md": "# Report",
                "references/stacks.md": "# Stacks",
                "references/tools.md": "# Tools",
                "scripts/distributed_signals.py": "pass",
                "scripts/review_tools.py": "pass",
                "scripts/stack_inventory.py": "pass",
            };
            const manifest = {
                files: Object.entries(files).map(([path, content]) => ({
                    path,
                    script: path.endsWith(".py"),
                    size: content.length,
                })),
            };
            await page.route("**/workspaces/*/skills?*", (route) => route.fulfill({ json: pageData([skill]) }));
            await page.route("**/workspaces/*/skills/" + versionId, (route) =>
                route.fulfill({ json: { files, manifest } }),
            );
            await page.goto("/workspaces?tab=agent-settings");
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
            await page.getByRole("button", { name: language === "zh" ? "查看" : "View", exact: true }).click();
            const dialog = page.getByRole("dialog", { name: skill.name });
            const tree = dialog.getByRole("navigation");
            await expect(tree.getByRole("button")).toHaveCount(9);
            await page.evaluate(() => document.fonts.ready);
            expect.soft(await page.evaluate(inspectGeometry)).toEqual([]);
            const tools = tree.getByRole("button", { name: "references/tools.md" });
            await tools.press("Enter");
            await expect(tools).toHaveAttribute("aria-current", "true");
            await tree.getByRole("button", { name: "references/report.md" }).hover();
            await dialog.screenshot({ path: info.outputPath("tree.png") });
            expect(await page.evaluate(inspectGeometry)).toEqual([]);
            expect(await tree.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
        });

        test("navigation, list and dialog · " + language + " " + theme, async ({ page }, info) => {
            await consoleFixture(page, language);
            await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), theme);
            await page.goto("/resources/cases");
            const create = page.getByRole("button", { name: /^(新建用例|Create (test )?case|New (test )?case)$/i });
            await expect(create).toBeVisible();
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
            await expect(page.locator("main table tbody tr")).toHaveCount(1);
            const nav = page.locator(".vq-sidebar .vq-nav");
            const current = nav.locator('[aria-current="page"]');
            await expect(current).toBeInViewport({ ratio: 1 });
            const selected = await current.evaluate((el) => getComputedStyle(el).backgroundColor);
            const other = nav.locator('.vq-nav-item[aria-expanded="true"]:not([data-current])').first();
            await expect(other).toBeAttached();
            await expect(other).not.toHaveCSS("background-color", selected);
            const toolbar = page.locator("main .vq-data-table-toolbar");
            await expect(toolbar.locator("button[aria-haspopup=dialog]").and(create)).toHaveCount(1);
            for (const [width, height] of [
                [1280, 800],
                [1440, 900],
                [1920, 1080],
            ]) {
                await page.setViewportSize({ width, height });
                await page.evaluate(() => document.fonts.ready.then(() => true));
                expect(await toolbar.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(58);
                const sample = await inspect(page, width === 1280);
                await info.attach(String(width), { body: JSON.stringify(sample), contentType: "application/json" });
                expect.soft(sample.issues).toEqual([]);
                expect.soft(sample.violations).toEqual([]);
            }
            await inspectMenus(page, async (state, open) => {
                await open();
                const menu = await inspect(page);
                expect.soft(menu.issues, state).toEqual([]);
                expect.soft(menu.violations, state).toEqual([]);
            });
            await create.press("Enter");
            const dialog = page.getByRole("dialog");
            await expect(dialog).toBeVisible();
            const form = await inspect(page);
            expect.soft(form.issues).toEqual([]);
            expect.soft(form.violations).toEqual([]);
            await page.keyboard.press("Escape");
            await expect(dialog).toBeHidden();
            await expect(create).toBeFocused();
            await page.setViewportSize({ width: 1024, height: 800 });
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
        });
    }
}

test("English workspace tabs fit the content surface at minimum width", async ({ page }) => {
    await consoleFixture(page, "en");
    await page.route("**/api/v1/workspaces/" + workspace.id, (route) =>
        route.fulfill({
            json: { ...membership(workspace), permissions: ["view", "manage_workspace", "manage_role_policy"] },
        }),
    );
    await page.goto("/workspaces");
    const tabs = page.getByRole("tablist", { name: "Workspace settings" });
    await expect(tabs.getByRole("tab")).toHaveCount(8);
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const main = page.locator("main");
    expect(await main.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    const first = tabs.getByRole("tab").first();
    await first.press("End");
    const last = tabs.getByRole("tab").last();
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport({ ratio: 1 });
    await expect(first).toHaveAttribute("aria-selected", "true");
});

test("authentication and credential selectors match their adjacent input frames", async ({ page }) => {
    async function checkSection(name: string) {
        const panel = page.getByRole("tabpanel", { name, exact: true });
        await expect(panel.getByRole("heading", { name, exact: true })).toHaveCount(0);
        const bounds = await panel.boundingBox();
        if (!bounds) throw new Error("Missing identity panel");
        for (const area of [panel.locator("form"), panel.locator(".vq-data-table")]) {
            await expect(area).toBeVisible();
            const box = await area.boundingBox();
            if (!box) throw new Error("Missing identity content");
            expect(Math.abs(box.x - bounds.x)).toBeLessThanOrEqual(1);
            expect(Math.abs(box.width - bounds.width)).toBeLessThanOrEqual(1);
        }
    }
    await consoleFixture(page);
    await page.goto(`/workspaces?tab=auth-credentials&workspaceId=${workspace.id}`);
    const adapter = page.getByRole("tabpanel", { name: "Authentication adapters", exact: true });
    await expect(adapter.getByRole("combobox", { name: "Type", exact: true })).toBeVisible();
    await expect(adapter.getByRole("textbox", { name: "Identity path", exact: true })).toBeVisible();
    await checkSection("Authentication adapters");
    expect(await adapter.evaluate(inspectFieldFrames)).toEqual([]);

    await page.getByRole("tab", { name: "Credential versions", exact: true }).click();
    const panel = page.getByRole("tabpanel", { name: "Credential versions", exact: true });
    await expect(panel.getByRole("combobox", { name: "Operation", exact: true })).toBeVisible();
    const type = panel.getByRole("combobox", { name: "Credential type", exact: true });
    await expect(type).toBeVisible();
    expect(await panel.evaluate(inspectFieldFrames)).toEqual([]);
    await type.press("ArrowDown");
    await page.getByRole("option", { name: "HTTP_SESSION", exact: true }).click();
    await expect(panel.getByRole("textbox", { name: "Username", exact: true })).toBeVisible();
    await checkSection("Credential versions");
    expect(await panel.evaluate(inspectFieldFrames)).toEqual([]);
});

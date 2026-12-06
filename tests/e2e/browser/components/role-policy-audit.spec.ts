import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { acknowledgeOperation, editorScope, test } from "../support/editor-fixture";
import { chooseLanguage, chooseWorkspace } from "../support/console-controls";
import { installed } from "../support/install-console";

test("edits a role and finds the recorded change in the authorized audit", async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    const { workspaceId } = await editorScope(page, `role-policy-${randomUUID()}`, "/workspaces");
    await page.getByRole("tab", { name: "Role permissions", exact: true }).click();
    const panel = page.getByRole("tabpanel", { name: "Role permissions", exact: true });
    await expect(panel.getByRole("checkbox", { name: "Manage role permissions", exact: true })).toBeDisabled();
    await expect(panel.getByRole("heading", { name: "Role permissions", exact: true })).toHaveCount(0);
    await expect(panel.locator(".vq-role-policy")).toHaveCSS("border-top-width", "0px");
    const roleTabs = page.getByRole("tablist", { name: /^(Role|角色)$/ });

    for (const [language, width, minColumns] of [
        ["en", 1280, 2],
        ["zh", 1280, 2],
    ] as const) {
        if (language === "zh") await chooseLanguage(page, "zh");
        await page.setViewportSize({ width, height: 800 });
        await expect(roleTabs).toHaveAttribute("aria-orientation", "vertical");
        await expect(roleTabs.getByRole("tab")).toHaveText(
            language === "en"
                ? ["Owner", "Administrator", "Editor", "Executor", "Viewer"]
                : ["所有者", "管理员", "编辑者", "执行者", "查看者"],
        );
        const name = /^(Permissions for the selected role|所选角色的权限)$/;
        const group = page.getByRole("group", { name });
        const heading = page.getByRole("heading", { name });
        await expect(heading).toBeVisible();
        await expect(group).toHaveCSS("border-top-width", "0px");
        const [tabsBox, groupBox, headingBox] = await Promise.all([
            roleTabs.boundingBox(),
            group.boundingBox(),
            heading.boundingBox(),
        ]);
        if (!tabsBox || !groupBox || !headingBox) throw new Error("Expected visible role tabs, title and permissions");
        expect(groupBox.y).toBeGreaterThanOrEqual(headingBox.y + headingBox.height);
        expect(groupBox.x).toBeGreaterThanOrEqual(tabsBox.x + tabsBox.width);
        const layout = await group.evaluate((fieldset) => {
            const form = fieldset.closest("form");
            if (!form) throw new Error("Expected the permissions form");
            const styles = getComputedStyle(form);
            const frame = form.getBoundingClientRect();
            const bounds = fieldset.getBoundingClientRect();
            const contentLeft = frame.left + parseFloat(styles.borderLeftWidth) + parseFloat(styles.paddingLeft);
            const contentRight = frame.right - parseFloat(styles.borderRightWidth) - parseFloat(styles.paddingRight);
            return {
                leftGap: bounds.left - contentLeft,
                rightGap: contentRight - bounds.right,
                columns: new Set(Array.from(fieldset.querySelectorAll("label"), (label) => label.offsetLeft)).size,
                overflow: fieldset.scrollWidth - fieldset.clientWidth,
            };
        });
        expect(Math.abs(layout.leftGap)).toBeLessThanOrEqual(1);
        expect(Math.abs(layout.rightGap)).toBeLessThanOrEqual(1);
        expect(layout.columns).toBeGreaterThanOrEqual(minColumns);
        expect(layout.overflow).toBeLessThanOrEqual(1);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => localStorage.setItem("veriq.language", "en"));
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await chooseWorkspace(page, workspaceId);

    const ownerTab = roleTabs.getByRole("tab", { name: "Owner", exact: true });
    const viewerTab = roleTabs.getByRole("tab", { name: "Viewer", exact: true });
    await ownerTab.press("End");
    await expect(viewerTab).toBeFocused();
    await expect(ownerTab).toHaveAttribute("aria-selected", "true");
    await viewerTab.press("Enter");
    const viewer = panel.getByRole("tabpanel", { name: "Viewer", exact: true });
    const ownerGrant = viewer.getByRole("checkbox", { name: "Perform owner operations", exact: true });
    await expect(ownerGrant).toBeDisabled();
    await expect(ownerGrant).not.toBeChecked();
    const grant = viewer.getByRole("checkbox", { name: "Edit Workspace resources", exact: true });
    await expect(grant).not.toBeChecked();
    await grant.check();
    await roleTabs.getByRole("tab", { name: "Executor", exact: true }).click();
    const executor = panel.getByRole("tabpanel", { name: "Executor", exact: true });
    await expect(executor.getByRole("checkbox", { name: "Edit Workspace resources", exact: true })).not.toBeChecked();
    await viewerTab.click();
    await expect(grant).toBeChecked();

    const policyPath = `/api/v1/workspaces/${workspaceId}/role-policy`;
    await panel.getByRole("button", { name: "Save permissions", exact: true }).click();
    await acknowledgeOperation(page, "Role permissions saved");
    const policy = await page.request.get(policyPath);
    expect(policy.ok(), await policy.text()).toBe(true);
    expect((await policy.json()).data.roles.VIEWER).toContain("edit");

    await page.goto(`/reports?workspaceId=${workspaceId}`);
    await page.getByText("Workspace audit", { exact: true }).click();
    await page.getByRole("link", { name: "Open operation audit", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Operation audit", exact: true })).toBeFocused();
    const search = page.getByRole("searchbox", { name: "Search audit operations", exact: true });
    const filtered = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname.endsWith("/audit") && url.searchParams.get("q") === "workspace.role_policy_updated";
    });
    await search.fill("workspace.role_policy_updated");
    const auditResponse = await filtered;
    expect(auditResponse.ok()).toBe(true);
    const { data } = await auditResponse.json();
    expect(data.daily).toEqual(expect.arrayContaining([expect.objectContaining({ count: 1 })]));
    const audit = page.getByRole("table", { name: "Operation audit", exact: true });
    await expect(audit.getByRole("cell", { name: "workspace.role_policy_updated", exact: true })).toBeVisible();
    const trend = page.getByRole("region", { name: "Audit activity by day", exact: true });
    await expect(trend.locator(".recharts-responsive-container")).toHaveCSS("height", "200px");
    await expect(trend.locator("svg.recharts-surface").first()).toBeVisible();

    const filter = page.getByRole("button", { name: "Filter", exact: true });
    await filter.click();
    const dialog = page.getByRole("dialog", { name: "Filter audit records", exact: true });
    const startCalendar = dialog.getByRole("group", { name: "Start date", exact: true }).getByRole("button");
    const endCalendar = dialog.getByRole("group", { name: "End date", exact: true }).getByRole("button");
    const calendar = page.locator(".vq-audit-calendar");
    const today = calendar.locator("[data-today]");
    await startCalendar.click();
    await today.click();
    await endCalendar.click();
    await today.click();
    const apply = page.getByRole("button", { name: "Apply filters", exact: true });
    await apply.click();
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".vq-audit-date-picker[data-invalid]")).toHaveCount(2);
    await endCalendar.click();
    await calendar.getByRole("button", { name: "Next month", exact: true }).click();
    await calendar.locator(".react-aria-CalendarCell:not([data-outside-month])").filter({ hasText: /^1$/ }).click();
    const dateQuery = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname.endsWith("/audit") && url.searchParams.has("from") && url.searchParams.has("to");
    });
    await apply.click();
    const dates = new URL((await dateQuery).url()).searchParams;
    expect(dates.get("to")).toMatch(/-02$/);
    expect(Date.parse(dates.get("to") ?? "") - Date.parse(dates.get("from") ?? "")).toBeGreaterThanOrEqual(172_800_000);

    await page.goto("/admin/audit");
    await expect(page.getByRole("heading", { name: "Operation audit", exact: true })).toBeVisible();
    await filter.click();
    await expect(dialog.getByRole("combobox", { name: "Select Workspace", exact: true })).toBeEnabled();
});

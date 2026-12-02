import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { acknowledgeOperation, editorScope, test } from "../editor-fixture";
import { installed } from "../support/install-console";

test("edits a role and finds the recorded change in the authorized audit", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    const { workspaceId } = await editorScope(page, `role-policy-${randomUUID()}`, "/workspaces");
    await page.getByRole("tab", { name: "Role permissions", exact: true }).click();
    const panel = page.getByRole("tabpanel", { name: "Role permissions", exact: true });
    await expect(panel.getByRole("checkbox", { name: "Manage role permissions", exact: true })).toBeDisabled();
    const role = panel.getByRole("combobox", { name: "Role", exact: true });
    await role.press("Enter");
    await page.getByRole("option", { name: "Viewer", exact: true }).click();
    const ownerGrant = panel.getByRole("checkbox", { name: "Perform owner operations", exact: true });
    await expect(ownerGrant).toBeDisabled();
    await expect(ownerGrant).not.toBeChecked();
    const grant = panel.getByRole("checkbox", { name: "Edit Workspace resources", exact: true });
    await expect(grant).not.toBeChecked();
    await grant.check();
    await panel.getByText("Permission relationships", { exact: true }).click();
    await expect(
        panel.locator(".react-flow__node").getByText("Edit Workspace resources", { exact: true }),
    ).toBeVisible();

    const policyPath = `/api/v1/workspaces/${workspaceId}/role-policy`;
    const saved = page.waitForResponse(
        (response) => response.url().endsWith(policyPath) && response.request().method() === "PUT",
    );
    await panel.getByRole("button", { name: "Save permissions", exact: true }).click();
    expect((await saved).status()).toBe(200);
    await acknowledgeOperation(page, "Role permissions saved.");
    const policy = await page.request.get(policyPath);
    expect((await policy.json()).data.roles.VIEWER).toContain("edit");

    await page.goto(`/reports?workspaceId=${workspaceId}`);
    await page.getByText("Workspace audit", { exact: true }).click();
    await page.getByRole("link", { name: "Open operation audit", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Operation audit", exact: true })).toBeFocused();
    const search = page.getByRole("searchbox", { name: "Search audit operations", exact: true });
    const filtered = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname.endsWith("/audit") && url.searchParams.get("q") === "workspace.role_policy_updated";
    });
    await search.fill("workspace.role_policy_updated");
    await filtered;
    const audit = page.getByRole("table", { name: "Operation audit", exact: true });
    await expect(audit.getByRole("cell", { name: "workspace.role_policy_updated", exact: true })).toBeVisible();
    await page.getByText("Audit activity by day", { exact: true }).click();
    await expect(page.locator(".recharts-bar-rectangle").first()).toBeVisible();
    await page.getByText("Daily counts", { exact: true }).click();
    await expect(page.locator(".vq-audit-daily-counts dd").filter({ hasText: /^1$/u })).toHaveCount(1);

    const calendar = page.getByRole("button", { name: "Calendar Audit date range (UTC)", exact: true });
    await calendar.click();
    await expect(page.getByRole("button", { name: "Next month", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(calendar).toBeFocused();
    await calendar.click();
    const dateQuery = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname.endsWith("/audit") && url.searchParams.has("from") && url.searchParams.has("to");
    });
    const today = page.locator(".vq-audit-calendar [data-today]");
    await today.click();
    await today.click();
    const dates = new URL((await dateQuery).url()).searchParams;
    expect(Date.parse(dates.get("to") ?? "") - Date.parse(dates.get("from") ?? "")).toBe(86_400_000);

    await page.goto("/admin/audit");
    await expect(page.getByRole("heading", { name: "Operation audit", exact: true })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Workspace ID", exact: true })).toBeVisible();
});

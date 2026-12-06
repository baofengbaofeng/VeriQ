import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";

test("workspace audit reads only its workspace's persisted operations", async ({ page }) => {
    await installed(page);
    const key = `audit-${randomUUID()}`;
    const { workspaceId } = await editorScope(page, key, null);
    const loaded = page.waitForResponse(
        (response) =>
            new URL(response.url()).pathname === `/api/v1/workspaces/${workspaceId}/audit` &&
            response.request().method() === "GET",
    );
    await page.goto(`/reports/audit?workspaceId=${workspaceId}`);
    const audit = await loaded;
    expect(audit.ok(), await audit.text()).toBe(true);
    const { data } = await audit.json();
    expect(data.items.length).toBeGreaterThan(0);
    expect(data.items.every((row: { workspaceId: string }) => row.workspaceId === workspaceId)).toBe(true);
    await expect(page.getByRole("table", { name: "Operation audit" })).toContainText(key);
});

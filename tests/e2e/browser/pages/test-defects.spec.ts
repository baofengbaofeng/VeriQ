import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { acknowledgeOperation, editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";

test("register a defect from a real failed manual execution and reopen it", async ({ page }) => {
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `defects-${randomUUID()}`, null);
    await page.goto(`/quality/test-defects?workspaceId=${workspaceId}`);
    const root = `/api/v1/workspaces/${workspaceId}`;
    const execution = await page.request.post(`${root}/manual-tests`, {
        headers,
        data: {
            requestId: randomUUID(),
            title: "Refund form observations",
            steps: [{ instruction: "Open the refund form", expected: "The form opens" }],
        },
    });
    expect(execution.status(), await execution.text()).toBe(200);
    const { data: manual } = await execution.json();
    const source = `${root}/manual-tests/${manual.id}`;
    const recorded = await page.request.put(source + "/steps/1", {
        headers,
        data: { revision: manual.revision, outcome: "FAILED", observation: "The form stayed closed" },
    });
    expect(recorded.ok(), await recorded.text()).toBe(true);
    const terminal = await page.request.post(source + "/complete", {
        headers,
        data: { revision: (await recorded.json()).data.revision },
    });
    expect(terminal.ok(), await terminal.text()).toBe(true);
    await page.getByRole("button", { name: "Create test defect", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Create test defect" });
    await form.getByLabel("Defect title").fill("Unable to open the refund form");
    await form.getByLabel("Defect description").fill("The refund form stayed closed during manual testing.");
    await form.getByRole("combobox", { name: "Source execution type" }).click();
    await page.getByRole("option", { name: "Manual test execution", exact: true }).click();
    await form.getByRole("combobox", { name: "Source execution ID" }).click();
    await page.getByRole("option", { name: /Refund form observations/ }).click();
    const created = page.waitForResponse(
        (response) => response.url().endsWith("/test-defects") && response.request().method() === "POST",
    );
    await form.getByRole("button", { name: "Create test defect" }).click();
    const response = await created;
    expect(response.status(), await response.text()).toBe(200);
    await acknowledgeOperation(page, /defect/i);
    await page.reload();
    const row = page.getByRole("row", { name: /Unable to open the refund form/ });
    await row.getByRole("button", { name: "View test defect" }).click();
    await expect(page.getByRole("dialog")).toContainText("The refund form stayed closed during manual testing");
});

import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { acknowledgeOperation, editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";

test("manual assignment validates required steps and persists after reload", async ({ page }) => {
    await installed(page);
    const title = `Manual assignment ${randomUUID()}`;
    const { workspaceId } = await editorScope(page, `manual-${randomUUID()}`, null);
    await page.goto(`/quality/manual-tests?workspaceId=${workspaceId}`);
    await page.getByRole("button", { name: "Assign manual test", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Assign manual test" });
    const save = form.getByRole("button", { name: "Assign manual test", exact: true });
    await form.getByLabel("Test title").fill(title);
    await save.click();
    await expect(form.getByLabel("Instruction")).toHaveAttribute("aria-invalid", "true");
    await form.getByLabel("Instruction").fill("Open the order");
    await form.getByLabel("Expected result").fill("Order information is visible");
    const created = page.waitForResponse(
        (response) => response.request().method() === "POST" && response.url().endsWith("/manual-tests"),
    );
    await save.click();
    const response = await created;
    expect(response.status(), await response.text()).toBe(200);
    const { data } = await response.json();
    expect(data).toMatchObject({ title, state: "PENDING" });
    await acknowledgeOperation(page, "Manual test assigned");
    await page.reload();
    const row = page.getByRole("table", { name: "Manual tests" }).getByRole("row", { name: new RegExp(title) });
    await row.getByRole("button", { name: title, exact: true }).click();
    const details = page.getByRole("dialog", { name: title, exact: true });
    await expect(details).toContainText("Open the order");
    await expect(details.getByRole("button", { name: "Complete test", exact: true })).toBeDisabled();
    await details.getByRole("button", { name: "Record result", exact: true }).click();
    const step = page.getByRole("dialog", { name: "Step 1", exact: true });
    await step.getByRole("combobox", { name: "Step result" }).click();
    await page.getByRole("option", { name: "Passed", exact: true }).click();
    await step.getByLabel("Observation").fill("Order information is visible");
    await step.getByRole("button", { name: "Save result" }).click();
    await acknowledgeOperation(page, "Step result saved");
    await details.getByRole("button", { name: "Complete test", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Complete this manual test?" })
        .getByRole("button", { name: "Complete test", exact: true })
        .click();
    await acknowledgeOperation(page, "Manual test completed");
    await expect(details.getByRole("button", { name: "Edit result", exact: true })).toHaveCount(0);
    const saved = await page.request.get(`/api/v1/workspaces/${workspaceId}/manual-tests/${data.id}`);
    expect(saved.ok(), await saved.text()).toBe(true);
    expect((await saved.json()).data).toMatchObject({
        state: "PASSED",
        steps: [{ outcome: "PASSED", observation: "Order information is visible" }],
    });
});

import { expect, test } from "@playwright/test";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";

test("a newly created workspace exposes an empty persisted AI history", async ({ page }) => {
    await installed(page);
    const { workspaceId } = await editorScope(page, `ai-history-${crypto.randomUUID()}`, null);
    await page.goto(`/ai/history?workspaceId=${workspaceId}`);
    const history = page.getByRole("table", { name: "Call history" });
    await expect(history).toBeVisible();
    await expect(history.locator("tbody")).toContainText(/no (matching|model|calls|records)/i);
});

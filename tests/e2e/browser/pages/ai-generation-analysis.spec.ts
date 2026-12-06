import { expect, test } from "@playwright/test";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";

test("generation and analysis reflects the absence of a provider in a new workspace", async ({ page }) => {
    await installed(page);
    const { workspaceId } = await editorScope(page, `ai-generation-${crypto.randomUUID()}`, null);
    await page.goto(`/ai/generation-analysis?workspaceId=${workspaceId}`);
    await expect(page.getByText("No providers configured. Add your own provider to generate drafts.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Review selected context and estimate" })).toBeDisabled();
});

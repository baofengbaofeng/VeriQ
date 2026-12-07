import { expect, test } from "@playwright/test";
import { chooseWorkspace } from "../support/console-controls";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";

test("generation and analysis reflects the absence of a provider in a new workspace", async ({ page }) => {
    await installed(page);
    const { workspaceId } = await editorScope(page, `ai-generation-${crypto.randomUUID()}`, null);
    await page.goto(`/ai/generation-analysis?workspaceId=${workspaceId}`);
    await chooseWorkspace(page, workspaceId);
    await expect(page.getByRole("link", { name: "Manage AI providers" })).toHaveCount(0);
    await expect(page.getByText("These settings apply to this request.", { exact: false })).toHaveCount(0);
    await expect(page.getByText("No providers configured", { exact: false })).toHaveCount(0);
    await expect(page.getByText("Deterministic execution works without a model", { exact: false })).toHaveCount(0);
    const preview = page.getByRole("button", { name: "Review selected context and estimate", exact: true });
    await expect(preview).toBeDisabled();
    expect((await preview.boundingBox())?.width).toBeLessThan(240);
});

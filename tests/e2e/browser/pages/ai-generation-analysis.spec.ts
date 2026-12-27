import { expect, test } from "../../support/interactive-test";
import { chooseWorkspace, expectAiActionSize } from "../support/console-controls";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";
import { consoleFixture, pageData } from "../support/mock-console";

test("a provider read can recover without losing the prompt or leaving an optional report invalid", async ({
    page,
}) => {
    await consoleFixture(page);
    let unavailable = true;
    const model = { id: crypto.randomUUID(), name: "Example model", enabled: true };
    const previews: unknown[] = [];
    await page.route("**/ai/providers?*", (route) =>
        unavailable
            ? route.fulfill({
                  status: 503,
                  json: { code: "UNAVAILABLE", message: "Provider list unavailable", requestId: "synthetic" },
              })
            : route.fulfill({ json: pageData([model]) }),
    );
    await page.route("**/ai/context", (route) => {
        previews.push(route.request().postDataJSON());
        return route.fulfill({
            json: { contextHash: "synthetic", context: {}, provenance: {}, inputTokenBound: 10, reservedUsd: 0 },
        });
    });
    await page.goto("/ai/generation-analysis");
    const prompt = page.getByRole("textbox", { name: "Requirement / expected-result basis" });
    const purpose = page.getByRole("combobox", { name: "Purpose" });
    const report = page.getByRole("combobox", { name: "Run report" });
    const preview = page.getByRole("button", { name: "Review selected context and estimate" });
    await expect(page.getByRole("alert")).toContainText("Provider list unavailable");
    await expect(preview).toBeDisabled();
    await prompt.fill("Check synthetic result");
    unavailable = false;
    await page.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(prompt).toHaveValue("Check synthetic result");
    await expect(preview).toBeEnabled();
    await expect(page.getByRole("combobox", { name: "Provider", exact: true })).toBeFocused();
    await prompt.fill(" ");
    await preview.click();
    await expect(prompt).toBeFocused();
    await expect(prompt).toHaveAttribute("aria-invalid", "true");
    await prompt.fill("Check synthetic result");
    await expect(prompt).not.toHaveAttribute("aria-invalid", "true");
    await purpose.click();
    await page.getByRole("option", { name: "Failure analysis" }).click();
    await preview.click();
    await expect(report).toHaveAttribute("aria-invalid", "true");
    await expect(report).toBeFocused();
    await purpose.click();
    await page.getByRole("option", { name: "Boundary suggestions" }).click();
    await expect(report).not.toHaveAttribute("aria-required", "true");
    await expect(report).not.toHaveAttribute("aria-invalid", "true");
    expect(previews).toHaveLength(0);
    await preview.press("Enter");
    const result = page.getByRole("dialog", { name: "Operation succeeded" });
    await result.getByRole("button", { name: "OK" }).click();
    expect(previews).toEqual([expect.objectContaining({ purpose: "BOUNDARY_SUGGESTION", providerId: model.id })]);
    expect(previews[0]).not.toHaveProperty("runId");
    await purpose.click();
    await page.getByRole("option", { name: "Failure analysis" }).click();
    await expect(report).toHaveAttribute("aria-required", "true");
    await expect(page.getByRole("button", { name: "Generate with reviewed context" })).toHaveCount(0);
});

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
    await expectAiActionSize(preview);
});

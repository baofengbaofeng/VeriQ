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

/**
 * The model list can be revoked after review. Neither an exact-selection lookup nor a late
 * preview may restore the old consent. Successful recovery keeps the user's manual inputs.
 */
for (const language of ["en", "zh"] as const) {
    const zh = language === "zh";
    test(`provider denial invalidates a reviewed or pending generation preview (${language})`, async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), zh ? "dark" : "light");
        await consoleFixture(page, language);
        const model = { id: crypto.randomUUID(), name: "Review model", enabled: true };
        const gate = Promise.withResolvers<void>();
        let status = 200;
        let previews = 0;
        let details = 0;
        let generations = 0;
        await page.route("**/ai/providers?*", (route) =>
            status === 200
                ? route.fulfill({ json: pageData([model]) })
                : route.fulfill({ status, json: { code: status === 403 ? "FORBIDDEN" : "UNAVAILABLE" } }),
        );
        await page.route(`**/ai/providers/${model.id}`, (route) => {
            details++;
            return route.fulfill({ status: 403, json: { code: "FORBIDDEN" } });
        });
        await page.route("**/ai/context", async (route) => {
            expect(route.request().postDataJSON().providerId).toBe(model.id);
            if (++previews === 2) await gate.promise;
            await route.fulfill({
                json: { contextHash: "synthetic", context: {}, provenance: {}, inputTokenBound: 10, reservedUsd: 0 },
            });
        });
        await page.route("**/ai/generations", (route) => {
            generations++;
            return route.abort();
        });
        await page.goto("/ai/generation-analysis");
        const prompt = page.getByRole("textbox", {
            name: zh ? "需求 / 预期结果依据" : "Requirement / expected-result basis",
        });
        const selected = page.getByRole("combobox", { name: "Provider", exact: true });
        const preview = page.getByRole("button", {
            name: zh ? "预览所选上下文与预算" : "Review selected context and estimate",
        });
        const submit = page.getByRole("button", {
            name: zh ? "使用已审核上下文生成" : "Generate with reviewed context",
        });
        const retry = page.getByRole("button", { name: zh ? "重试" : "Retry", exact: true });
        const result = page.locator(".vq-operation-result");
        const acknowledge = async (outcome: "success" | "failure") => {
            await expect(result).toHaveAttribute("data-result", outcome);
            if (outcome === "failure")
                await expect(result).toContainText(zh ? "没有执行此操作的权限" : "do not have permission");
            await result.getByRole("button").last().press("Enter");
            await expect(result).toHaveCount(0);
        };
        await prompt.fill("Manual requirement");
        for (const pending of [false, true]) {
            await expect(preview).toBeEnabled();
            await preview.press("Enter");
            if (!pending) {
                await acknowledge("success");
                await expect(submit).toBeEnabled();
            } else await expect.poll(() => previews).toBe(2);
            try {
                status = 403;
                const denied = page.waitForResponse(
                    (response) => response.url().includes("/ai/providers?") && response.status() === status,
                );
                await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
                await denied;
                await expect(page.locator(".vq-query-error")).toBeVisible();
            } finally {
                if (pending) gate.resolve();
            }
            if (pending) await acknowledge("failure");
            await expect(retry).toBeVisible();
            await expect(submit).toHaveCount(0);
            await expect(page.locator(".vq-ai-context-preview")).toHaveCount(0);
            await expect(selected).toBeDisabled();
            await expect(preview).toBeDisabled();
            status = 503;
            const unavailable = page.waitForResponse(
                (response) => response.url().includes("/ai/providers?") && response.status() === status,
            );
            await retry.press("Enter");
            await unavailable;
            await expect(selected).toBeDisabled();
            await expect(submit).toHaveCount(0);
            status = 200;
            await retry.press("Enter");
            await expect(selected).toBeFocused();
            await expect(preview).toBeEnabled();
            await expect(submit).toHaveCount(0);
            await expect(prompt).toHaveValue("Manual requirement");
        }
        expect({ previews, generations, details }).toEqual({ previews: 2, generations: 0, details: 0 });
    });
}

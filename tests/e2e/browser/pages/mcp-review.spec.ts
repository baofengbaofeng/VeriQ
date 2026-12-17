import { consoleFixture } from "../support/mock-console";
import { identityFixture } from "../support/control-session";
import { expect, test } from "@playwright/test";

test("an incomplete MCP review link retains the review breadcrumb", async ({ page }) => {
    await consoleFixture(page, "zh");
    await page.goto("/integrations/mcp/review");
    const breadcrumb = page.getByRole("navigation", { name: "面包屑导航", exact: true });
    await expect(breadcrumb.locator('[aria-current="page"]')).toHaveText("审阅 MCP 操作");
    await expect(page.getByRole("alert")).toContainText("操作审阅链接无效");
});

test("employee reviews and approves a frozen MCP operation", async ({ page, baseURL }) => {
    const workspaceId = "00000000-0000-4000-8000-000000000021";
    const operationId = "00000000-0000-4000-8000-000000000022";
    const path = `/api/v1/workspaces/${workspaceId}/mcp-operations/${operationId}`;
    const user = { id: "employee", email: "employee@example.test", displayName: "Employee" };
    const workspace = { id: workspaceId, name: "Checkout QA", key: "checkout-qa", role: "OWNER" };
    const state = {
        operationId,
        action: "SAVE_EXECUTION_PLAN",
        status: "PENDING_APPROVAL",
        expiresAt: "2030-06-01T12:00:00Z",
    };
    const payloadHash = "a".repeat(64);
    const reviewStarted = Promise.withResolvers<void>();
    const releaseReview = Promise.withResolvers<void>();
    let decisions = 0;
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    if (!baseURL) throw new Error("Expected the test server origin");
    await page.context().addCookies([{ name: "veriq_csrf", value: "review-csrf-fixture", url: baseURL }]);
    await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        const response = (data: unknown) =>
            route.fulfill({
                json:
                    url.pathname === path || url.pathname === path + "/decision"
                        ? { data, requestId: "fixture" }
                        : data,
            });
        if (route.request().method() === "POST") {
            expect(url.pathname).toBe(path + "/decision");
            expect(route.request().headers()["x-csrf-token"]).toBe("review-csrf-fixture");
            expect(route.request().postDataJSON()).toEqual({ decision: "APPROVE", payloadHash });
            decisions += 1;
            return response({ ...state, status: "APPROVED" });
        }
        switch (url.pathname) {
            case "/api/v1/setup":
                return response({ initialized: true });
            case "/api/v1/me":
                return response(identityFixture(user));
            case `/api/v1/workspaces/${workspaceId}`:
                return response({ ...workspace, workspaceId: workspace.id });
            case "/api/v1/workspaces":
                return response({ items: [{ ...workspace, workspaceId: workspace.id }], page: 1, size: 25, total: 1 });
            case path:
                reviewStarted.resolve();
                await releaseReview.promise;
                return response({
                    ...state,
                    summary: "Update browser selection",
                    payloadHash,
                    workspaceId,
                    workspaceName: workspace.name,
                    workspaceKey: workspace.key,
                    diff: [{ path: "/browsers", changeType: "UPDATE", before: "firefox", after: "chromium" }],
                    referenceIds: [],
                });
            default:
                return response({ items: [], page: 1, size: 25, total: 0 });
        }
    });
    const loading = page.getByRole("status", { name: "Loading", exact: true });
    try {
        await page.goto(`/integrations/mcp/review?workspaceId=${workspaceId}&operationId=${operationId}`);
        await reviewStarted.promise;
        await expect(loading.locator("svg")).toBeVisible();
        await expect(loading).toHaveText("");
    } finally {
        releaseReview.resolve();
    }
    await expect(loading).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Review MCP operation" })).toBeVisible();
    await expect(page.getByText("checkout-qa", { exact: true })).toBeVisible();
    await expect(page.getByRole("cell", { name: "firefox" })).toBeVisible();
    await expect(page.getByRole("cell", { name: "chromium" })).toBeVisible();
    await page.getByRole("button", { name: "Approve operation" }).click();
    await expect(page.getByText("Approved. Return to the AI conversation to submit.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve operation" })).toHaveCount(0);
    expect(decisions).toBe(1);
});

import { consoleFixture, workspace as reviewWorkspace } from "../support/mock-console";
import { identityFixture } from "../support/control-session";
import { expect, test } from "../../support/interactive-test";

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
    const releaseDecision = Promise.withResolvers<void>();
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
            await releaseDecision.promise;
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
    const approve = page.getByRole("button", { name: "Approve operation" });
    const reject = page.getByRole("button", { name: "Reject operation" });
    try {
        await approve.click();
        await expect(approve).toBeDisabled();
        await expect(reject).toBeDisabled();
        await expect(page.getByRole("main").getByRole("status")).toHaveText("Saving decision…");
    } finally {
        releaseDecision.resolve();
    }
    await expect(page.getByText("Approved. Return to the AI conversation to submit.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve operation" })).toHaveCount(0);
    expect(decisions).toBe(1);
});

test("a rejected MCP operation stays closed after retry and expired links cannot be decided", async ({ page }) => {
    await consoleFixture(page);
    const workspaceId = reviewWorkspace.id;
    const operationId = "00000000-0000-4000-8000-000000000023";
    const expiredId = "00000000-0000-4000-8000-000000000024";
    const entry = `/integrations/mcp/review?workspaceId=${workspaceId}&operationId=`;
    const api = `/api/v1/workspaces/${workspaceId}/mcp-operations/`;
    const state = { operationId, action: "open-defect", expiresAt: "2030-06-01T12:00:00Z" };
    const manualId = "00000000-0000-4000-8000-000000000025";
    const title = "Checkout returns to the empty basket";
    const payloadHash = "b".repeat(64);
    const writes: unknown[] = [];
    const reads: string[] = [];
    await page.route("**/api/v1/workspaces/*/mcp-operations/**", async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (request.method() === "POST") {
            writes.push({ path, body: request.postDataJSON() });
            if (writes.length === 1) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
            return route.fulfill({ json: { requestId: "fixture", data: { ...state, status: "REJECTED" } } });
        }
        reads.push(path);
        if (path === api + expiredId) return route.fulfill({ status: 410, json: { code: "OPERATION_EXPIRED" } });
        return route.fulfill({
            json: {
                requestId: "fixture",
                data: {
                    ...state,
                    status: writes.length === 2 ? "REJECTED" : "PENDING_APPROVAL",
                    workspaceId,
                    workspaceName: reviewWorkspace.name,
                    workspaceKey: reviewWorkspace.key,
                    payloadHash,
                    summary: "Open a defect for manual test revision 2.",
                    diff: [{ path: "title", changeType: "ADD", before: null, after: title, redacted: false }],
                    referenceIds: [manualId],
                },
            },
        });
    });

    const reject = page.getByRole("button", { name: "Reject operation" });
    const actions = page.getByRole("button", { name: /^(Approve|Reject) operation$/ });
    const error = page.getByRole("main").getByRole("alert");
    await page.goto(entry + operationId + "&operationId=" + expiredId);
    await expect(error).toHaveText("This operation review link is invalid.");
    await expect(actions).toHaveCount(0);
    expect(reads).toEqual([]);

    await page.goto(entry + operationId);
    await expect(page.getByRole("cell", { name: title, exact: true })).toBeVisible();
    await expect(page.getByRole("main").getByText(manualId.slice(-12), { exact: true })).toBeVisible();
    await reject.press("Enter");
    await expect(error).toHaveText("Unable to save the decision. Refresh the review and try again.");
    await expect(reject).toBeEnabled();
    const decision = { path: api + operationId + "/decision", body: { decision: "REJECT", payloadHash } };
    expect(writes).toEqual([decision]);
    await page.reload();
    await expect(page.getByText("Awaiting approval", { exact: true })).toBeVisible();
    await expect(page.getByRole("cell", { name: title, exact: true })).toBeVisible();
    await expect(error).toHaveCount(0);
    await reject.click();
    const rejected = page.getByText("Operation rejected", { exact: true });
    await expect(rejected).toBeVisible();
    await expect(actions).toHaveCount(0);
    await page.reload();
    await expect(rejected).toBeVisible();
    await expect(actions).toHaveCount(0);

    await page.goto(entry + expiredId);
    await expect(error).toHaveText("Approval expired");
    await expect(actions).toHaveCount(0);
    expect(reads).toEqual([api + operationId, api + operationId, api + operationId, api + expiredId]);
    expect(writes).toEqual([decision, decision]);
});

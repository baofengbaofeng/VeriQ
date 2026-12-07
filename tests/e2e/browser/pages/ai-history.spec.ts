import { expect, test } from "@playwright/test";
import { chooseWorkspace } from "../support/console-controls";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";

test("a newly created workspace exposes an empty persisted AI history", async ({ page }) => {
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `ai-history-${crypto.randomUUID()}`, null);
    const callerName = "Former QA caller";
    const email = `former-qa-${crypto.randomUUID()}@example.com`;
    const invitation = await page.request.post(`/api/v1/workspaces/${workspaceId}/invitations`, {
        headers,
        data: { email, role: "VIEWER" },
    });
    expect(invitation.status(), await invitation.text()).toBe(201);
    const link = new URL((await invitation.json()).data.invitationUrl);
    const token = new URLSearchParams(link.hash.slice(1)).get("token");
    const accepted = await page.request.post("/api/v1/auth/invitations/accept", {
        headers,
        data: { token, displayName: callerName, password: "Former QA password 123!" },
    });
    expect(accepted.ok(), await accepted.text()).toBe(true);
    const callerId = (await accepted.json()).data.id;
    const disabled = await page.request.patch(`/api/v1/admin/users/${callerId}`, {
        headers,
        data: { disabled: true },
    });
    expect(disabled.ok(), await disabled.text()).toBe(true);
    await page.goto(`/ai/history?workspaceId=${workspaceId}`);
    await chooseWorkspace(page, workspaceId);
    const history = page.getByRole("table", { name: "Call history" });
    await expect(history).toBeVisible();
    await expect(history.locator("tbody")).toContainText(/no (matching|model|calls|records)/i);
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const filter = page.getByRole("dialog", { name: "Filter model calls" });
    await filter.getByRole("combobox", { name: "Purpose", exact: true }).click();
    await filter.getByRole("option", { name: "Case draft", exact: true }).click();
    await filter.getByRole("option", { name: "Failure analysis", exact: true }).click();
    await filter.getByRole("combobox", { name: "Status", exact: true }).click();
    await filter.getByRole("option", { name: "Failed", exact: true }).click();
    await filter.getByRole("option", { name: "Cancelled", exact: true }).click();
    const caller = filter.getByRole("combobox", { name: "Caller", exact: true });
    const members = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === `/api/v1/workspaces/${workspaceId}/members` && url.searchParams.get("q") === callerName;
    });
    await caller.fill(callerName);
    const directory = (await (await members).json()).data.items;
    expect(directory).toEqual([expect.objectContaining({ userId: callerId, userDisabled: true })]);
    await page.getByRole("option", { name: new RegExp(`${callerName}.*Disabled`) }).click();
    await filter.getByRole("button", { name: /^Select start date/u }).click();
    await filter.locator(".vq-audit-calendar [data-today]").click();
    await filter.getByLabel("Minimum cost", { exact: true }).fill("0");
    await filter.getByLabel("Maximum cost", { exact: true }).fill("0.25");
    const filtered = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname.endsWith("/ai/generations") && url.searchParams.get("actorId") === callerId;
    });
    const usage = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname.endsWith("/ai/generations/usage") && url.searchParams.get("actorId") === callerId;
    });
    await filter.getByRole("button", { name: "Apply filters" }).click();
    const response = await filtered;
    expect(response.ok(), await response.text()).toBe(true);
    const params = new URL(response.url()).searchParams;
    expect(params.get("purpose")).toBe("CASE_DRAFT,FAILURE_ANALYSIS");
    expect(params.get("statuses")).toBe("FAILED,CANCELLED");
    expect(params.get("fromAt")).toMatch(/T.*Z$/);
    expect(params.get("costMin")).toBe("0");
    expect(params.get("costMax")).toBe("0.25");
    const chart = await usage;
    expect(chart.ok(), await chart.text()).toBe(true);
    expect(new URL(chart.url()).searchParams.get("statuses")).toBe("FAILED,CANCELLED");
    await expect(history.getByRole("cell", { name: "No matching calls" })).toBeVisible();
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await expect(filter.getByRole("combobox", { name: "Caller", exact: true })).toHaveValue(new RegExp(callerName));
});

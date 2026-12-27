import { currentSession } from "../support/control-session";
import { randomUUID } from "node:crypto";
import { expect, test } from "../../support/interactive-test";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";

test("workspace audit reads only its workspace's persisted operations", async ({ page }) => {
    await installed(page);
    const key = `audit-${randomUUID()}`;
    const { workspaceId, headers } = await editorScope(page, key, null);
    const { user } = await currentSession(page.request);
    const timestamps = [400, 65, 15, 4, 0].map((days) =>
        new Date(Date.now() - days * 86_400_000 - 60_000).toISOString(),
    );
    const events = timestamps.map((occurredAt) => ({
        id: randomUUID(),
        action: "viewResource",
        outcome: "aborted",
        workspaceId,
        occurredAt,
    }));
    const seeded = await page.request.post("/api/v1/audit/ui-events", {
        headers,
        data: { accountId: user.accountId, events },
    });
    expect(seeded.ok(), await seeded.text()).toBe(true);
    const loaded = page.waitForResponse(
        (response) =>
            new URL(response.url()).pathname === `/api/v1/workspaces/${workspaceId}/audit` &&
            response.request().method() === "GET",
    );
    await page.goto(`/reports/audit?workspaceId=${workspaceId}`);
    const audit = await loaded;
    expect(audit.ok(), await audit.text()).toBe(true);
    const data = await audit.json();
    expect(data.items.length).toBeGreaterThan(0);
    expect(data.items.every((row: { workspaceId: string }) => row.workspaceId === workspaceId)).toBe(true);
    await expect(page.getByRole("table", { name: "Operation audit" })).toContainText(key);
    const table = page.getByRole("table", { name: "Operation audit" });
    const chart = page.getByRole("region", { name: "Audit activity" });
    const search = page.getByRole("searchbox", { name: "Search audit operations" });
    await search.fill("ui.499.viewResource");
    await expect(table.getByRole("row")).toHaveCount(6);
    await expect(table.getByRole("cell", { name: "View resource details", exact: true })).toHaveCount(5);
    await expect(table).not.toContainText("ui.499.viewResource");
    for (const [period, expected] of [
        ["12 months", 4],
        ["30 days", 3],
        ["7 days", 2],
        ["24 hours", 1],
        ["All", 5],
    ] as const) {
        await chart.getByRole("button", { name: period, exact: true }).click();
        await expect(table.getByRole("row")).toHaveCount(expected + 1);
        await expect
            .poll(async () =>
                table
                    .locator("time")
                    .evaluateAll((nodes) =>
                        nodes.map((node) => new Date(node.getAttribute("datetime") ?? "").toISOString()),
                    ),
            )
            .toEqual(timestamps.slice(-expected).reverse());
        await expect(chart.getByText("Matching records: " + expected)).toBeVisible();
    }
    await search.fill("");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const filter = page.getByRole("dialog", { name: "Filter audit records" });
    await expect(filter.getByRole("combobox", { name: "Select Workspace" })).toBeDisabled();
    await filter.getByRole("combobox", { name: "Source", exact: true }).click();
    await expect(filter.getByRole("option")).toHaveText(["Business operation", "Browser interface"]);
    await filter.getByRole("option", { name: "Business operation", exact: true }).click();
    await filter.getByRole("option", { name: "Browser interface", exact: true }).click();
    await filter.getByRole("combobox", { name: "Outcome", exact: true }).click();
    await filter.getByRole("option", { name: "Succeeded", exact: true }).click();
    await filter.getByRole("option", { name: "Denied", exact: true }).click();
    await filter.getByRole("option", { name: "Delivery pending", exact: true }).click();
    await filter.getByRole("option", { name: "Delivery unconfirmed", exact: true }).click();
    const applied = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === `/api/v1/workspaces/${workspaceId}/audit` && url.searchParams.has("outcomes");
    });
    await filter.getByRole("button", { name: "Apply filters" }).click();
    const response = await applied;
    expect(response.ok(), await response.text()).toBe(true);
    const params = new URL(response.url()).searchParams;
    expect(params.get("sources")).toBe("domain,ui");
    expect(params.get("outcomes")).toBe("success,denied,pending,unknown");
    await expect(filter).toBeHidden();
});

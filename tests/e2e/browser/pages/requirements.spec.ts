import { expect, test } from "@playwright/test";
import type { PlatformComponents } from "@veriq/contracts";
import { consoleFixture, pageData, workspace } from "../support/mock-console";

test("imports a requirement revision and opens its source in Test Agent", async ({ page }) => {
    await consoleFixture(page);
    const id = "11111111-2222-4333-8444-555555555555";
    const root = `/api/v1/workspaces/${workspace.id}/requirement-documents`;
    const data = {
        documentId: id,
        key: "refund",
        revision: 1,
        sourceName: "refund.md",
        sourceFormat: "MARKDOWN",
        sha256: "0".repeat(64),
        createdAt: "2026-12-04T10:00:00Z",
    };
    let imported = false;
    let agentTurns = 0;
    const providerId = "11111111-2222-4333-8444-555555555560";
    const settings: PlatformComponents["schemas"]["AgentSettingsDTO"] = {
        defaultProviderId: providerId,
        agentProviderId: null,
        resolvedProviderId: providerId,
        providerStatus: "READY",
    };
    await page.route(`**/api/v1/workspaces/${workspace.id}/agent/settings`, (route) =>
        route.fulfill({ json: { data: settings } }),
    );
    await page.route(`**${root}**`, async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === "POST") {
            const upload = req.postDataJSON();
            expect(upload.key).toBe("refund");
            expect(upload.file.name).toBe("refund.md");
            expect(Buffer.from(upload.file.dataBase64, "base64").toString()).toBe("# Refund policy\n\nSeven days");
            expect(upload.requestId).toMatch(/^[a-f0-9-]{36}$/);
            imported = true;
            return route.fulfill({ json: { data } });
        }
        if (url.pathname === `${root}/${id}/case-links`)
            return route.fulfill({
                json: {
                    data: pageData([
                        {
                            id: "11111111-2222-4333-8444-555555555556",
                            caseName: "Refund boundary",
                            version: 1,
                            documentId: id,
                            caseVersionId: "11111111-2222-4333-8444-555555555557",
                            location: { line: 3 },
                            status: "RETEST",
                            manualEvidence: { id: "11111111-2222-4333-8444-555555555558", outcome: "PASSED" },
                            automatedEvidence: { id: "11111111-2222-4333-8444-555555555559", outcome: "FAILED" },
                        },
                    ]),
                },
            });
        if (url.pathname === `${root}/${id}`)
            return route.fulfill({
                json: {
                    data: {
                        ...data,
                        source: {
                            lines: [
                                { line: 1, text: "# Refund policy" },
                                { line: 3, text: "Seven days" },
                            ],
                        },
                    },
                },
            });
        expect(url.searchParams.get("page")).toBe("1");
        expect(url.searchParams.get("size")).toBe("10");
        return route.fulfill({ json: { data: pageData(imported ? [data] : []) } });
    });
    await page.route(/\/agent\/sessions\/[^/]+\/turns(?:\/stream)?(?:\?|$)/, async (route) => {
        if (route.request().method() === "POST") agentTurns += 1;
        await route.fallback();
    });
    await page.goto("/resources/requirements");
    const table = page.getByRole("table", { name: "Requirement documents" });
    await expect(table).toContainText("No requirement documents");
    await page.getByRole("button", { name: "Import requirement", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Import requirement" });
    await dialog.getByLabel("Requirement Key").fill("refund");
    await dialog.getByLabel("File").setInputFiles({
        name: "oversize.md",
        mimeType: "text/markdown",
        buffer: Buffer.alloc(10 * 1024 * 1024 + 1, "x"),
    });
    await dialog.getByRole("button", { name: "Import", exact: true }).click();
    await expect(dialog.getByLabel("File")).toHaveAttribute("aria-invalid", "true");
    expect(imported).toBe(false);
    await dialog.getByLabel("File").setInputFiles({
        name: "refund.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# Refund policy\n\nSeven days"),
    });
    await dialog.getByRole("button", { name: "Import", exact: true }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await table.getByRole("button", { name: "refund", exact: true }).click();
    const detail = page.getByRole("dialog", { name: "refund.md" });
    await expect(detail).toContainText("3 Seven days");
    await expect(detail.getByRole("table", { name: "Linked test cases" })).toContainText("Needs retest");
    await expect(detail.getByRole("link", { name: "PASSED", exact: true })).toHaveAttribute(
        "href",
        /\/quality\/manual-tests/,
    );
    await expect(detail.getByRole("link", { name: "FAILED", exact: true })).toHaveAttribute("href", /\/reports\?/);
    await detail.getByRole("button", { name: "Design tests with Agent", exact: true }).click();
    await expect(page).toHaveURL(/\/resources\/requirements$/);
    await expect(detail).toBeHidden();
    const agent = page.getByRole("dialog", { name: "Test Agent", exact: true });
    await expect(agent.getByText("Ready", { exact: true })).toBeVisible();
    expect(agentTurns).toBe(0);
});

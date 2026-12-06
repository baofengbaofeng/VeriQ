import { expect, test, type Page } from "@playwright/test";
import { consoleFixture, pageData, workspace } from "../support/mock-console";

const runId = "44444444-4444-4444-8444-444444444444";
const caseExecutionId = "55555555-5555-4555-8555-555555555555";
const attemptId = "66666666-6666-4666-8666-666666666666";
const runPath = `/api/v1/workspaces/${workspace.id}/runs/${runId}`;
const reportPath = `/reports?workspaceId=${workspace.id}&runId=${runId}`;
const header = {
    run: { id: runId, state: "FINISHED", source: "MANUAL", outcome: "UNSTABLE" },
    statistics: { caseCount: 31, firstPassCount: 0, retryPassCount: 1, infrastructureErrorCount: 20 },
    gateAtExecution: { passed: true },
    gateNow: { passed: true },
};
const failureGroups = [
    { kind: "FAILURE", code: "FAILED", occurrences: 10 },
    ...Array.from({ length: 24 }, (_, i) => ({ kind: "FAILURE", code: `FAILURE_${i + 1}`, occurrences: 1 })),
    { kind: "FAILURE", code: "ERROR", occurrences: 20 },
];
const retryRecovery = [{ kind: "RETRY_RECOVERY", caseExecutionId, firstOutcome: "FAILED", attemptCount: 2 }];

async function reportFixture(page: Page, language = "en", reportAllowed = true) {
    await consoleFixture(page, language, "VIEWER");
    let diagnosticReads = 0;
    await page.route(`**${runPath}/**`, (route) => {
        const { pathname, searchParams } = new URL(route.request().url());
        const data = (value: unknown) => route.fulfill({ json: { data: value } });
        const denied = () => route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Forbidden" } });
        switch (pathname.slice(runPath.length)) {
            case "/report/header":
                return reportAllowed ? data(header) : denied();
            case "/report/events/stream":
                return reportAllowed
                    ? route.fulfill({
                          contentType: "text/event-stream",
                          body: `event: header\ndata: ${JSON.stringify(header)}\n\n`,
                      })
                    : denied();
            case "/report/cases":
                return data(
                    pageData(
                        searchParams.get("q") === caseExecutionId
                            ? [
                                  {
                                      id: caseExecutionId,
                                      state: "FINISHED",
                                      outcome: "PASSED",
                                      attempts: [
                                          {
                                              id: attemptId,
                                              attemptNo: 1,
                                              phase: "FINISHED",
                                              outcome: "FAILED",
                                              facts: {},
                                              compensations: [],
                                          },
                                      ],
                                  },
                              ]
                            : [],
                    ),
                );
            case `/attempts/${attemptId}/display`:
                return data({ environment: {}, display: { title: "Recovered case", caseKey: "example", steps: [] } });
            case "/diagnostics": {
                diagnosticReads++;
                if (searchParams.get("q") === "revoked") return denied();
                const currentPage = Number(searchParams.get("page"));
                const size = Number(searchParams.get("size"));
                const recovery = searchParams.get("kind") === "RETRY_RECOVERY";
                const q = searchParams.get("q");
                const matching = recovery
                    ? retryRecovery.filter((entry) => !q || entry.caseExecutionId.includes(q))
                    : failureGroups.filter((entry) => !q || entry.code.includes(q));
                const items = matching.slice((currentPage - 1) * size, currentPage * size);
                const total = matching.length;
                return data({ items, page: currentPage, size, total, totalPages: Math.ceil(total / size) });
            }
            default:
                return route.fallback();
        }
    });
    return () => diagnosticReads;
}

test("report diagnostics uses server pages, searches, reset and keyboard tabs", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await reportFixture(page);
    await page.goto(reportPath);
    const diagnostics = page.getByRole("region", { name: "Execution diagnostics" });
    const firstCount = diagnostics
        .getByRole("cell", { name: "10", exact: true })
        .and(diagnostics.locator("td:not(.vq-table-row-number)"));
    await expect(firstCount).toBeVisible();
    const requestFor = (kind: string, pageNumber: string, q: string | null = null) =>
        page.waitForRequest((request) => {
            const { pathname, searchParams } = new URL(request.url());
            return (
                pathname === `${runPath}/diagnostics` &&
                searchParams.get("kind") === kind &&
                searchParams.get("page") === pageNumber &&
                searchParams.get("size") === "25" &&
                searchParams.get("q") === q
            );
        });
    const nextPage = requestFor("FAILURE", "2");
    await diagnostics.getByRole("button", { name: "Next", exact: true }).click();
    await nextPage;
    await expect(diagnostics.getByRole("cell", { name: "20", exact: true })).toBeVisible();
    await expect(firstCount).toHaveCount(0);

    const search = diagnostics.getByRole("searchbox", { name: "Search failure codes" });
    const searchRequest = requestFor("FAILURE", "1", "ERROR");
    await search.fill("ERROR");
    await searchRequest;
    await expect(diagnostics.getByRole("cell", { name: "20", exact: true })).toBeVisible();
    await expect(diagnostics.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
    const reset = requestFor("FAILURE", "1");
    await diagnostics.getByRole("button", { name: "All", exact: true }).click();
    await reset;
    await expect(search).toHaveValue("");
    await expect(firstCount).toBeVisible();

    const recoveryRequest = requestFor("RETRY_RECOVERY", "1");
    await diagnostics.getByRole("tab", { name: "Failure groups" }).focus();
    await page.keyboard.press("ArrowRight");
    const recovery = diagnostics.getByRole("tab", { name: "Retry recovery" });
    await expect(recovery).toBeFocused();
    await page.keyboard.press("Enter");
    await recoveryRequest;
    await expect(recovery).toHaveAttribute("aria-selected", "true");
    await expect(diagnostics.getByRole("cell", { name: caseExecutionId })).toBeVisible();
    await expect(diagnostics.getByRole("cell", { name: "2", exact: true })).toBeVisible();
    const caseRequest = page.waitForRequest((request) => {
        const { pathname, searchParams } = new URL(request.url());
        return pathname === `${runPath}/report/cases` && searchParams.get("q") === caseExecutionId;
    });
    await diagnostics.getByRole("button", { name: `View case execution ${caseExecutionId}` }).click();
    await caseRequest;
    const cases = page.getByRole("region", { name: "Cases", exact: true });
    await expect(cases).toBeFocused();
    await expect(cases.getByRole("heading", { name: /Recovered case/ })).toBeVisible();
});

test("Chinese diagnostics stops showing rows when the current query is denied", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await reportFixture(page, "zh");
    await page.goto(reportPath);
    const diagnostics = page.getByRole("region", { name: "执行诊断" });
    const firstCount = diagnostics
        .getByRole("cell", { name: "10", exact: true })
        .and(diagnostics.locator("td:not(.vq-table-row-number)"));
    await expect(diagnostics.getByRole("columnheader", { name: "失败代码" })).toBeVisible();
    await expect(firstCount).toBeVisible();
    const search = diagnostics.getByRole("searchbox", { name: "搜索失败代码" });
    await search.fill("revoked");
    await expect(diagnostics.getByRole("alert")).toHaveText("无法查看执行诊断");
    await expect(firstCount).toHaveCount(0);
    await diagnostics.getByRole("button", { name: "查看全部", exact: true }).click();
    await expect(firstCount).toBeVisible();
});

test("a rejected report does not request diagnostics", async ({ page }) => {
    const diagnosticReads = await reportFixture(page, "en", false);
    await page.goto(reportPath);
    await expect(page.getByRole("button", { name: "Reload report and history" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Execution diagnostics" })).toHaveCount(0);
    expect(diagnosticReads()).toBe(0);
});

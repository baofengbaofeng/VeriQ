import { expect, test, type Page } from "@playwright/test";
import { consoleFixture, pageData, user, workspace } from "../support/mock-console";

const runId = "44444444-4444-4444-8444-444444444444";
const caseExecutionId = "55555555-5555-4555-8555-555555555555";
const attemptId = "66666666-6666-4666-8666-666666666666";
const retryId = "77777777-7777-4777-8777-777777777777";
const runPath = `/api/v1/workspaces/${workspace.id}/runs/${runId}`;
const reportPath = `/reports?workspaceId=${workspace.id}&runId=${runId}`;
const header = {
    run: { id: runId, state: "FINISHED", source: "CONNECTED_LOCAL", outcome: "UNSTABLE" },
    statistics: { caseCount: 31, firstPassCount: 0, retryPassCount: 1, infrastructureErrorCount: 20 },
    gateAtExecution: { passed: false, reasons: ["EXECUTION_NOT_FORMAL", "OUTCOME_NOT_PASSED", "RUN_NOT_PASSED"] },
    gateNow: {
        passed: false,
        reasons: ["CURRENT_RUNTIME_AUTHORITY_REVOKED", "EXECUTION_NOT_FORMAL", "OUTCOME_NOT_PASSED", "RUN_NOT_PASSED"],
    },
};
const failureGroups = [
    { kind: "FAILURE", code: "FAILED", occurrences: 10 },
    ...Array.from({ length: 9 }, (_, i) => ({ kind: "FAILURE", code: `FAILURE_${i + 1}`, occurrences: 1 })),
    { kind: "FAILURE", code: "ERROR", occurrences: 20 },
];
const retryRecovery = [{ kind: "RETRY_RECOVERY", caseExecutionId, firstOutcome: "FAILED", attemptCount: 2 }];

async function reportFixture(page: Page, language = "en", reportAllowed = true, role = "VIEWER") {
    const context = page.context();
    await consoleFixture(context, language, role);
    let diagnosticReads = 0;
    await context.route(`**${runPath}/**`, (route) => {
        const { pathname, searchParams } = new URL(route.request().url());
        const data = (value: unknown) => route.fulfill({ json: { data: value } });
        const denied = () => route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Forbidden" } });
        switch (pathname.slice(runPath.length)) {
            case "/system-logs":
                return data({ ...pageData(), sourceConfigured: true });
            case "/report/header":
                return reportAllowed ? data(header) : denied();
            case "/report/events/stream":
                return reportAllowed
                    ? route.fulfill({
                          contentType: "text/event-stream",
                          body: `event: header\ndata: ${JSON.stringify(header)}\n\n`,
                      })
                    : denied();
            case "/report/cases": {
                const recovery = searchParams.get("caseExecutionId") === caseExecutionId;
                const failure = searchParams.get("failureCode") === "ERROR";
                const attempts = (recovery ? [attemptId, retryId] : [attemptId]).map((id, index) => ({
                    id,
                    attemptNo: index + 1,
                    phase: "FINISHED",
                    outcome: index ? "PASSED" : failure ? "ERROR" : "FAILED",
                    facts: {},
                    compensations: [],
                }));
                const cases = recovery || failure ? [{ id: caseExecutionId, state: "FINISHED", attempts }] : [];
                if (failure) {
                    cases.push({
                        id: "88888888-8888-4888-8888-888888888888",
                        state: "FINISHED",
                        attempts: [{ ...attempts[0], id: retryId, attemptNo: 2 }],
                    });
                }
                return data(pageData(cases));
            }
            case `/attempts/${attemptId}/display`:
            case `/attempts/${retryId}/display`:
                return data({ environment: {}, display: { title: "Recovered case", caseKey: "example", steps: [] } });
            case "/diagnostics": {
                diagnosticReads++;
                if (searchParams.get("q") === "revoked") return denied();
                const currentPage = Number(searchParams.get("page"));
                const size = Number(searchParams.get("size"));
                const kind = searchParams.get("kind");
                const q = searchParams.get("q");
                const matching = [
                    ...(kind === "RETRY_RECOVERY" ? [] : failureGroups.filter((entry) => !q || entry.code.includes(q))),
                    ...(kind === "FAILURE"
                        ? []
                        : retryRecovery.filter((entry) => !q || entry.caseExecutionId.includes(q))),
                ];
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

test("one diagnostics table pages and searches across failures and retry recoveries", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await reportFixture(page);
    await page.goto(reportPath);
    const diagnostics = page.getByRole("region", { name: "Execution diagnostics" });
    const firstCount = diagnostics
        .getByRole("cell", { name: "10", exact: true })
        .and(diagnostics.locator("td:not(.vq-table-row-number)"));
    await expect(firstCount).toBeVisible();
    const requestFor = (pageNumber: string, q: string | null = null) =>
        page.waitForRequest((request) => {
            const { pathname, searchParams } = new URL(request.url());
            return (
                pathname === `${runPath}/diagnostics` &&
                searchParams.get("kind") === "ALL" &&
                searchParams.get("page") === pageNumber &&
                searchParams.get("size") === "10" &&
                searchParams.get("q") === q
            );
        });
    const nextPage = requestFor("2");
    await diagnostics.getByRole("button", { name: "Next", exact: true }).click();
    await nextPage;
    await expect(diagnostics.getByRole("cell", { name: "20", exact: true })).toBeVisible();
    await expect(firstCount).toHaveCount(0);

    await expect(diagnostics.getByRole("row").filter({ hasText: "Retry recovery" })).toContainText(caseExecutionId);
    await expect(diagnostics.getByRole("tablist")).toHaveCount(0);
    const search = diagnostics.getByRole("searchbox", { name: "Search failure codes or case execution IDs" });
    const searchRequest = requestFor("1", "ERROR");
    await search.fill("ERROR");
    await searchRequest;
    await expect(diagnostics.getByRole("cell", { name: "20", exact: true })).toBeVisible();
    await expect(diagnostics.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
    const reset = requestFor("1");
    await diagnostics.getByRole("button", { name: "All", exact: true }).click();
    await reset;
    await expect(search).toHaveValue("");
    await expect(firstCount).toBeVisible();

    const recoveryRequest = requestFor("1", caseExecutionId);
    await search.fill(caseExecutionId);
    await recoveryRequest;
    const recoveryRow = diagnostics.getByRole("row").filter({ hasText: "Retry recovery" });
    await expect(recoveryRow.getByRole("cell", { name: "Failed", exact: true })).toBeVisible();
    await expect(recoveryRow.getByRole("cell", { name: "2", exact: true })).toBeVisible();
    await expect(recoveryRow.getByRole("cell", { name: caseExecutionId, exact: true })).toBeVisible();
    await expect(recoveryRow.getByRole("button")).toHaveCount(0);
    await expect(recoveryRow.getByRole("link")).toHaveCount(1);
    await expect(recoveryRow.getByRole("cell", { name: "Failed" }).locator(".vq-state")).toBeVisible();
    for (const name of ["Occurrences", "Attempts"]) {
        await expect(diagnostics.getByRole("columnheader", { name, exact: true })).toHaveCSS("text-align", "center");
    }
    await expect(recoveryRow.getByRole("cell", { name: "2", exact: true })).toHaveCSS("text-align", "center");
    const viewRecovery = recoveryRow.getByRole("link", { name: `View execution attempts for ${caseExecutionId}` });
    const [recoveryPage] = await Promise.all([page.waitForEvent("popup"), viewRecovery.click()]);
    await expect(recoveryPage).toHaveURL(reportPath + `&caseExecutionId=${caseExecutionId}`);
    const detail = recoveryPage.getByRole("region", { name: "Diagnostic execution attempts" });
    await expect(recoveryPage.getByRole("region", { name: "Run summary" })).toHaveCount(0);
    await expect(
        detail.locator(".report-attempt-badges .vq-state").filter({ hasText: /Recovered case/ }),
    ).toBeVisible();
    const firstAttempt = detail.getByRole("tab", { name: "Attempt 1 · Failed" });
    const retryAttempt = detail.getByRole("tab", { name: "Attempt 2 · Passed" });
    await expect(firstAttempt).toHaveAttribute("aria-selected", "true");
    await firstAttempt.press("ArrowDown");
    await expect(retryAttempt).toBeFocused();
    await expect(firstAttempt).toHaveAttribute("aria-selected", "true");
    await retryAttempt.press("Enter");
    await expect(retryAttempt).toHaveAttribute("aria-selected", "true");
    await recoveryPage.close();
    await expect(viewRecovery).toBeVisible();
    await expect(search).toHaveValue(caseExecutionId);

    await search.fill("");
    const filterButton = diagnostics.getByRole("button", { name: "Filter", exact: true });
    const openTypes = async () => {
        await filterButton.click();
        await page.getByRole("menuitem", { name: "Diagnostic type", exact: true }).press("ArrowRight");
    };
    await openTypes();
    const recoveryOption = page.getByRole("menuitemcheckbox", { name: "Retry recovery" });
    await recoveryOption.click();
    await expect(recoveryOption).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(recoveryRow).toBeVisible();
    await expect(diagnostics.getByRole("cell", { name: "Failure groups", exact: true })).toHaveCount(0);
    await openTypes();
    await expect(recoveryOption).toHaveAttribute("aria-checked", "true");
    const failureOption = page.getByRole("menuitemcheckbox", { name: "Failure groups" });
    await failureOption.click();
    await expect(failureOption).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await diagnostics.getByRole("button", { name: "Next", exact: true }).click();
    await expect(recoveryRow).toBeVisible();
    const failureLink = diagnostics.getByRole("link", { name: "View execution attempts for ERROR", exact: true });
    const [failurePage] = await Promise.all([page.waitForEvent("popup"), failureLink.click()]);
    const failureAttempt = failurePage.getByRole("tab", { name: /Attempt 1 · Error/ });
    await expect(failureAttempt).toHaveAttribute("aria-selected", "true");
    await expect(failureAttempt.locator("code")).toHaveText(caseExecutionId.slice(0, 8));
    await expect(failureAttempt.locator("code")).toHaveCSS("font-family", /monospace/u);
    const failureCode = failurePage.locator(".vq-state.report-diagnostic-code");
    await expect(failureCode).toHaveCount(0);
    const diagnosticPage = failurePage.getByRole("region", { name: "Diagnostic execution attempts" });
    await expect(diagnosticPage).toHaveCSS("border-top-width", "0px");
    await failurePage.reload();
    await expect(failureAttempt).toHaveAttribute("aria-selected", "true");
    await failurePage.close();
    await expect(failureLink).toBeVisible();
    await expect(page).toHaveURL(reportPath);
    await diagnostics.getByRole("button", { name: "All", exact: true }).click();
    await expect(firstCount).toBeVisible();
});

test("eight diagnostic pages load while just one owns the live report stream", async ({ page, context }) => {
    await reportFixture(page);
    const releaseStream = Promise.withResolvers<void>();
    let streamingPage: Page | undefined;
    let streamRequests = 0;
    let revoke = false;
    await context.route(`**${runPath}/events/stream`, async (route) => {
        streamRequests++;
        streamingPage = route.request().frame().page();
        await releaseStream.promise;
        await route.abort().catch(() => undefined);
    });
    await context.route(`**${runPath}/report/header`, (route) =>
        revoke
            ? route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Forbidden" } })
            : route.fulfill({ json: { data: header } }),
    );
    await context.route("**/attempts/*/history?*", (route) =>
        route.fulfill({ json: { data: { items: [], hasMore: false, nextSequence: 0 } } }),
    );
    const pages = [page, ...(await Promise.all(Array.from({ length: 7 }, () => context.newPage())))];
    try {
        await Promise.all(pages.map((tab) => tab.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`)));
        await Promise.all(
            pages.map((tab) => expect(tab.getByRole("tab", { name: "Attempt 1 · Failed" })).toBeVisible()),
        );
        expect(streamRequests).toBe(1);
        revoke = true;
        const pollingPage = pages.find((tab) => tab !== streamingPage)!;
        await expect(pollingPage.getByRole("alert")).toHaveText("Forbidden", { timeout: 12_000 });
        await expect(pollingPage.getByRole("tab", { name: "Attempt 1 · Failed" })).toHaveCount(0);
    } finally {
        releaseStream.resolve();
        await Promise.all(pages.slice(1).map((tab) => tab.close()));
    }
});

test("diagnostic attempt tabs load independently of the report summary and request only the active details", async ({
    page,
}) => {
    await reportFixture(page);
    const closeStream = Promise.withResolvers<void>();
    const displayReads: string[] = [];
    const historyReads: string[] = [];
    const evidenceReads: string[] = [];
    const expectedSource = "Configured expected value ".repeat(20).trim();
    let summaryReads = 0;
    await page.route(`**${runPath}/report/header`, (route) => {
        summaryReads++;
        return route.abort();
    });
    await page.route(`**${runPath}/events/stream`, async (route) => {
        await closeStream.promise;
        await route.fulfill({
            contentType: "text/event-stream",
            body: 'event: authorization\ndata: {"code":"REPORT_ACCESS_CHANGED"}\n\n',
        });
    });
    await page.route(`**${runPath}/attempts/*/display`, (route) => {
        const selected = new URL(route.request().url()).pathname.split("/").at(-2);
        if (selected) displayReads.push(selected);
        return route.fulfill({
            json: {
                data: {
                    environment: {},
                    display: {
                        title: selected === attemptId ? "First attempt" : "Retry attempt",
                        caseKey: "demo",
                        steps: [
                            {
                                id: "checkout",
                                assertions: [],
                                observers: [{ id: "checkout-request", method: "POST", path: "/checkout" }],
                            },
                        ],
                    },
                },
            },
        });
    });
    await page.route(`**/attempts/*/history?*`, (route) => {
        const url = new URL(route.request().url());
        const id = url.pathname.split("/").at(-2);
        const after = url.searchParams.get("after");
        historyReads.push(`${id}:${after}`);
        const base = { attemptId: id, timestamp: "2026-12-07T02:00:00Z", valuesAvailable: true };
        const items =
            after === "0"
                ? [
                      { ...base, sequence: 1, type: "ATTEMPT_STARTED", payload: { browserVersion: "158.0.8127.18" } },
                      {
                          ...base,
                          sequence: 2,
                          type: "OBSERVER_RESULT",
                          stepId: "checkout",
                          payload: {
                              observerId: "checkout-request",
                              matchedCount: 2,
                              durationMs: 25,
                              windowMode: "FIXED",
                              ambiguous: false,
                              requests: [
                                  { requestId: "request-example", method: "POST", path: "/checkout", status: 200 },
                                  {
                                      requestId: "pending-request",
                                      method: "GET",
                                      path: `/checkout/${"a".repeat(100)}`,
                                  },
                              ],
                          },
                      },
                  ]
                : [
                      {
                          ...base,
                          sequence: 3,
                          type: "ASSERTION_RESULT",
                          stepId: "checkout",
                          assertionId: "result",
                          payload: {
                              status: "FAILED",
                              durationMs: 45,
                              severity: "BLOCK",
                              expectedSource,
                              expected: 200,
                              actual: { present: true, value: 502 },
                              errorCode: "ASSERTION_FAILED",
                          },
                      },
                  ];
        return route.fulfill({
            json: { data: { items, nextSequence: after === "0" ? 2 : 3, hasMore: after === "0" } },
        });
    });
    await page.route(`**/attempts/*/artifacts?*`, (route) => {
        evidenceReads.push(new URL(route.request().url()).pathname.split("/").at(-2) ?? "");
        return route.fulfill({
            json: { data: pageData([{ id: "diagnostic-artifact", kind: "LOG", sizeBytes: 128, state: "AVAILABLE" }]) },
        });
    });
    try {
        await page.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`);
        const detail = page.getByRole("region", { name: "Diagnostic execution attempts" });
        const first = detail.getByRole("tab", { name: "Attempt 1 · Failed" });
        const retry = detail.getByRole("tab", { name: "Attempt 2 · Passed" });
        const badges = detail.locator(".report-attempt-badges").locator(".vq-state");
        await expect(badges).toHaveText([
            `Case execution ${caseExecutionId}`,
            "First attempt (demo)",
            "Chromium version at Runtime startup · 158.0.8127.18",
        ]);
        await expect(badges.first().locator("code")).toHaveText(caseExecutionId);
        await expect(badges.first().locator("code")).toHaveCSS("font-family", /monospace/u);
        await expect(detail.getByRole("tablist")).toHaveAttribute("aria-orientation", "vertical");
        await expect(first).toHaveAttribute("aria-selected", "true");
        await expect(retry).toHaveAttribute("aria-selected", "false");
        await expect(page.locator("main h1")).toHaveClass("vq-visually-hidden");
        await expect(detail.getByRole("heading", { name: "Steps and assertions", exact: true })).toHaveCount(0);
        expect(displayReads).toEqual([attemptId]);
        const eventTable = detail.getByRole("table", { name: "Steps and assertions" });
        await expect(eventTable.locator("tbody tr")).toHaveCount(3);
        await expect(eventTable.getByRole("columnheader")).toHaveText([
            "Sequence",
            "Event time",
            "Event type",
            "Step / Assertion / Observer",
            "Status",
            "Duration",
            "Severity",
            "Expected source",
            "Expected",
            "Actual",
            "Error code",
            "Request correlation",
        ]);
        await expect(eventTable.getByRole("columnheader", { name: "Sequence" })).toHaveCSS("text-align", "center");
        const start = eventTable.locator("tbody tr").first().getByRole("cell");
        await expect(start.first()).toHaveCSS("text-align", "center");
        await expect(start.nth(5)).toBeEmpty();
        await expect(start.nth(11)).toBeEmpty();
        const assertion = eventTable.locator("tbody tr").nth(2).getByRole("cell");
        await expect(assertion.nth(5)).toHaveText("45 ms");
        const duration = assertion.nth(5).locator(".report-duration-pill");
        await expect(duration.locator("span")).toHaveText(["45", "ms"]);
        const earlierDuration = eventTable.locator("tbody tr").nth(1).locator(".report-duration-pill");
        await expect(earlierDuration).toHaveText("25 ms");
        expect((await duration.boundingBox())!.width).toBe((await earlierDuration.boundingBox())!.width);
        const severity = assertion.nth(6).locator(".vq-state");
        await expect(severity).toHaveText("Block");
        await expect(severity).toHaveAttribute("data-tone", "danger");
        const sourceCell = assertion.nth(7);
        await expect(sourceCell).toHaveText(expectedSource);
        await expect(sourceCell).toHaveCSS("white-space", "nowrap");
        await expect(sourceCell).toHaveCSS("vertical-align", "middle");
        expect(
            await sourceCell.evaluate((cell) => {
                const range = document.createRange();
                range.selectNodeContents(cell);
                return range.getClientRects().length;
            }),
        ).toBe(1);
        expect(await eventTable.evaluate((table) => table.scrollWidth)).toBeGreaterThan(
            await eventTable.evaluate((table) => table.parentElement!.clientWidth),
        );
        const eventViewport = detail.locator(".report-event-viewport");
        await expect(eventViewport).toHaveCSS("border-left-width", "1px");
        await expect(eventViewport).toHaveCSS("border-right-width", "1px");
        const initialViewport = await eventViewport.boundingBox();
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
        await expect(assertion.nth(8)).toHaveText("200");
        await expect(assertion.nth(9)).toHaveText("502");
        await expect(assertion.nth(10)).toHaveText("ASSERTION_FAILED");
        const observer = eventTable.locator("tbody tr").nth(1);
        await expect(observer).not.toContainText("/checkout");
        const requestHeading = eventTable.getByRole("columnheader", { name: "Request correlation", exact: true });
        const requestCell = observer.getByRole("cell").last();
        await expect(requestHeading).toHaveCSS("position", "static");
        await expect(requestCell).toHaveCSS("position", "static");
        const initialRequestX = (await requestCell.boundingBox())!.x;
        await eventTable.evaluate((table) => {
            const viewport = table.parentElement!;
            viewport.scrollLeft = viewport.scrollWidth;
        });
        await expect.poll(async () => (await requestCell.boundingBox())!.x).toBeLessThan(initialRequestX - 100);
        expect(await eventViewport.boundingBox()).toEqual(initialViewport);
        const requestButton = observer.getByRole("button", { name: "View request correlation" });
        await expect(requestButton.locator("svg")).toHaveCount(1);
        await expect(requestButton).toHaveText("");
        await requestButton.hover();
        await expect(page.getByRole("tooltip")).toContainText("View request correlation");
        const requestDialog = page.getByRole("dialog", { name: "Request correlation", exact: true });
        await expect(requestDialog).toHaveCount(0);
        await requestButton.click();
        await expect(requestDialog).toBeVisible();
        await expect(page.locator(".report-request-popover")).toHaveAttribute("data-placement", /^(?:top|bottom)$/u);
        await expect(requestDialog).toBeInViewport({ ratio: 1 });
        await expect(requestDialog).toContainText("Match rule");
        await expect(requestDialog).toContainText("Fixed duration");
        const requests = requestDialog.getByRole("region", { name: "Matched requests" }).getByRole("listitem");
        await expect(requests).toHaveCount(2);
        await expect(requests.first().locator("dt")).toHaveText(["Method", "Status code", "Path", "Request ID"]);
        await expect(requests.first().locator("dd")).toHaveText(["POST", "200", "/checkout", "request-example"]);
        await expect(requests.last().locator("dt")).toHaveText(["Method", "Path", "Request ID"]);
        await expect(requests.last().locator("dd")).toHaveText([
            "GET",
            `/checkout/${"a".repeat(100)}`,
            "pending-request",
        ]);
        await expect(requests.last().locator('[data-request-field="path"] dd')).toHaveCSS("overflow-wrap", "anywhere");
        await expect(requests.last().locator('[data-request-field="path"] dd code')).toHaveCSS(
            "font-family",
            /monospace/u,
        );
        const rule = requestDialog.getByRole("table").getByRole("row").filter({ hasText: "Match rule" });
        await expect(rule.getByRole("rowheader")).toContainText("Match rule");
        const ruleValue = rule.getByRole("cell", { name: "POST /checkout", exact: true });
        await expect(ruleValue).toHaveCSS("border-top-width", "0px");
        await page.keyboard.press("Escape");
        await expect(requestDialog).toHaveCount(0);
        await expect(requestButton).toBeFocused();
        expect(historyReads).toEqual([`${attemptId}:0`, `${attemptId}:2`]);
        expect(evidenceReads).toEqual([]);
        await expect(detail.getByRole("button", { name: "More events", exact: true })).toHaveCount(0);
        const technicalButton = detail.getByRole("button", { name: "Technical details" });
        await expect(detail.locator(".report-event-toolbar")).toContainText("First attempt (demo)");
        await expect(detail.locator(".report-event-toolbar").getByRole("button")).toHaveText([
            "Technical details",
            "Evidence",
        ]);
        await expect(technicalButton.locator("svg")).toHaveCount(0);
        await technicalButton.click();
        const technical = page.getByRole("dialog", { name: "Technical details" });
        await expect(technical.locator(".monaco-editor")).toBeVisible();
        const sourceLines = technical.locator(".view-lines");
        await expect(sourceLines).toContainText("ATTEMPT_STARTED");
        const source = await sourceLines.textContent();
        await technical.getByRole("textbox").press("x");
        await expect(sourceLines).toHaveText(source ?? "");
        const sourceHeight = () =>
            technical.locator(".monaco-editor").evaluate((editor) => {
                const body = editor.closest(".vq-sheet-body")!;
                const { paddingTop, paddingBottom } = getComputedStyle(body);
                const available = body.clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom);
                return { height: editor.clientHeight, available };
            });
        const viewport = page.viewportSize()!;
        await expect
            .poll(async () => {
                const { height, available } = await sourceHeight();
                return Math.abs(available - height);
            })
            .toBeLessThan(2);
        const initialHeight = (await sourceHeight()).height;
        await page.setViewportSize({ ...viewport, height: viewport.height + 140 });
        await expect.poll(async () => (await sourceHeight()).height).toBe(initialHeight + 140);
        await page.setViewportSize(viewport);
        await technical.getByRole("button", { name: "Close", exact: true }).click();
        const evidenceButton = detail.getByRole("button", { name: "Evidence", exact: true });
        await expect(evidenceButton.locator("svg")).toHaveCount(0);
        await evidenceButton.click();
        const evidence = page.getByRole("dialog", { name: "Evidence", exact: true });
        const evidenceTable = evidence.getByRole("table");
        await expect(evidenceTable).not.toContainText("diagnostic-artifact");
        await expect(evidenceTable.getByRole("columnheader", { name: "Evidence ID" })).toHaveCount(0);
        await evidenceTable.getByText("1", { exact: true }).hover();
        await expect(page.getByRole("tooltip")).toHaveText("diagnostic-artifact");
        await expect(evidence.getByRole("button", { name: /^Download Log/ })).toHaveCount(0);
        await expect(evidence.getByRole("button", { name: /^Preview Log/ })).toHaveCount(0);
        expect(evidenceReads).toEqual([attemptId]);
        await evidence.getByRole("button", { name: "Close", exact: true }).click();
        await retry.click();
        await expect(badges.nth(1)).toHaveText("Retry attempt (demo)");
        await expect(detail.getByText("First attempt (demo)")).toHaveCount(0);
        expect(displayReads).toEqual([attemptId, retryId]);
        expect(summaryReads).toBe(0);
    } finally {
        closeStream.resolve();
    }
    await expect(page.locator("main").getByRole("alert").filter({ hasText: "Report access changed." })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Attempt 2 · Passed" })).toHaveCount(0);
});

test("evidence screenshots scale within the preview dialog and remain available as downloads", async ({ page }) => {
    const viewport = { width: 1280, height: 800 };
    await page.setViewportSize(viewport);
    await reportFixture(page, "en", true, "OWNER");
    const images = [
        { id: "small-screenshot", width: 120, height: 80 },
        { id: "large-screenshot", width: 2400, height: 1600 },
    ];
    const data = await page.evaluate((sizes) => {
        return sizes.map(({ width, height }) => {
            const canvas = document.createElement("canvas");
            canvas.width = width;
            canvas.height = height;
            canvas.getContext("2d")!.fillRect(0, 0, width, height);
            return canvas.toDataURL("image/png").split(",")[1];
        });
    }, images);
    await page.route(`**/attempts/${attemptId}/artifacts?*`, (route) =>
        route.fulfill({
            json: {
                data: pageData(
                    images.map(({ id }, index) => ({
                        id,
                        attemptId,
                        kind: "SCREENSHOT",
                        sizeBytes: Buffer.from(data[index], "base64").length,
                        state: "AVAILABLE",
                    })),
                ),
            },
        }),
    );
    const reads: string[] = [];
    for (const [index, { id }] of images.entries()) {
        await page.route(`**/attempts/${attemptId}/artifacts/${id}`, (route) => {
            reads.push(id);
            return route.fulfill({ contentType: "application/octet-stream", body: Buffer.from(data[index], "base64") });
        });
    }
    await page.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`);
    await page.getByRole("button", { name: "Evidence", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Evidence", exact: true });
    await expect(drawer.getByRole("columnheader", { name: "Size (KB)" })).toBeVisible();
    expect((await drawer.boundingBox())!.width).toBeLessThanOrEqual(560);
    for (const [i, { width, height }] of images.entries()) {
        const row = drawer.getByRole("table").locator("tbody tr").nth(i);
        const button = row.getByRole("button", { name: "Preview Screenshot", exact: true });
        await expect(row.getByRole("button")).toHaveText(["", ""]);
        await button.click();
        const preview = page.getByRole("dialog", { name: "Preview Screenshot", exact: true });
        const image = preview.getByRole("img", { name: "Restricted screenshot" });
        await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(width);
        const [dialogBox, imageBox] = await Promise.all([preview.boundingBox(), image.boundingBox()]);
        if (!dialogBox || !imageBox) throw new Error("Expected a visible screenshot dialog");
        expect(dialogBox.width).toBeLessThanOrEqual(viewport.width * 0.75);
        expect(dialogBox.height).toBeLessThanOrEqual(viewport.height * 0.75);
        expect(imageBox.width / imageBox.height).toBeCloseTo(width / height, 2);
        if (i === 0) {
            expect(imageBox.width).toBe(width);
            expect(imageBox.height).toBe(height);
        } else {
            expect(imageBox.width).toBeLessThan(width);
            expect(imageBox.height).toBeLessThan(height);
        }
        await preview.getByRole("button", { name: "Zoom in screenshot", exact: true }).click();
        await expect.poll(async () => (await image.boundingBox())!.width).toBeGreaterThan(imageBox.width);
        await expect.poll(async () => (await preview.boundingBox())!.width).toBeGreaterThan(dialogBox.width);
        await expect.poll(async () => (await preview.boundingBox())!.height).toBeGreaterThan(dialogBox.height);
        await preview.getByRole("button", { name: "Zoom out screenshot", exact: true }).click();
        await expect.poll(async () => (await image.boundingBox())!.width).toBeCloseTo(imageBox.width, 0);
        await preview.getByRole("button", { name: "Close", exact: true }).click();
        await expect(button).toBeFocused();
    }
    const downloading = page.waitForEvent("download");
    await drawer.getByRole("button", { name: "Download Screenshot", exact: true }).first().click();
    expect((await downloading).suggestedFilename()).toBe("evidence-small-screenshot.png");
    expect(reads).toEqual(["small-screenshot", "large-screenshot", "small-screenshot"]);
});

test("evidence previews render HTML safely and preserve read-only source and log text", async ({ page }) => {
    await reportFixture(page, "en", true, "OWNER");
    const files = [
        {
            id: "html",
            kind: "HTML",
            text: '<!doctype html><style>h1{color:rgb(10, 20, 30)}</style><h1>Evidence report</h1><script>document.body.textContent="Unexpected script";</script><img src="https://invalid.example/beacon"><a href="https://invalid.example/other">Related page</a>',
        },
        { id: "json", kind: "DOWNLOAD", text: '{"count":9007199254740993,"tree":{"enabled":true},"count":2}' },
        {
            id: "xml",
            kind: "JUNIT",
            text: '<?xml version="1.0"?><testsuite name="checkout"><testcase><system-out>A  <b/>   B</system-out></testcase></testsuite>',
        },
        { id: "log", kind: "LOG", text: "    first  line\n\n  next\tfield\n" },
        { id: "source", kind: "SOURCE", text: 'export function run() {\n    return "result";\n}' },
    ];
    const external: string[] = [];
    await page.route("https://invalid.example/**", (route) => {
        external.push(route.request().url());
        return route.abort();
    });
    await page.route(`**/attempts/${attemptId}/artifacts?*`, (route) =>
        route.fulfill({
            json: {
                data: pageData(
                    files.map(({ id, kind, text }) => ({
                        id,
                        kind,
                        attemptId,
                        state: "AVAILABLE",
                        sizeBytes: Buffer.byteLength(text),
                    })),
                ),
            },
        }),
    );
    for (const { id, text } of files) {
        await page.route(`**/attempts/${attemptId}/artifacts/${id}`, (route) =>
            route.fulfill({ contentType: "application/octet-stream", body: text }),
        );
    }

    await page.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`);
    await page.getByRole("button", { name: "Evidence", exact: true }).click();
    const evidence = page.getByRole("dialog", { name: "Evidence", exact: true });
    const open = async (kind: string) => {
        const name = `Preview ${kind}`;
        await evidence.getByRole("button", { name, exact: true }).click();
        return page.getByRole("dialog", { name, exact: true });
    };
    const html = await open("HTML report");
    await expect(html.locator("iframe")).toHaveAttribute("sandbox", "");
    const report = html.frameLocator("iframe");
    await expect(report.getByRole("heading", { name: "Evidence report" })).toHaveCSS("color", "rgb(10, 20, 30)");
    await expect(report.getByText("Related page")).not.toHaveAttribute("href");
    await expect(report.getByText("Unexpected script")).toHaveCount(0);
    expect(external).toEqual([]);
    await html.getByRole("button", { name: "Close", exact: true }).click();

    for (const [kind, content] of [
        [
            "Downloaded file",
            ["{", '  "count": 9007199254740993,', '  "tree": {', '    "enabled": true', "  },", '  "count": 2', "}"],
        ],
        [
            "JUnit report",
            [
                '<?xml version="1.0"?>',
                '<testsuite name="checkout">',
                "  <testcase>",
                "    <system-out>A  <b/>   B</system-out>",
                "  </testcase>",
                "</testsuite>",
            ],
        ],
        ["Source file", ["export function run() {", '    return "result";', "}"]],
    ] as const) {
        const preview = await open(kind);
        const lines = preview.locator(".view-line");
        const readLines = () =>
            lines.evaluateAll((visible) => visible.map((line) => line.textContent?.replaceAll("\u00a0", " ")));
        await expect.poll(readLines).toEqual(content);
        await preview.getByRole("textbox").press("x");
        await expect.poll(readLines).toEqual(content);
        await preview.getByRole("button", { name: "Close", exact: true }).click();
    }

    const logs = await open("Log");
    const lines = logs.locator("pre");
    await expect(lines).toHaveCSS("white-space", "pre");
    expect(await lines.textContent()).toBe(files[3].text);
});

test("execution attempts filter status before paging and open case evidence without leaving the table", async ({
    page,
}) => {
    await reportFixture(page);
    const queued = Array.from({ length: 10 }, (_, index) => ({
        id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        state: "QUEUED",
        outcome: null,
        attempts: [],
    }));
    const failure = {
        id: caseExecutionId,
        state: "FINISHED",
        outcome: "FAILED",
        attempts: [{ id: attemptId, attemptNo: 1, phase: "FINISHED", outcome: "FAILED", facts: {}, compensations: [] }],
    };
    await page.route(`**${runPath}/report/cases?*`, (route) => {
        const { searchParams } = new URL(route.request().url());
        const status = searchParams.get("status");
        const exact = searchParams.get("caseExecutionId");
        const current = Number(searchParams.get("page"));
        const size = Number(searchParams.get("size"));
        const matches = [...queued, failure].filter(
            (row) => (!exact || exact === row.id) && (!status || status === (row.outcome ?? row.state)),
        );
        return route.fulfill({
            json: {
                data: {
                    items: matches.slice((current - 1) * size, current * size),
                    total: matches.length,
                    totalPages: Math.ceil(matches.length / size),
                    page: current,
                    size,
                },
            },
        });
    });
    await page.goto(reportPath);
    const attemptsTab = page.getByRole("tab", { name: "Execution attempts", exact: true });
    await attemptsTab.click();
    const attempts = page.getByRole("region", { name: "Execution attempts", exact: true });
    await expect(attempts.getByRole("rowheader").first()).toHaveCSS("font-weight", "400");
    await attempts.getByRole("button", { name: "Next", exact: true }).click();
    await attempts.getByRole("button", { name: "Attempt 1 · Failed", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Case execution evidence" });
    const details = drawer.getByRole("region", { name: "Attempt details", exact: true });
    await expect(details.getByRole("heading", { name: /Recovered case/ })).toBeVisible();
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(attemptsTab).toHaveAttribute("aria-selected", "true");
    await expect(attempts.getByRole("rowheader")).toHaveCount(1);
    await attempts.getByRole("button", { name: "Previous", exact: true }).click();
    await expect(attempts.getByRole("rowheader")).toHaveCount(10);
    await attempts.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("menuitem", { name: "Status", exact: true }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "Failed", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(attempts.getByRole("rowheader")).toHaveCount(1);
    await expect(attempts.getByRole("button", { name: "Attempt 1 · Failed", exact: true })).toBeVisible();
    await attempts.getByRole("button", { name: "All", exact: true }).click();
    await expect(attempts.getByRole("rowheader")).toHaveCount(10);
});

test("run evidence pages across cases and the evidence column shows only the selected case", async ({ page }) => {
    await reportFixture(page);
    const otherCase = "99999999-9999-4999-8999-999999999999";
    const otherAttempt = "88888888-8888-4888-8888-888888888888";
    const cases = [
        {
            id: caseExecutionId,
            state: "FINISHED",
            outcome: "PASSED",
            attempts: [
                { id: attemptId, attemptNo: 1, phase: "FINISHED", outcome: "PASSED", facts: {}, compensations: [] },
            ],
        },
        {
            id: otherCase,
            state: "FINISHED",
            outcome: "UNSTABLE",
            attempts: [
                { id: otherAttempt, attemptNo: 1, phase: "FINISHED", outcome: "FAILED", facts: {}, compensations: [] },
                { id: retryId, attemptNo: 2, phase: "FINISHED", outcome: "PASSED", facts: {}, compensations: [] },
            ],
        },
    ];
    const artifacts = Array.from({ length: 12 }, (_, index) => ({
        id: `evidence-${index + 1}`,
        attemptId: [otherAttempt, retryId][index - 10] ?? attemptId,
        caseExecutionId: index >= 10 ? otherCase : caseExecutionId,
        attemptNo: index === 11 ? 2 : 1,
        kind: "TRACE",
        state: "AVAILABLE",
        sizeBytes: 128,
    }));
    const evidenceQueries: URLSearchParams[] = [];
    await page.route(`**${runPath}/report/cases?*`, (route) => {
        const scope = new URL(route.request().url()).searchParams.get("caseExecutionId");
        return route.fulfill({ json: { data: pageData(cases.filter((row) => !scope || row.id === scope)) } });
    });
    await page.route(`**${runPath}/report/artifacts?*`, (route) => {
        const params = new URL(route.request().url()).searchParams;
        evidenceQueries.push(params);
        const scope = params.get("caseExecutionId");
        const rows = artifacts.filter((row) => !scope || row.caseExecutionId === scope);
        const page = Number(params.get("page"));
        const size = Number(params.get("size"));
        return route.fulfill({
            json: {
                data: {
                    items: rows.slice((page - 1) * size, page * size),
                    page,
                    size,
                    total: rows.length,
                    totalPages: Math.ceil(rows.length / size),
                },
            },
        });
    });
    await page.goto(reportPath);
    const evidenceTab = page.getByRole("tab", { name: "Evidence", exact: true });
    await evidenceTab.click();
    const evidencePanel = page.getByRole("tabpanel", { name: "Evidence", exact: true });
    const table = evidencePanel.getByRole("table", { name: "Run evidence" });
    await expect(table.getByRole("cell", { name: "evidence-1", exact: true })).toBeVisible();
    await expect(table.getByRole("cell", { name: otherCase })).toHaveCount(0);
    await evidencePanel.getByRole("button", { name: "Next", exact: true }).click();
    await expect(table.getByRole("cell", { name: "evidence-11", exact: true })).toBeVisible();
    await expect(table.getByRole("cell", { name: otherCase })).toHaveCount(2);
    expect(
        evidenceQueries.filter((query) => !query.has("caseExecutionId")).map((query) => query.get("page")),
    ).toContain("2");
    const attemptsTab = page.getByRole("tab", { name: "Execution attempts", exact: true });
    await attemptsTab.click();
    const attempts = page.getByRole("table", { name: "Execution attempts", exact: true });
    await expect(attempts.getByRole("columnheader", { name: "Evidence" })).toBeVisible();
    await attempts.getByRole("row").last().getByRole("button", { name: "View case execution evidence" }).click();
    const drawer = page.getByRole("dialog", { name: "Case execution evidence" });
    const caseEvidence = drawer.getByRole("table", { name: "Case execution evidence" });
    await expect(caseEvidence.locator("tbody tr")).toHaveCount(2);
    await expect(caseEvidence.getByRole("columnheader", { name: "Evidence ID" })).toHaveCount(0);
    await caseEvidence.locator("tbody tr").last().getByRole("cell").first().locator("span").hover();
    await expect(page.getByRole("tooltip")).toHaveText("evidence-12");
    expect(evidenceQueries.at(-1)?.get("caseExecutionId")).toBe(otherCase);
    await drawer.getByRole("combobox", { name: "Attempt" }).click();
    await page.getByRole("option", { name: /Attempt 2/ }).click();
    await expect(drawer.getByRole("region", { name: "Attempt details" })).toBeVisible();
    await expect(drawer.getByRole("combobox", { name: "Attempt" })).toContainText("Attempt 2");
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(attemptsTab).toHaveAttribute("aria-selected", "true");
    await evidenceTab.click();
    await expect(table.getByRole("cell", { name: "evidence-11", exact: true })).toBeVisible();
});

test("Chinese diagnostics stops showing rows when the current query is denied", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await reportFixture(page, "zh");
    await page.goto(reportPath);
    const diagnostics = page.getByRole("region", { name: "执行诊断" });
    const firstCount = diagnostics
        .getByRole("cell", { name: "10", exact: true })
        .and(diagnostics.locator("td:not(.vq-table-row-number)"));
    await expect(diagnostics.getByRole("columnheader", { name: "失败代码 / 用例执行 ID" })).toBeVisible();
    await expect(firstCount).toBeVisible();
    const search = diagnostics.getByRole("searchbox", { name: "搜索失败代码或用例执行 ID" });
    await search.fill("revoked");
    await expect(diagnostics.getByRole("alert")).toHaveText("无法查看执行诊断");
    await expect(firstCount).toHaveCount(0);
    await diagnostics.getByRole("button", { name: "查看全部", exact: true }).click();
    await expect(firstCount).toBeVisible();
});

test("workspace log configuration controls visibility independently of retained rows", async ({ page }) => {
    await reportFixture(page);
    let configured = false;
    await page.route(`**${runPath}/system-logs?*`, (route) =>
        route.fulfill({
            json: {
                data: {
                    ...pageData(
                        configured
                            ? []
                            : [
                                  {
                                      id: attemptId,
                                      eventAt: "2026-12-07T00:00:00Z",
                                      level: "INFO",
                                      service: "checkout",
                                      message: "Previously retained",
                                  },
                              ],
                    ),
                    sourceConfigured: configured,
                },
            },
        }),
    );
    const load = () =>
        Promise.all([
            page.waitForResponse((response) => new URL(response.url()).pathname === runPath + "/system-logs"),
            page.goto(reportPath),
        ]);
    const logs = page.getByRole("table", { name: "System logs", exact: true });
    await load();
    await expect(page.getByRole("table", { name: "Execution diagnostics", exact: true })).toBeVisible();
    await expect(logs).toHaveCount(0);
    await expect(page.getByText("Previously retained", { exact: true })).toHaveCount(0);
    const systemLogsTab = page.getByRole("tab", { name: "System logs" });
    await expect(systemLogsTab).toHaveCount(0);
    configured = true;
    await load();
    await page.getByRole("searchbox", { name: "Search failure codes or case execution IDs" }).fill("ERROR");
    await systemLogsTab.click();
    await expect(page.getByRole("table", { name: "Execution diagnostics", exact: true })).toHaveCount(0);
    await expect(logs).toBeVisible();
    await expect(logs.getByRole("cell", { name: "No system logs", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Execution diagnostics" }).click();
    await expect(page.getByRole("searchbox", { name: "Search failure codes or case execution IDs" })).toHaveValue(
        "ERROR",
    );
    await page.goto(reportPath + "#system-logs");
    await expect(systemLogsTab).toHaveAttribute("aria-selected", "true");
});

test("a rejected report does not request diagnostics", async ({ page }) => {
    const diagnosticReads = await reportFixture(page, "en", false);
    await page.goto(reportPath);
    await expect(page.getByRole("button", { name: "Reload report and history" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Execution diagnostics" })).toHaveCount(0);
    expect(diagnosticReads()).toBe(0);
});

test("combined report filters, standalone detail and Back preserve the matching history page", async ({ page }) => {
    await reportFixture(page);
    await page.addInitScript((id) => localStorage.setItem(`veriq.time-zone.${id}`, "Asia/Shanghai"), user.id);
    const queries: URLSearchParams[] = [];
    const matching = Array.from({ length: 12 }, (_, index) => ({
        id: index === 11 ? runId : `44444444-4444-4444-8444-${String(index).padStart(12, "0")}`,
        state: "FINISHED",
        outcome: "PASSED",
        source: "CONNECTED_LOCAL",
        createdAt: "2026-12-01T03:45:00Z",
    }));
    const imported = { ...matching[0], id: "88888888-8888-4888-8888-888888888888", source: "OFFLINE_IMPORT" };
    await page.route(`**/api/v1/workspaces/${workspace.id}/runs?*`, (route) => {
        const query = new URL(route.request().url()).searchParams;
        queries.push(query);
        const rows = query.has("sources") ? matching : [imported, ...matching];
        const page = Number(query.get("page"));
        const size = Number(query.get("size"));
        return route.fulfill({
            json: {
                data: {
                    items: rows.slice((page - 1) * size, page * size),
                    page,
                    size,
                    total: rows.length,
                    totalPages: Math.ceil(rows.length / size),
                },
            },
        });
    });
    await page.goto(`/reports?workspaceId=${workspace.id}`);
    const history = page.getByRole("table", { name: "Run history" });
    await expect(history.getByRole("cell", { name: imported.id, exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Run history" })).toHaveCount(0);
    await expect(page.getByText("Workspace audit", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const filter = page.getByRole("dialog", { name: "Filter reports" });
    const combo = (name: string) => filter.getByRole("combobox", { name, exact: true });
    const source = await combo("Source").boundingBox();
    const state = await combo("Status").boundingBox();
    const outcome = await combo("Outcome").boundingBox();
    const start = filter.getByLabel("Start time");
    const end = filter.getByLabel("End time");
    const startBox = await start.boundingBox();
    const endBox = await end.boundingBox();
    if (!source || !state || !outcome || !startBox || !endBox) throw new Error("Report filter layout is missing");
    expect(source.y + source.height).toBeLessThan(state.y);
    expect(state.y).toBeCloseTo(outcome.y, 0);
    expect(startBox.y).toBeCloseTo(endBox.y, 0);
    expect(startBox.y).toBeGreaterThan(state.y + state.height);
    for (const [label, first, second] of [
        ["Source", "Connected local", "Managed cloud"],
        ["Status", "Queued", "Finished"],
        ["Outcome", "Passed", "Pending"],
    ]) {
        for (const value of [first, second]) {
            const picker = combo(label);
            if ((await picker.getAttribute("aria-expanded")) !== "true") await picker.click();
            await filter.getByRole("option", { name: value, exact: true }).click();
        }
        await combo(label).press("Escape");
    }
    await start.fill("2026-12-01T10:00");
    await end.fill("2026-12-01T09:30");
    await filter.getByRole("button", { name: "Apply filters" }).click();
    await expect(filter).toBeVisible();
    expect(queries.some((query) => query.has("from"))).toBe(false);
    await end.fill("2026-12-02T10:00");
    await filter.getByRole("button", { name: "Apply filters" }).click();
    await expect.poll(() => queries.at(-1)?.get("to")).toBe("2026-12-02T02:00:00.000Z");
    await expect(history.getByRole("cell", { name: imported.id, exact: true })).toHaveCount(0);
    const applied = queries.at(-1)!;
    expect(applied.get("from")).toBe("2026-12-01T02:00:00.000Z");
    expect(applied.get("sources")?.split(",").sort()).toEqual(["CONNECTED_LOCAL", "MANAGED_CLOUD"]);
    expect(applied.get("states")?.split(",").sort()).toEqual(["FINISHED", "QUEUED"]);
    expect(applied.get("outcomes")?.split(",").sort()).toEqual(["PASSED", "PENDING"]);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect.poll(() => queries.at(-1)?.get("page")).toBe("2");
    await history.getByRole("button", { name: `View report for run ${runId}` }).click();
    await expect(page).toHaveURL(reportPath);
    const detail = page.getByRole("region", { name: "Run report", exact: true });
    const sections = detail.locator(":scope > section");
    await expect(sections).toHaveCount(2);
    for (const [i, name] of ["Run summary", "Diagnostics and logs"].entries()) {
        await expect(sections.nth(i)).toHaveAccessibleName(name);
    }
    await expect(history).toHaveCount(0);
    await sections.nth(1).getByRole("tab", { name: "System logs" }).click();
    await expect(sections.nth(1).getByRole("table", { name: "System logs", exact: true })).toBeVisible();
    await page.goBack();
    await expect(history).toBeVisible();
    await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await expect(start).toHaveValue("2026-12-01T10:00");
    await filter.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect.poll(() => queries.at(-1)?.has("outcomes")).toBe(false);
    expect(queries.at(-1)?.get("page")).toBe("1");
    await expect(history.getByRole("cell", { name: imported.id, exact: true })).toBeVisible();
});

for (const [language, theme] of [
    ["en", "light"],
    ["zh", "dark"],
] as const) {
    test(`report and case loading stay silent in ${language} ${theme}`, async ({ page }) => {
        await reportFixture(page, language);
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        const loadReport = Promise.withResolvers<void>();
        const loadCases = Promise.withResolvers<void>();
        const loadDrawer = Promise.withResolvers<void>();
        const row = {
            id: caseExecutionId,
            state: "FINISHED",
            outcome: "PASSED",
            attempts: [{ id: attemptId, attemptNo: 1, phase: "FINISHED", facts: {}, compensations: [] }],
        };
        await page.route(`**${runPath}/report/header`, async (route) => {
            await loadReport.promise;
            await route.fulfill({ json: { data: header } });
        });
        await page.route(`**${runPath}/events/stream`, (route) =>
            route.fulfill({ contentType: "text/event-stream", body: "" }),
        );
        await page.route(`**${runPath}/report/cases?*`, async (route) => {
            const exact = new URL(route.request().url()).searchParams.has("caseExecutionId");
            await (exact ? loadDrawer.promise : loadCases.promise);
            await route.fulfill({ json: { data: pageData([row]) } });
        });
        const zh = language === "zh";
        const message = /正在加载|加载完成|Loading report|Loading case executions|Loading complete/i;
        try {
            await page.goto(reportPath);
            const loading = page.locator("main .vq-page-loading");
            await expect(loading).toBeVisible();
            const accessibleText = loading.locator(".vq-visually-hidden");
            await expect(accessibleText).toHaveText(zh ? "正在加载" : "Loading");
            await expect(accessibleText).toHaveCSS("position", "absolute");
            await expect(loading.locator("span:not(.vq-visually-hidden)")).toHaveText("");
            loadReport.resolve();
            const attempts = zh ? "执行尝试" : "Execution attempts";
            await page.getByRole("tab", { name: attempts, exact: true }).click();
            const table = page.getByRole("table", { name: attempts, exact: true });
            await expect(table.locator('tbody[aria-busy="true"]')).toBeAttached();
            await expect(table.getByText(message)).toHaveCount(0);
            loadCases.resolve();
            await table.getByRole("button", { name: /^(Attempt|尝试) 1/ }).click();
            const drawer = page.getByRole("dialog", { name: zh ? "用例执行证据" : "Case execution evidence" });
            await expect(drawer.locator('[aria-busy="true"]')).toBeAttached();
            await expect(drawer.getByText(message)).toHaveCount(0);
            loadDrawer.resolve();
            await expect(drawer.getByRole("heading", { name: /Recovered case/ })).toBeVisible();
            await expect(drawer.getByText(message)).toHaveCount(0);
        } finally {
            loadReport.resolve();
            loadCases.resolve();
            loadDrawer.resolve();
        }
    });

    test(`report summary badges, metrics and gate reasons in ${language} ${theme}`, async ({ page }) => {
        await reportFixture(page, language, true, "EDITOR");
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        await page.goto(reportPath);
        const zh = language === "zh";
        const summary = page.getByRole("region", { name: zh ? "运行摘要" : "Run summary" });
        const badges = summary.locator("header .vq-state");
        await expect(badges).toHaveText(
            zh ? ["不稳定", "联网本地", "已结束"] : ["Unstable", "Connected local", "Finished"],
        );
        const agent = summary.getByRole("button", { name: zh ? "与 Agent 分析报告" : "Analyze report with Agent" });
        await expect(agent).toBeVisible();
        await expect(summary.getByRole("button")).toHaveCount(1);
        const height = (await agent.boundingBox())?.height;
        for (const badge of await badges.all()) expect((await badge.boundingBox())?.height).toBe(height);
        const colors = await badges.evaluateAll((items) => items.map((item) => getComputedStyle(item).backgroundColor));
        expect(new Set(colors).size).toBe(3);
        for (const badge of await summary.locator(".vq-state").all()) {
            await expect(badge).toHaveCSS("text-shadow", "none");
            await expect(badge).toHaveCSS("font-weight", "400");
        }
        await expect(summary.getByRole("term")).toHaveText(
            zh
                ? ["执行时门禁", "当前门禁", "用例", "首次通过", "重试通过", "基础设施错误"]
                : ["Gate at execution", "Gate now", "Cases", "First pass", "Retry pass", "Infrastructure errors"],
        );
        const gates = summary.getByRole("definition");
        await expect(gates.nth(0)).toContainText(zh ? "本次运行未通过" : "The run did not pass");
        await expect(gates.nth(0)).not.toContainText(
            zh ? "执行设备授权已失效" : "The execution device is no longer authorized",
        );
        await expect(gates.nth(1)).toContainText(
            zh ? "执行设备授权已失效" : "The execution device is no longer authorized",
        );
        await expect(summary).not.toContainText(
            /EXECUTION_NOT_FORMAL|OUTCOME_NOT_PASSED|RUN_NOT_PASSED|AUTHORITY_REVOKED/,
        );
        await expect(gates.nth(3)).toHaveText("0");
        const tables = page.getByRole("region", { name: zh ? "诊断与日志" : "Diagnostics and logs" });
        await expect(tables).toHaveCSS("border-top-width", "0px");
        const framedTables = tables.locator(".report-diagnostics .vq-data-table, #system-logs .vq-data-table");
        await expect(framedTables).toHaveCount(2);
        for (const table of await framedTables.all()) {
            await expect(table).toHaveCSS("border-top-width", "1px");
        }
    });

    test(`case identities and attempt evidence in ${language} ${theme}`, async ({ page }) => {
        await reportFixture(page, language);
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        const historical = "99999999-9999-4999-8999-999999999999";
        await page.route(`**${runPath}/report/cases?*`, (route) =>
            route.fulfill({
                json: {
                    data: pageData([
                        { id: caseExecutionId, state: "QUEUED", outcome: null, attempts: [] },
                        {
                            id: historical,
                            state: "FINISHED",
                            outcome: "PASSED",
                            attempts: [
                                { id: attemptId, attemptNo: 1, phase: "FINISHED", facts: {}, compensations: [] },
                            ],
                        },
                    ]),
                },
            }),
        );
        let resume = () => {};
        const blocked = new Promise<void>((resolve) => (resume = resolve));
        await page.route(`**${runPath}/attempts/${attemptId}/display`, async (route) => {
            await blocked;
            await route.fulfill({ json: { data: { environment: {}, display: null, metadataStatus: "ABSENT" } } });
        });
        const displayRequest = page.waitForRequest((request) =>
            request.url().endsWith(`/attempts/${attemptId}/display`),
        );
        await page.goto(reportPath);
        await displayRequest;
        const zh = language === "zh";
        const caseLabel = zh ? "用例执行" : "Case execution";
        const queued = `${caseLabel} ${caseExecutionId}`;
        const passed = `${caseLabel} ${historical}`;
        const attemptsTab = zh ? "执行尝试" : "Execution attempts";
        await page.getByRole("tab", { name: attemptsTab, exact: true }).click();
        const attemptsTable = page.getByRole("table", { name: attemptsTab, exact: true });
        await expect(attemptsTable).toBeVisible();
        try {
            await expect(attemptsTable.getByRole("rowheader", { name: queued, exact: true })).toBeVisible();
            await expect(attemptsTable.getByRole("rowheader", { name: passed, exact: true })).toBeVisible();
        } finally {
            resume();
        }
        const waiting = zh ? "正在等待执行设备领取任务。" : "Waiting for an execution device to claim this case.";
        await expect(page.getByText(waiting)).toBeVisible();
        await page.getByRole("button", { name: /(?:Attempt|尝试) 1/ }).click();
        const drawer = page.getByRole("dialog", { name: zh ? "用例执行证据" : "Case execution evidence" });
        await expect(
            drawer.getByText(zh ? "此报告没有记录步骤名称。" : "This report has no recorded step names."),
        ).toBeVisible();
        await drawer.getByRole("button", { name: zh ? "关闭" : "Close", exact: true }).click();
        await expect(page.getByRole("tab", { name: attemptsTab, exact: true })).toHaveAttribute(
            "aria-selected",
            "true",
        );
        await expect(attemptsTable.getByRole("rowheader", { name: passed, exact: true })).toBeVisible();
    });
}

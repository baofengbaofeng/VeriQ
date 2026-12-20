import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { test } from "../support/editor-fixture";
import type { components } from "@veriq/contracts/openapi";
import { expect, type Locator, type Page } from "@playwright/test";
import { chooseLanguage, expectTabContentGap, setConsoleTheme } from "../support/console-controls";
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
const liveHeader = { ...header, run: { ...header.run, state: "RUNNING", outcome: undefined } };
const failureGroups = [
    { kind: "FAILURE", code: "FAILED", occurrences: 10 },
    ...Array.from({ length: 9 }, (_, i) => ({ kind: "FAILURE", code: `FAILURE_${i + 1}`, occurrences: 1 })),
    { kind: "FAILURE", code: "ERROR", occurrences: 20 },
];
const retryRecovery = [{ kind: "RETRY_RECOVERY", caseExecutionId, firstOutcome: "FAILED", attemptCount: 2 }];

async function reportFixture(page: Page, language = "en", reportAllowed = true, role = "VIEWER") {
    const context = page.context();
    await consoleFixture(context, language, role);
    await context.route("**/attempts/*/history?*", (route) =>
        route.fulfill({ json: { items: [], hasMore: false, nextSequence: 0 } }),
    );
    let diagnosticReads = 0;
    await context.route(`**${runPath}/**`, (route) => {
        const { pathname, searchParams } = new URL(route.request().url());
        const data = (value: unknown) => route.fulfill({ json: value });
        const denied = () => route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Forbidden" } });
        switch (pathname.slice(runPath.length)) {
            case "/document":
                return data({
                    revision: 1,
                    latest: 1,
                    manage: false,
                    execute: false,
                    repositoryBytes: 0,
                    run: header.run,
                    generatedAt: "2026-01-01T00:00:00Z",
                    attempts: [
                        {
                            job: caseExecutionId,
                            attempt: attemptId,
                            elapsedMs: null,
                            outcome: "FAILED",
                            evidence: "RETIRED",
                        },
                        {
                            job: caseExecutionId,
                            attempt: retryId,
                            elapsedMs: 42,
                            outcome: "PASSED",
                            evidence: "ACKNOWLEDGED",
                        },
                    ],
                    defects: [],
                    totals: { FAILED: 1 },
                    confidence: {
                        algorithm: "VQ-1",
                        score: 79.99,
                        availableWeight: 65,
                        axes: [20, 20, 20, 15, 15, 10].map((weight, i) => ({
                            weight,
                            value: i ? 100 : null,
                            hits: i ? 1 : 0,
                            total: i ? 1 : 0,
                        })),
                    },
                });
            case "/system-logs":
                return data({ ...pageData(), sourceConfigured: true });
            case "/report/header":
                return reportAllowed ? data(header) : denied();
            case "/events/stream":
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

test("the first report tab combines diagnosis filters with the complete retry chain", async ({ page }) => {
    await reportFixture(page);
    const recovery = {
        id: caseExecutionId,
        state: "FINISHED",
        outcome: "UNSTABLE",
        diagnostics: { failureCodes: ["FAILED"], retryRecovered: true },
        attempts: [
            { id: attemptId, attemptNo: 1, phase: "FINISHED", outcome: "FAILED", facts: {}, compensations: [] },
            { id: retryId, attemptNo: 2, phase: "FINISHED", outcome: "PASSED", facts: {}, compensations: [] },
        ],
    };
    const queued = Array.from({ length: 10 }, (_, index) => ({
        id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        state: "QUEUED",
        attempts: [],
        diagnostics: { failureCodes: [], retryRecovered: false },
    }));
    await page.context().route(`**${runPath}/report/cases?*`, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const exact = params.get("caseExecutionId");
        const diagnostics = params.has("diagnosticKinds") || params.has("failureCodes");
        const matching = exact || diagnostics ? [recovery] : [...queued, recovery];
        const position = Number(params.get("page"));
        const size = Number(params.get("size"));
        return route.fulfill({
            json: {
                items: matching.slice((position - 1) * size, position * size),
                total: matching.length,
                totalPages: Math.ceil(matching.length / size),
                page: position,
                size,
            },
        });
    });
    await page.goto(reportPath);
    const tabs = page.getByRole("tablist", { name: "Diagnostics and logs" });
    await expect(tabs.getByRole("tab").first()).toHaveText("Execution attempts");
    await expect(tabs.getByRole("tab", { name: "Execution diagnostics", exact: true })).toHaveCount(0);
    const attempts = page.getByRole("region", { name: "Execution attempts", exact: true });
    await expectTabContentGap(tabs, attempts);
    await expect(attempts.getByRole("columnheader", { name: "Diagnostics", exact: true })).toBeVisible();
    await attempts.getByRole("button", { name: "Next", exact: true }).click();
    const recoveredRow = attempts.getByRole("row").filter({ hasText: "Retry recovery" });
    await expect(recoveredRow).toContainText("Execution failed");
    await expect(attempts.getByRole("columnheader", { name: "Diagnostics", exact: true })).toHaveCSS(
        "text-align",
        "center",
    );
    await expect(recoveredRow.locator(".report-attempt-diagnostics")).toHaveCSS("justify-content", "center");
    const filter = attempts.getByRole("button", { name: "Filter", exact: true });
    await filter.click();
    await page.getByRole("menuitem", { name: "Diagnostic type", exact: true }).press("ArrowRight");
    const typeMatch = page.waitForRequest((request) => {
        const params = new URL(request.url()).searchParams;
        return params.get("diagnosticKinds") === "RETRY_RECOVERY" && params.get("page") === "1";
    });
    await page.getByRole("menuitemcheckbox", { name: "Retry recovery", exact: true }).click();
    await typeMatch;
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await filter.click();
    await page.getByRole("menuitem", { name: "Failure code", exact: true }).press("ArrowRight");
    const codeMatch = page.waitForRequest((request) => {
        const params = new URL(request.url()).searchParams;
        return params.get("includeDiagnostics") === "true" && params.get("failureCodes") === "FAILED";
    });
    await page.getByRole("menuitemcheckbox", { name: "Execution failed (10)", exact: true }).click();
    await codeMatch;
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    const retry = recoveredRow.getByRole("link", { name: "Attempt 2 Passed", exact: true });
    await expect(recoveredRow.getByRole("link", { name: "Attempt 1 Failed", exact: true })).toBeVisible();
    const [detail] = await Promise.all([page.waitForEvent("popup"), retry.click()]);
    await expect(detail).toHaveURL(reportPath + `&caseExecutionId=${caseExecutionId}&attemptId=${retryId}`);
    const retryTab = detail.getByRole("tab", { name: "Attempt 2 · Passed", exact: true });
    await expect(retryTab).toHaveAttribute("aria-selected", "true");
    await detail.reload();
    await expect(retryTab).toHaveAttribute("aria-selected", "true");
    await detail.close();

    const view = recoveredRow.getByRole("link", { name: `View execution attempts for ${caseExecutionId}` });
    const [casePage] = await Promise.all([page.waitForEvent("popup"), view.click()]);
    await expect(casePage.getByRole("tab", { name: "Attempt 1 · Failed", exact: true })).toHaveAttribute(
        "aria-selected",
        "true",
    );
    await casePage.close();
    await expect(page).toHaveURL(reportPath);
    await expect(retry).toBeVisible();
    await attempts.getByRole("button", { name: "All", exact: true }).click();
    await expect(attempts.getByRole("rowheader")).toHaveCount(10);
});

test("finished reports follow a live retry and a retry completed while away", async ({ page }) => {
    await reportFixture(page);
    const finish = Promise.withResolvers<void>();
    let live = false;
    let version = 1;
    let streams = 0;
    await page.route(`**${runPath}/report/header`, (route) => route.fulfill({ json: live ? liveHeader : header }));
    await page.route(`**${runPath}/events/stream`, async (route) => {
        streams++;
        await finish.promise;
        await route.fulfill({
            contentType: "text/event-stream",
            body: `event: header\ndata: ${JSON.stringify(header)}\n\n`,
        });
    });
    await page.route(`**${runPath}/report/cases?*`, (route) =>
        route.fulfill({
            json: pageData([
                {
                    id: caseExecutionId,
                    state: live ? "RUNNING" : "FINISHED",
                    diagnostics: { failureCodes: [], retryRecovered: false },
                    attempts: [
                        {
                            id: version === 1 ? attemptId : retryId,
                            attemptNo: version,
                            phase: "CLOSED",
                            outcome: "PASSED",
                            facts: {},
                            compensations: [],
                        },
                    ],
                },
            ]),
        }),
    );
    const refocus = () =>
        page.evaluate(() => {
            window.dispatchEvent(new Event("focus"));
            document.dispatchEvent(new Event("visibilitychange"));
        });
    await page.goto(reportPath);
    const attempt = (n: number) => page.getByRole("link", { name: `Attempt ${n} Passed`, exact: true });
    const summary = page.locator(".report-summary-status");
    await expect(attempt(1)).toBeVisible();
    try {
        live = true;
        version = 2;
        await refocus();
        await expect(summary).toContainText("Running");
        await expect(attempt(2)).toBeVisible();
        await refocus();
        await expect.poll(() => streams).toBe(1);
    } finally {
        live = false;
        version = 3;
        finish.resolve();
    }
    await expect(summary).toContainText("Finished");
    await expect(attempt(3)).toBeVisible();
    version = 4;
    await refocus();
    await expect(attempt(4)).toBeVisible();
    expect(streams).toBe(1);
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
            : route.fulfill({ json: liveHeader }),
    );
    await context.route("**/attempts/*/history?*", (route) =>
        route.fulfill({ json: { items: [], hasMore: false, nextSequence: 0 } }),
    );
    const pages = [page, ...(await Promise.all(Array.from({ length: 7 }, () => context.newPage())))];
    try {
        await Promise.all(pages.map((tab) => tab.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`)));
        await Promise.all(
            pages.map((tab) => expect(tab.getByRole("tab", { name: "Attempt 1 · Failed" })).toBeVisible()),
        );
        await expect.poll(() => streamRequests).toBe(1);
        revoke = true;
        const pollingPage = requirePresent(pages.find((tab) => tab !== streamingPage));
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
        return route.fulfill({ json: liveHeader });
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
                environment: {},
                display: {
                    caseVersionId: "33333333-3333-4333-8333-333333333333",
                    title: selected === attemptId ? "First attempt" : "Retry attempt",
                    caseKey: "demo",
                    steps: [
                        {
                            id: "checkout",
                            sourceId: "checkout",
                            sourcePath: "/steps/0",
                            action: "CLICK",
                            order: 1,
                            assertions: [
                                {
                                    id: "result",
                                    sourceId: "result",
                                    sourcePath: "/steps/0/after/0",
                                    type: "STATUS",
                                    expectedSource,
                                    severity: "BLOCK",
                                },
                            ],
                            observers: [{ id: "checkout-request", kind: "REQUEST", method: "POST", path: "/checkout" }],
                        },
                    ],
                } satisfies components["schemas"]["ReportCaseDisplayDTO"],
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
            json: { items, nextSequence: after === "0" ? 2 : 3, hasMore: after === "0" },
        });
    });
    await page.route(`**/attempts/*/artifacts?*`, (route) => {
        evidenceReads.push(new URL(route.request().url()).pathname.split("/").at(-2) ?? "");
        return route.fulfill({
            json: pageData([{ id: "diagnostic-artifact", kind: "LOG", sizeBytes: 128, state: "AVAILABLE" }]),
        });
    });
    try {
        await page.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`);
        const detail = page.getByRole("region", { name: "Diagnostic execution attempts" });
        const first = detail.getByRole("tab", { name: "Attempt 1 · Failed" });
        const retry = detail.getByRole("tab", { name: "Attempt 2 · Passed" });
        const badges = detail.locator(".report-attempt-badges").locator(".vq-state");
        await expect(badges.nth(0)).toHaveText(`Case execution ${caseExecutionId}`);
        await expect(badges.nth(1)).toHaveText("First attempt (demo)");
        await expect(badges.nth(2)).toHaveText("Chromium version at Runtime startup · 158.0.8127.18");
        await expect(badges.first().locator("code")).toHaveText(caseExecutionId);
        await expect(badges.first().locator("code")).toHaveCSS("font-family", /monospace/u);
        await expect(detail.getByRole("tablist")).toHaveAttribute("aria-orientation", "horizontal");
        await expectTabContentGap(detail.getByRole("tablist"), detail.locator(".report-event-toolbar"));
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
        for (const [index, name] of [
            [5, "Duration"],
            [6, "Severity"],
        ] as const) {
            await expect(eventTable.getByRole("columnheader", { name })).toHaveCSS("text-align", "center");
            await expect(assertion.nth(index)).toHaveCSS("text-align", "center");
        }
        await expect(assertion.nth(5)).toHaveText("45 ms");
        const duration = assertion.nth(5).locator(".report-duration-pill");
        await expect(duration.locator("span")).toHaveText(["45", "ms"]);
        const earlierDuration = eventTable.locator("tbody tr").nth(1).locator(".report-duration-pill");
        await expect(earlierDuration).toHaveText("25 ms");
        expect(requirePresent(await duration.boundingBox()).width).toBe(
            requirePresent(await earlierDuration.boundingBox()).width,
        );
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
            await eventTable.evaluate(
                (table) =>
                    (
                        table.parentElement ??
                        (() => {
                            throw new Error("Missing test fixture");
                        })()
                    ).clientWidth,
            ),
        );
        const eventViewport = detail.locator(".vq-data-table:has(.report-event-table)");
        await expect(eventViewport).toHaveCSS("border-left-width", "1px");
        await expect(eventViewport).toHaveCSS("border-right-width", "1px");
        const initialViewport = await eventViewport.boundingBox();
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
        await expect(assertion.nth(8)).toHaveText("200");
        await expect(assertion.nth(9)).toHaveText("502");
        await expect(assertion.nth(10)).toHaveText("ASSERTION_FAILED");
        const observer = eventTable.locator("tbody tr").nth(1);
        await expect(observer).toContainText("Main");
        await expect(observer).not.toContainText("/checkout");
        const requestHeading = eventTable.getByRole("columnheader", { name: "Request correlation", exact: true });
        const requestCell = observer.getByRole("cell").last();
        await expect(requestHeading).toHaveCSS("position", "static");
        await expect(requestCell).toHaveCSS("position", "static");
        const initialRequestX = requirePresent(await requestCell.boundingBox()).x;
        await eventTable.evaluate((table) => {
            const viewport =
                table.parentElement ??
                (() => {
                    throw new Error("Missing test fixture");
                })();
            viewport.scrollLeft = viewport.scrollWidth;
        });
        await expect
            .poll(async () => requirePresent(await requestCell.boundingBox()).x)
            .toBeLessThan(initialRequestX - 100);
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
                const body =
                    editor.closest(".vq-sheet-body") ??
                    (() => {
                        throw new Error("Missing test fixture");
                    })();
                const { paddingTop, paddingBottom } = getComputedStyle(body);
                const available = body.clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom);
                return { height: editor.clientHeight, available };
            });
        const viewport = requirePresent(page.viewportSize());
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
        expect(summaryReads).toBe(1);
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
            (
                canvas.getContext("2d") ??
                (() => {
                    throw new Error("Missing test fixture");
                })()
            ).fillRect(0, 0, width, height);
            return canvas.toDataURL("image/png").split(",")[1];
        });
    }, images);
    await page.route(`**/attempts/${attemptId}/artifacts?*`, (route) =>
        route.fulfill({
            json: pageData(
                images.map(({ id }, index) => ({
                    id,
                    attemptId,
                    kind: "SCREENSHOT",
                    sizeBytes: Buffer.from(data[index], "base64").length,
                    state: "AVAILABLE",
                })),
            ),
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
    expect(requirePresent(await drawer.boundingBox()).width).toBeLessThanOrEqual(560);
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
        await expect(preview).toHaveCSS("padding", "24px");
        expect(dialogBox.width).toBeCloseTo((dialogBox.height * 5) / 3, 1);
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
        await expect.poll(async () => requirePresent(await image.boundingBox()).width).toBeGreaterThan(imageBox.width);
        await expect
            .poll(async () => requirePresent(await preview.boundingBox()).width)
            .toBeGreaterThan(dialogBox.width);
        await expect
            .poll(async () => requirePresent(await preview.boundingBox()).height)
            .toBeGreaterThan(dialogBox.height);
        await preview.getByRole("button", { name: "Zoom out screenshot", exact: true }).click();
        await expect.poll(async () => requirePresent(await image.boundingBox()).width).toBeCloseTo(imageBox.width, 0);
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
            text:
                "<!doctype html><style>h1{color:rgb(10, 20, 30)}</style><h1>Evidence " +
                'report</h1><script>document.body.textContent="Unexpected script";</script>' +
                '<img src="https://invalid.example/beacon"><a ' +
                'href="https://invalid.example/other">Related page</a>',
        },
        { id: "json", kind: "DOWNLOAD", text: '{"count":9007199254740993,"tree":{"enabled":true},"count":2}' },
        {
            id: "xml",
            kind: "JUNIT",
            text:
                '<?xml version="1.0"?><testsuite name="checkout"><testcase><system-out>A  ' +
                "<b/>   B</system-out></testcase></testsuite>",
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
            json: pageData(
                files.map(({ id, kind, text }) => ({
                    id,
                    kind,
                    attemptId,
                    state: "AVAILABLE",
                    sizeBytes: Buffer.byteLength(text),
                })),
            ),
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
    await expect(logs).toHaveCSS("padding", "24px");
    const logBox = requirePresent(await logs.boundingBox());
    expect(logBox.width).toBeCloseTo((logBox.height * 5) / 3, 1);
    const lines = logs.locator("pre");
    await expect(lines).toHaveCSS("white-space", "pre");
    expect(await lines.textContent()).toBe(files[3].text);
});

async function expectAttemptBadgeStyle(capsule: Locator) {
    const row = capsule.locator("xpath=ancestor::tr");
    const badge = row.locator(".vq-state");
    const reference = await badge.evaluate((element) => ({
        height: element.getBoundingClientRect().height,
        radius: getComputedStyle(element).borderRadius,
    }));
    await expect(capsule).toHaveCSS("height", `${reference.height}px`);
    await expect(capsule).toHaveCSS("border-radius", reference.radius);
    await capsule.page().mouse.move(0, 0);
    const surfaces = row.locator("td");
    const resting = await surfaces.evaluateAll((cells) => cells.map((cell) => getComputedStyle(cell).backgroundColor));
    const label = capsule.locator(":scope > span").first();
    const labelBackground = await label.evaluate((element) => getComputedStyle(element).backgroundColor);
    await expect(capsule.locator(":scope > span").last()).not.toHaveCSS("background-color", labelBackground);
    await capsule.hover();
    await expect(capsule).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(label).toHaveCSS("background-color", labelBackground);
    expect(await surfaces.evaluateAll((cells) => cells.map((cell) => getComputedStyle(cell).backgroundColor))).toEqual(
        resting,
    );
}

test("execution attempts filter status before paging and open a specific attempt from its capsule", async ({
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
        attempts: [
            {
                id: attemptId,
                attemptNo: 1,
                phase: "FINISHED",
                outcome: "FAILED",
                activatedAt: "2026-12-08T00:00:00Z",
                finishedAt: "2026-12-08T00:00:17Z",
                facts: { business: "FAILED", cleanup: "NOT_REQUIRED", evidence: "COMPLETE" },
                compensations: [],
            },
        ],
    };
    await page.context().route(`**/attempts/${attemptId}/history?*`, (route) => {
        const after = new URL(route.request().url()).searchParams.get("after");
        const first = after === "0";
        const event = {
            attemptId,
            sequence: first ? 1 : 2,
            timestamp: "2026-12-08T00:00:17Z",
            type: first ? "ATTEMPT_STARTED" : "STEP_FINISHED",
            payload: first ? { browserVersion: "158.0.8127.18" } : { status: "FAILED" },
            valuesAvailable: true,
        };
        return route.fulfill({ json: { items: [event], hasMore: first, nextSequence: event.sequence } });
    });
    await page.context().route(`**${runPath}/report/cases?*`, (route) => {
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
                items: matches.slice((current - 1) * size, current * size),
                total: matches.length,
                totalPages: Math.ceil(matches.length / size),
                page: current,
                size,
            },
        });
    });
    await page.goto(reportPath);
    const attemptsTab = page.getByRole("tab", { name: "Execution attempts", exact: true });
    await attemptsTab.click();
    const attempts = page.getByRole("region", { name: "Execution attempts", exact: true });
    await expect(attempts.getByRole("columnheader", { name: "Evidence", exact: true })).toHaveCount(0);
    await expect(attempts.getByRole("rowheader").first()).toHaveCSS("font-weight", "400");
    await attempts.getByRole("button", { name: "Next", exact: true }).click();
    const failed = attempts.getByRole("link", { name: "Attempt 1 Failed", exact: true });
    await expect(failed.locator(":scope > span")).toHaveText(["Attempt 1", "Failed"]);
    await expectAttemptBadgeStyle(failed);
    const [detail] = await Promise.all([page.waitForEvent("popup"), failed.press("Enter")]);
    const details = detail.getByRole("region", { name: "Attempt details", exact: true });
    await expect(details.locator(".report-attempt-badges .vq-state")).toHaveText([
        `Case execution ${caseExecutionId}`,
        "Recovered case (example)",
        "Chromium version at Runtime startup · 158.0.8127.18",
        "Business: Failed",
        "Cleanup: Not required",
        "Evidence: Complete",
        "Time from activation to closure: 17000 ms",
    ]);
    const timeline = details.getByRole("table", { name: "Steps and assertions" });
    await expect(timeline.locator("tbody tr")).toHaveCount(2);
    await detail.getByRole("button", { name: "Technical details", exact: true }).click();
    const technical = detail.getByRole("dialog", { name: "Technical details" });
    const lines = technical.locator(".view-lines");
    await expect(lines).toContainText("NOT_REQUIRED");
    const original = await lines.textContent();
    await technical.getByRole("textbox").press("x");
    expect(await lines.textContent()).toBe(original);
    await detail.close();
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
    await expect(failed).toBeVisible();
    await attempts.getByRole("button", { name: "All", exact: true }).click();
    await expect(attempts.getByRole("rowheader")).toHaveCount(10);
});

test("run evidence previews and downloads on the current page while attempt evidence remains scoped", async ({
    page,
}) => {
    await reportFixture(page, "en", true, "OWNER");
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
        filename: `file-${index + 1}`,
        caseTitle: index >= 10 ? "Second case" : "First case",
        attemptId: [otherAttempt, retryId][index - 10] ?? attemptId,
        caseExecutionId: index >= 10 ? otherCase : caseExecutionId,
        attemptNo: index === 11 ? 2 : 1,
        kind: index === 10 ? "LOG" : "TRACE",
        state: index === 0 ? "EXPIRED" : "AVAILABLE",
        sizeBytes: 128,
    }));
    const evidenceQueries: URLSearchParams[] = [];
    const attemptEvidenceReads: string[] = [];
    const rawReads: string[] = [];
    await page.route("**/attempts/*/artifacts/evidence-11", (route) => {
        rawReads.push(new URL(route.request().url()).pathname);
        return route.fulfill({ contentType: "text/plain", body: "Retained log for the first attempt" });
    });
    await page.context().route("**/attempts/*/artifacts?*", (route) => {
        const selected = requirePresent(new URL(route.request().url()).pathname.split("/").at(-2));
        attemptEvidenceReads.push(selected);
        return route.fulfill({
            json: pageData(artifacts.filter((artifact) => artifact.attemptId === selected)),
        });
    });
    await page.context().route(`**${runPath}/report/cases?*`, (route) => {
        const scope = new URL(route.request().url()).searchParams.get("caseExecutionId");
        return route.fulfill({ json: pageData(cases.filter((row) => !scope || row.id === scope)) });
    });
    await page.context().route(`**${runPath}/report/artifacts?*`, (route) => {
        const params = new URL(route.request().url()).searchParams;
        evidenceQueries.push(params);
        const scope = params.get("caseExecutionId");
        const rows = artifacts.filter((row) => !scope || row.caseExecutionId === scope);
        const page = Number(params.get("page"));
        const size = Number(params.get("size"));
        return route.fulfill({
            json: {
                items: rows.slice((page - 1) * size, page * size),
                page,
                size,
                total: rows.length,
                totalPages: Math.ceil(rows.length / size),
            },
        });
    });
    await page.goto(reportPath);
    const evidenceTab = page.getByRole("tab", { name: "File evidence", exact: true });
    await evidenceTab.click();
    const evidencePanel = page.getByRole("tabpanel", { name: "File evidence", exact: true });
    const table = evidencePanel.getByRole("table", { name: "Run evidence" });
    await expect(table.getByRole("cell", { name: "file-1", exact: true })).toBeVisible();
    const expired = table.getByRole("row").filter({ has: page.getByRole("cell", { name: "file-1", exact: true }) });
    await expect(expired.getByRole("button")).toHaveCount(0);
    await expired.getByText("file-1", { exact: true }).hover();
    await expect(page.getByRole("tooltip")).toHaveText("evidence-1");
    await expect(table.getByRole("cell", { name: "Second case" })).toHaveCount(0);
    await evidencePanel.getByRole("button", { name: "Next", exact: true }).click();
    await expect(table.getByRole("cell", { name: "file-11", exact: true })).toBeVisible();
    await expect(table.getByRole("cell", { name: "Second case" })).toHaveCount(2);
    expect(
        evidenceQueries.filter((query) => !query.has("caseExecutionId")).map((query) => query.get("page")),
    ).toContain("2");
    const attemptsTab = page.getByRole("tab", { name: "Execution attempts", exact: true });
    await attemptsTab.click();
    const attempts = page.getByRole("table", { name: "Execution attempts", exact: true });
    const retry = attempts.getByRole("link", { name: "Attempt 2 Passed", exact: true });
    const failed = attempts.getByRole("link", { name: "Attempt 1 Failed", exact: true });
    await expect(retry.locator(":scope > span")).toHaveText(["Attempt 2", "Passed"]);
    const failTone = await failed
        .locator("span")
        .last()
        .evaluate((part) => getComputedStyle(part).backgroundColor);
    await expect(retry.locator("span").last()).not.toHaveCSS("background-color", failTone);
    const [detail] = await Promise.all([page.waitForEvent("popup"), retry.click()]);
    await detail.getByRole("button", { name: "Evidence", exact: true }).click();
    const evidenceDrawer = detail.getByRole("dialog", { name: "Evidence", exact: true });
    const caseEvidence = evidenceDrawer.getByRole("table", { name: "Evidence", exact: true });
    await expect(caseEvidence.locator("tbody tr")).toHaveCount(1);
    await expect(caseEvidence.getByRole("columnheader", { name: "Evidence ID" })).toHaveCount(0);
    await caseEvidence.locator("tbody tr .vq-table-sequence span").hover();
    await expect(detail.getByRole("tooltip")).toHaveText("evidence-12");
    expect([...new Set(attemptEvidenceReads)]).toEqual([retryId]);
    expect(evidenceQueries.every((query) => !query.has("caseExecutionId"))).toBe(true);
    await detail.close();
    await expect(attemptsTab).toHaveAttribute("aria-selected", "true");
    await evidenceTab.click();
    await expect(table.getByRole("cell", { name: "file-11", exact: true })).toBeVisible();
    const evidenceRow = table
        .getByRole("row")
        .filter({ has: page.getByRole("cell", { name: "file-11", exact: true }) });
    await expect(evidenceRow.getByRole("link")).toHaveCount(0);
    const previewButton = evidenceRow.getByRole("button", { name: "Preview Log", exact: true });
    await previewButton.click();
    const preview = page.getByRole("dialog", { name: "Preview Log", exact: true });
    await expect(preview.getByText("Retained log for the first attempt")).toBeVisible();
    await preview.getByRole("button", { name: "Close", exact: true }).click();
    await expect(previewButton).toBeFocused();
    const [download] = await Promise.all([
        page.waitForEvent("download"),
        evidenceRow.getByRole("button", { name: "Download Log", exact: true }).click(),
    ]);
    expect(download.suggestedFilename()).toBe("evidence-evidence-11.log");
    await page
        .getByRole("dialog", { name: "Operation succeeded", exact: true })
        .getByRole("button", { name: "OK", exact: true })
        .click();
    expect(page.context().pages()).toEqual([page]);
    await expect(page).toHaveURL(reportPath);
    expect([...new Set(attemptEvidenceReads)]).toEqual([retryId]);
    expect(rawReads).toEqual(
        Array(2).fill(`/api/v1/workspaces/${workspace.id}/attempts/${otherAttempt}/artifacts/evidence-11`),
    );
    await setConsoleTheme(page, true);
    await chooseLanguage(page, "zh");
    await expect(page.getByRole("tab", { name: "文件证据", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "执行尝试", exact: true }).click();
    const localized = page.getByRole("link", { name: "尝试 2 通过", exact: true });
    await expect(localized.locator(":scope > span")).toHaveText(["尝试 2", "通过"]);
    await expectAttemptBadgeStyle(localized);
    await expect(localized.locator("span").last()).toHaveCSS("color", "rgb(255, 255, 255)");
});

test("read-only report viewers see evidence metadata without raw file actions", async ({ page }) => {
    await reportFixture(page);
    await page.route(`**${runPath}/report/artifacts?*`, (route) =>
        route.fulfill({
            json: pageData([
                {
                    id: "restricted-log",
                    attemptId,
                    caseExecutionId,
                    attemptNo: 1,
                    kind: "LOG",
                    state: "AVAILABLE",
                    sizeBytes: 128,
                },
            ]),
        }),
    );
    await page.goto(reportPath);
    await page.getByRole("tab", { name: "File evidence", exact: true }).click();
    const row = page.getByRole("table", { name: "Run evidence" }).locator("tbody tr");
    await row.locator("td").filter({ hasText: "Log" }).first().locator("span").hover();
    await expect(page.getByRole("tooltip")).toHaveText("restricted-log");
    await expect(row.getByRole("button")).toHaveCount(0);
    await expect(row.getByRole("link")).toHaveCount(0);
});

test("all evidence filters by a searchable run case and multiple states and types", async ({ page }) => {
    await reportFixture(page);
    const secondCase = "99999999-9999-4999-8999-999999999999";
    const cases = [
        { id: caseExecutionId, title: "Checkout basket", state: "FINISHED", attempts: [] },
        { id: secondCase, title: "Payment declined", state: "FINISHED", attempts: [] },
        { id: "88888888-8888-4888-8888-888888888888", title: null, state: "FINISHED", attempts: [] },
        ...Array.from({ length: 99 }, (_, index) => ({
            id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, "0")}`,
            title: `Another case ${index + 1}`,
            state: "FINISHED",
            attempts: [],
        })),
    ];
    const files = Array.from({ length: 12 }, (_, index) => ({
        id: `filter-file-${index + 1}`,
        caseExecutionId: index % 2 ? secondCase : caseExecutionId,
        attemptId,
        attemptNo: 1,
        state: index < 6 ? "AVAILABLE" : "EXPIRED",
        kind: index < 8 ? "LOG" : "TRACE",
        sizeBytes: 50,
    }));
    await page.route(`**${runPath}/report/cases?*`, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const exact = params.get("caseExecutionId");
        const term = params.get("q")?.toLowerCase() ?? "";
        const rows = cases.filter(
            (row) => (!exact || row.id === exact) && `${row.title} ${row.id}`.toLowerCase().includes(term),
        );
        if (params.get("includeCaseTitles") !== "true") return route.fulfill({ json: pageData() });
        const page = Number(params.get("page") ?? 1);
        const size = Number(params.get("size"));
        return route.fulfill({
            json: {
                items: rows.slice((page - 1) * size, page * size),
                page,
                size,
                total: rows.length,
                totalPages: Math.ceil(rows.length / size),
            },
        });
    });
    await page.route(`**${runPath}/report/artifacts?*`, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const selected = params.get("caseExecutionId");
        const states = params.get("states")?.split(",");
        const kinds = params.get("kinds")?.split(",");
        const page = Number(params.get("page"));
        const size = Number(params.get("size"));
        const rows = files.filter(
            (file) =>
                (!selected || selected === file.caseExecutionId) &&
                (!states || states.includes(file.state)) &&
                (!kinds || kinds.includes(file.kind)),
        );
        return route.fulfill({
            json: {
                items: rows.slice((page - 1) * size, page * size),
                page,
                size,
                total: rows.length,
                totalPages: Math.ceil(rows.length / size),
            },
        });
    });
    await page.goto(reportPath);
    await page.getByRole("tab", { name: "File evidence", exact: true }).click();
    const panel = page.getByRole("tabpanel", { name: "File evidence" });
    const table = panel.getByRole("table", { name: "Run evidence" });
    await panel.getByRole("button", { name: "Next", exact: true }).click();
    await expect(table.locator("tbody tr")).toHaveCount(2);
    const search = panel.getByRole("combobox", { name: "Search cases", exact: true });
    const filter = panel.getByRole("button", { name: "Filter", exact: true });
    const reset = panel.getByRole("button", { name: "All", exact: true });
    await expect(search).toHaveCSS("font-weight", "400");
    await search.hover();
    await expect(search).toHaveCSS("font-weight", "400");
    const controls = panel.locator(".vq-data-table-controls");
    await controls.evaluate((row) => {
        row.style.inlineSize = "320px";
    });
    const [searchBox, filterBox, resetBox] = await Promise.all([
        search.boundingBox(),
        filter.boundingBox(),
        reset.boundingBox(),
    ]);
    const centerY = (box: NonNullable<typeof searchBox>) => box.y + box.height / 2;
    expect(centerY(requirePresent(searchBox))).toBeCloseTo(centerY(requirePresent(filterBox)), 0);
    expect(centerY(requirePresent(filterBox))).toBeCloseTo(centerY(requirePresent(resetBox)), 0);
    expect(requirePresent(searchBox).x + requirePresent(searchBox).width).toBeLessThan(requirePresent(filterBox).x);
    expect(requirePresent(filterBox).x + requirePresent(filterBox).width).toBeLessThan(requirePresent(resetBox).x);
    await controls.evaluate((row) => {
        row.style.removeProperty("inline-size");
    });
    await search.click();
    const popup = page.locator(".vq-workspace-combobox-popup");
    const more = popup.getByRole("button", { name: "Load more", exact: true });
    const less = popup.getByRole("button", { name: "Load less", exact: true });
    await expect(popup.getByRole("option")).toHaveCount(101);
    await expect(less).toHaveCount(0);
    await more.click();
    await expect(popup.getByRole("option")).toHaveCount(103);
    await expect(more).toHaveCount(0);
    await less.click();
    await expect(popup.getByRole("option")).toHaveCount(101);
    const checkout = page.getByRole("option", { name: /Checkout basket/ });
    await expect(checkout).toBeVisible();
    const uuidTail = checkout.locator(".vq-combobox-option-prefix");
    await expect(uuidTail).toHaveText(requirePresent(caseExecutionId.split("-").at(-1)));
    await expect(uuidTail).toHaveCSS("font-family", /monospace/);
    await expect(checkout).toHaveText(`${caseExecutionId.split("-").at(-1)} · Checkout basket`);
    await expect(checkout).not.toContainText(caseExecutionId);
    await checkout.hover();
    const tip = page.locator(".vq-tooltip").filter({ hasText: "Checkout basket" });
    await expect(tip).toBeVisible();
    await expect
        .poll(() =>
            tip.evaluate((bubble) => {
                const { x, y, width, height } = bubble.getBoundingClientRect();
                return bubble.contains(document.elementFromPoint(x + width / 2, y + height / 2));
            }),
        )
        .toBe(true);
    await expect(page.getByRole("tooltip")).toHaveText(`${caseExecutionId} · Checkout basket`);
    await expect(page.getByRole("option", { name: /Payment declined$/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /Unnamed case$/ })).toBeVisible();
    await search.fill(secondCase);
    await expect(page.getByRole("option", { name: /Payment declined$/ })).toBeVisible();
    await expect(checkout).toHaveCount(0);
    await expect(more).toHaveCount(0);
    await expect(less).toHaveCount(0);
    const searchRequest = page.waitForRequest((request) => new URL(request.url()).searchParams.get("q") === "payment");
    await search.fill("payment");
    await searchRequest;
    await expect(page.getByRole("option", { name: /Checkout basket/ })).toHaveCount(0);
    await page.getByRole("option", { name: /Payment declined/ }).click();
    await expect(search).toHaveValue("Payment declined");
    await expect(search).toHaveCSS("font-weight", "400");
    await expect(table.locator("tbody tr")).toHaveCount(6);
    await filter.click();
    const status = page.getByRole("menuitem", { name: "Status", exact: true });
    await status
        .locator(":scope > span")
        .first()
        .evaluate((label) => {
            label.textContent = "Long status category label ".repeat(20);
        });
    const arrows = page.locator(".vq-table-filter-category > svg");
    await expect(arrows).toHaveCount(2);
    const [statusArrow, kindArrow] = await arrows.evaluateAll((items) =>
        items.map((item) => item.getBoundingClientRect().right),
    );
    expect(statusArrow).toBeCloseTo(kindArrow, 0);
    await status.press("ArrowRight");
    await page.getByRole("menuitemcheckbox", { name: "Expired", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(table.locator("tbody tr")).toHaveCount(3);
    await filter.click();
    await page.getByRole("menuitem", { name: "Status", exact: true }).press("ArrowRight");
    await page.getByRole("menuitemcheckbox", { name: "Available", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await filter.click();
    await page.getByRole("menuitem", { name: "Type", exact: true }).press("ArrowRight");
    await page.getByRole("menuitemcheckbox", { name: "Trace", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(table.locator("tbody tr")).toHaveCount(2);
    await filter.click();
    await page.getByRole("menuitem", { name: "Type", exact: true }).press("ArrowRight");
    const combinedRequest = page.waitForRequest((request) => {
        const params = new URL(request.url()).searchParams;
        return (
            params.get("caseExecutionId") === secondCase &&
            params.get("states") === "EXPIRED,AVAILABLE" &&
            params.get("kinds") === "TRACE,LOG" &&
            params.get("page") === "1"
        );
    });
    await page.getByRole("menuitemcheckbox", { name: "Log", exact: true }).click();
    await combinedRequest;
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(table.locator("tbody tr")).toHaveCount(6);
    await reset.click();
    await expect(table.locator("tbody tr")).toHaveCount(10);
    await expect(search).toHaveValue("All cases");
});

test("a denied query clears the combined attempt rows", async ({ page }) => {
    await reportFixture(page, "zh");
    await page.route(`**${runPath}/report/cases?*`, (route) => {
        const { searchParams } = new URL(route.request().url());
        return searchParams.get("q") === "revoked"
            ? route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "无权查看" } })
            : route.fulfill({ json: pageData([{ id: caseExecutionId, state: "QUEUED", attempts: [] }]) });
    });
    await page.goto(reportPath);
    const attempts = page.getByRole("region", { name: "执行尝试", exact: true });
    const row = attempts.getByRole("rowheader");
    await expect(row).toHaveCount(1);
    await attempts.getByRole("searchbox", { name: "搜索用例执行或失败代码" }).fill("revoked");
    await expect(attempts.getByRole("alert")).toHaveText("无权查看");
    await expect(row).toHaveCount(0);
    await attempts.getByRole("button", { name: "查看全部", exact: true }).click();
    await expect(row).toHaveCount(1);
});

test("workspace log configuration controls visibility independently of retained rows", async ({ page }) => {
    await reportFixture(page);
    let configured = false;
    await page.route(`**${runPath}/system-logs?*`, (route) =>
        route.fulfill({
            json: {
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
        }),
    );
    const load = () =>
        Promise.all([
            page.waitForResponse((response) => new URL(response.url()).pathname === runPath + "/system-logs"),
            page.goto(reportPath),
        ]);
    const logs = page.getByRole("table", { name: "System logs", exact: true });
    await load();
    await expect(page.getByRole("table", { name: "Execution attempts", exact: true })).toBeVisible();
    await expect(logs).toHaveCount(0);
    await expect(page.getByText("Previously retained", { exact: true })).toHaveCount(0);
    const systemLogsTab = page.getByRole("tab", { name: "System logs" });
    await expect(systemLogsTab).toHaveCount(0);
    configured = true;
    await load();
    await page.getByRole("searchbox", { name: "Search case executions or failure codes" }).fill("ERROR");
    await systemLogsTab.click();
    await expect(page.getByRole("table", { name: "Execution attempts", exact: true })).toHaveCount(0);
    await expect(logs).toBeVisible();
    await expect(logs.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Execution attempts" }).click();
    await expect(page.getByRole("searchbox", { name: "Search case executions or failure codes" })).toHaveValue("ERROR");
    await page.goto(reportPath + "#system-logs");
    await expect(systemLogsTab).toHaveAttribute("aria-selected", "true");
});

test("a rejected report does not request diagnostics", async ({ page }) => {
    const diagnosticReads = await reportFixture(page, "en", false);
    await page.goto(reportPath);
    await expect(page.getByRole("button", { name: "Reload report and history" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Execution attempts" })).toHaveCount(0);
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
                items: rows.slice((page - 1) * size, page * size),
                page,
                size,
                total: rows.length,
                totalPages: Math.ceil(rows.length / size),
            },
        });
    });
    await page.goto(`/reports?workspaceId=${workspace.id}`);
    const history = page.getByRole("table", { name: "Run history" });
    await expect(history.getByRole("cell", { name: imported.id.slice(-12), exact: true })).toBeVisible();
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
    await expect(history.getByRole("cell", { name: imported.id.slice(-12), exact: true })).toHaveCount(0);
    const applied = requirePresent(queries.at(-1));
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
    await expect(history.getByRole("cell", { name: imported.id.slice(-12), exact: true })).toBeVisible();
});

for (const [language, theme] of [
    ["en", "light"],
    ["zh", "dark"],
] as const) {
    test(`report and case reads show centered spinners in ${language} ${theme}`, async ({ page }) => {
        await reportFixture(page, language);
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        const loadReport = Promise.withResolvers<void>();
        const loadCases = Promise.withResolvers<void>();
        const loadPicker = Promise.withResolvers<void>();
        const loadDrawer = Promise.withResolvers<void>();
        const row = {
            id: caseExecutionId,
            state: "FINISHED",
            outcome: "PASSED",
            attempts: [{ id: attemptId, attemptNo: 1, phase: "FINISHED", facts: {}, compensations: [] }],
        };
        await page.route(`**${runPath}/report/header`, async (route) => {
            await loadReport.promise;
            await route.fulfill({ json: header });
        });
        await page
            .context()
            .route(`**${runPath}/events/stream`, (route) =>
                route.fulfill({ contentType: "text/event-stream", body: "" }),
            );
        await page.context().route(`**${runPath}/report/cases?*`, async (route) => {
            const params = new URL(route.request().url()).searchParams;
            if (params.get("includeCaseTitles") === "true") {
                await loadPicker.promise;
                await route.fulfill({ json: pageData([{ ...row, title: "Recovered case" }]) });
                return;
            }
            const exact = params.has("caseExecutionId");
            await (exact ? loadDrawer.promise : loadCases.promise);
            await route.fulfill({ json: pageData([row]) });
        });
        const zh = language === "zh";
        const message = /正在加载|加载完成|Loading report|Loading case executions|Loading complete/i;
        try {
            await page.goto(reportPath);
            const loading = page.locator("main .vq-page-loading");
            await expect(loading).toBeVisible();
            await expect(loading).toHaveAccessibleName(zh ? "正在加载" : "Loading");
            await expect(loading).toHaveText("");
            await expect(loading.locator("svg")).toBeVisible();
            loadReport.resolve();
            await page.getByRole("tab", { name: zh ? "文件证据" : "File evidence", exact: true }).click();
            const picker = page.getByRole("combobox", { name: zh ? "搜索用例" : "Search cases", exact: true });
            await picker.click();
            const popup = page.locator(".vq-workspace-combobox-popup");
            const pickerSpinner = popup.getByRole("status");
            await expect(pickerSpinner).toHaveText("");
            await expect(pickerSpinner.locator("svg")).toBeVisible();
            const [glyph, bounds] = await Promise.all([
                pickerSpinner.locator("svg").boundingBox(),
                popup.boundingBox(),
            ]);
            expect(requirePresent(glyph).x + requirePresent(glyph).width / 2).toBeCloseTo(
                requirePresent(bounds).x + requirePresent(bounds).width / 2,
                0,
            );
            expect(requirePresent(glyph).y + requirePresent(glyph).height / 2).toBeCloseTo(
                requirePresent(bounds).y + requirePresent(bounds).height / 2,
                0,
            );
            loadPicker.resolve();
            await expect(popup.getByRole("option", { name: /Recovered case$/ })).toBeVisible();
            await expect(pickerSpinner).toHaveCount(0);
            await picker.press("Escape");
            const attempts = zh ? "执行尝试" : "Execution attempts";
            await page.getByRole("tab", { name: attempts, exact: true }).click();
            const table = page.getByRole("table", { name: attempts, exact: true });
            await expect(table.getByRole("status").locator("svg")).toBeVisible();
            await expect(table.getByRole("status")).toHaveText("");
            await expect(table.getByText(message)).toHaveCount(0);
            loadCases.resolve();
            const [details] = await Promise.all([
                page.waitForEvent("popup"),
                table.getByRole("link", { name: /^(Attempt|尝试) 1/ }).click(),
            ]);
            const view = details.locator(".report-diagnostic-page");
            await expect(view).toBeAttached();
            await expect(details.locator("main .vq-page-loading")).toBeVisible();
            await expect(view.getByText(message)).toHaveCount(0);
            loadDrawer.resolve();
            await expect(view.locator(".report-attempt-badges")).toContainText("Recovered case");
            await expect(view.getByText(message)).toHaveCount(0);
            await details.close();
        } finally {
            loadReport.resolve();
            loadCases.resolve();
            loadDrawer.resolve();
            loadPicker.resolve();
        }
    });

    test(`report summary badges, metrics and gate reasons in ${language} ${theme}`, async ({ page }) => {
        await reportFixture(page, language, true, "EDITOR");
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        await page.goto(reportPath);
        const zh = language === "zh";
        const summary = page.getByRole("region", { name: zh ? "运行摘要" : "Run summary" });
        await expect(summary).toHaveCSS("border-width", "0px");
        await expect(summary).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await expect(summary).toHaveCSS("padding", "0px");
        const metrics = summary.locator(".report-summary-metric");
        await expect(metrics).toHaveCount(6);
        const metricBackground = theme === "dark" ? "rgb(29, 41, 57)" : "rgb(255, 255, 255)";
        for (const metric of await metrics.all()) {
            await expect(metric).toHaveCSS("border-width", "1px");
            await expect(metric).toHaveCSS("background-color", metricBackground);
        }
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
        const framedTables = tables.locator(".report-attempts .vq-data-table, #system-logs .vq-data-table");
        await expect(framedTables).toHaveCount(2);
        const [headingBox, tableBox] = await Promise.all([
            summary.locator("header").boundingBox(),
            framedTables.first().boundingBox(),
        ]);
        expect(requirePresent(headingBox).x).toBeCloseTo(requirePresent(tableBox).x, 0);
        expect(requirePresent(headingBox).width).toBeCloseTo(requirePresent(tableBox).width, 0);
        for (const table of await framedTables.all()) {
            await expect(table).toHaveCSS("border-top-width", "1px");
        }
    });

    test(`case identities and attempt evidence in ${language} ${theme}`, async ({ page }) => {
        await reportFixture(page, language);
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        const historical = "99999999-9999-4999-8999-999999999999";
        await page.context().route(`**${runPath}/report/cases?*`, (route) =>
            route.fulfill({
                json: pageData([
                    { id: caseExecutionId, state: "QUEUED", outcome: null, attempts: [] },
                    {
                        id: historical,
                        state: "FINISHED",
                        outcome: "PASSED",
                        attempts: [{ id: attemptId, attemptNo: 1, phase: "FINISHED", facts: {}, compensations: [] }],
                    },
                ]),
            }),
        );
        let resume = () => {};
        const blocked = new Promise<void>((resolve) => (resume = resolve));
        await page.context().route(`**${runPath}/attempts/${attemptId}/display`, async (route) => {
            await blocked;
            await route.fulfill({ json: { environment: {}, display: null, metadataStatus: "ABSENT" } });
        });
        const displayRequest = page.waitForRequest((request) =>
            request.url().endsWith(`/attempts/${attemptId}/display`),
        );
        await page.goto(reportPath);
        await displayRequest;
        const zh = language === "zh";
        const caseLabel = zh ? "用例执行" : "Case execution";
        const queued = `${caseLabel} ${caseExecutionId.slice(-12)}`;
        const passed = `${caseLabel} ${historical.slice(-12)}`;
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
        const [detail] = await Promise.all([
            page.waitForEvent("popup"),
            page.getByRole("link", { name: /(?:Attempt|尝试) 1/ }).click(),
        ]);
        await expect(
            detail.getByText(zh ? "此报告没有记录步骤名称。" : "This report has no recorded step names."),
        ).toBeVisible();
        await detail.close();
        await expect(page.getByRole("tab", { name: attemptsTab, exact: true })).toHaveAttribute(
            "aria-selected",
            "true",
        );
        await expect(attemptsTable.getByRole("rowheader", { name: passed, exact: true })).toBeVisible();
    });
}

test("report chapter tabs navigate inside the report and show score limits", async ({ page }) => {
    await reportFixture(page);
    await page.goto(reportPath);
    await page.getByRole("tab", { name: "Report", exact: true }).click();
    await expect(page.getByRole("heading", { name: "1. Conclusion" })).toBeVisible();
    await expectTabContentGap(page.locator(".vq-document [role=tablist]"), page.locator(".vq-doc-body"));
    await expect(page.getByText(/Total time from creation to closure · Unknown/)).toBeVisible();
    await expect(page.getByText(/RETIRED · Time from creation to closure · Unknown/)).toBeVisible();
    await expect(page.getByText(/ACKNOWLEDGED · Time from creation to closure · 42 ms/)).toBeVisible();
    await page.getByRole("tab", { name: "Confidence", exact: true }).click();
    await expect(page.getByRole("heading", { name: "4. Confidence" })).toBeInViewport();
    await expect(page.getByText(/79.99 \/ 100/)).toBeVisible();
    await page.getByRole("tab", { name: "Method", exact: true }).click();
    await expect(page.getByText(/VQ-1/)).toBeInViewport();
});

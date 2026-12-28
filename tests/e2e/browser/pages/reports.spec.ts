import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { acknowledgeOperation, test } from "../support/editor-fixture";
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

async function reportFixture(
    page: Page,
    language = "en",
    reportAllowed = true,
    role = "VIEWER",
    execute = false,
    permissions?: readonly string[],
) {
    const context = page.context();
    await consoleFixture(context, language, role, permissions);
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
                    manage: role === "OWNER",
                    execute,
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

test("report defect opens in place and stays on the selected report after submission", async ({ page }) => {
    await reportFixture(page, "en", true, "OWNER");
    const root = `/api/v1/workspaces/${workspace.id}/test-defects`;
    const submitted: unknown[] = [];
    await page.route(`**${runPath}/report/cases?*`, (route) =>
        route.fulfill({
            json: pageData([
                {
                    id: caseExecutionId,
                    state: "FINISHED",
                    outcome: "FAILED",
                    diagnostics: { failureCodes: ["FAILED"] },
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
            ]),
        }),
    );
    await page.route(`**${root}/execution-options?*`, (route) =>
        route.fulfill({ json: pageData([{ id: caseExecutionId, title: "Failed checkout", outcome: "FAILED" }]) }),
    );
    await page.route(`**${root}`, (route) => {
        submitted.push(route.request().postDataJSON());
        return route.fulfill({ json: { id: "demo" } });
    });
    await page.goto(reportPath);
    await page.getByRole("tab", { name: "Execution attempts", exact: true }).click();
    const trigger = page.getByRole("button", { name: "Report defect", exact: true });
    const drawer = page.getByRole("dialog", { name: "Create test defect", exact: true });
    await trigger.click();
    await expect(drawer).toContainText("Automated case execution");
    await expect(page).toHaveURL(reportPath);
    await drawer.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(trigger).toBeFocused();
    expect(submitted).toHaveLength(0);
    await trigger.click();
    await drawer.locator('[name="title"]').fill("Checkout");
    await drawer.locator('[name="description"]').fill("Order not created");
    await drawer.getByRole("button", { name: "Create test defect", exact: true }).click();
    await acknowledgeOperation(page, /Test defect created/);
    await expect(drawer).toBeHidden();
    await expect(page).toHaveURL(reportPath);
    await expect(trigger).toBeFocused();
    expect(submitted).toEqual([expect.objectContaining({ title: "Checkout", caseExecutionId })]);
});

test("database verification dialog refreshes evidence and keeps snapshot scrolling inside the body", async ({
    page,
}) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await reportFixture(page, "en", true, "OWNER");
    const plan = {
        attemptId,
        connectionId: retryId,
        connectionRevision: 2,
        connectionName: "Order evidence",
        object: "orders",
        rules: ["paid"],
        allowExploration: true,
    };
    const item = {
        ...plan,
        snapshotId: caseExecutionId,
        createdAt: "2026-12-21T03:00:00Z",
        outcome: "SUPPORTED",
        rule: "paid",
        truncated: false,
        rows: [],
    };
    const writes: unknown[] = [];
    await page.route(`**${runPath}/database-evidence?*`, (route) =>
        route.fulfill({
            json: {
                page: 1,
                size: 10,
                total: writes.length > 1 ? 2 : 1,
                totalPages: 1,
                plans: [
                    plan,
                    {
                        ...plan,
                        connectionName: "Warehouse inventory checks",
                        connectionId: runId,
                        attemptId: retryId,
                        object: "stock",
                    },
                ],
                objectOptions: ["orders"],
                items:
                    writes.length > 1
                        ? [
                              {
                                  ...item,
                                  snapshotId: retryId,
                                  rows: Array.from({ length: 100 }, (_, i) => ({ id: i })),
                              },
                              item,
                          ]
                        : [item],
            },
        }),
    );
    await page.route(`**${runPath}/database-evidence/verify-v2`, (route) => {
        writes.push(route.request().postDataJSON());
        if (writes.length === 1)
            return route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Forbidden" } });
        return route.fulfill({ json: { ...item, snapshotId: retryId } });
    });
    await page.goto(reportPath);
    const tabs = page.getByRole("tablist", { name: "Diagnostics and logs" });
    await expect(tabs.getByRole("tab")).toHaveText([
        "Report",
        "Execution attempts",
        "File evidence",
        "Data evidence",
        "System logs",
    ]);
    await expect(tabs.getByRole("tab").first()).toHaveAttribute("aria-selected", "true");
    await tabs.getByRole("tab", { name: "Data evidence" }).click();
    const section = page.locator(".report-database-evidence");
    await expect(section.getByRole("combobox", { name: "Rows per page" })).toContainText("10");
    await expect(section.getByRole("combobox", { name: /Verification (target|rule)/ })).toHaveCount(0);
    const open = section.getByRole("button", { name: "Verify database state" });
    const dialog = page.getByRole("dialog", { name: "Verify database state" });
    const execute = dialog.getByRole("button", { name: "Execute", exact: true });
    const rule = dialog.getByRole("combobox", { name: "Verification rule" });
    const choose = async () => {
        await open.click();
        await expect(rule).toBeDisabled();
        await expect(execute).toBeDisabled();
        const target = dialog.getByRole("combobox", { name: "Verification target" });
        const targetHint = "Each target lists the connection name, attempt ID and table name.";
        await expect(target).toHaveAccessibleDescription(targetHint);
        await target.press("Enter");
        const options = page.getByRole("option");
        const orderCells = ["Order evidence", attemptId.slice(-12), "orders"];
        const headers = page.getByRole("listbox").locator(".vq-option-header > span");
        await expect(headers).toHaveText(["Connection name", "Attempt ID", "Object", ""]);
        await expect(headers.last()).toHaveCSS("width", "50px");
        const cells = (row: Locator) => row.locator("[data-option-fields] > span");
        await expect(cells(options.first())).toHaveText(orderCells);
        await expect(cells(options.last())).toHaveText(["Warehouse inventory checks", retryId.slice(-12), "stock"]);
        const starts = (row: Locator) =>
            cells(row).evaluateAll((columns) => columns.map((cell) => cell.getBoundingClientRect().left));
        await options.first().press("Enter");
        await expect(target).toBeFocused();
        await expect(target).toHaveAccessibleDescription(`${targetHint} Order evidence · orders · ${attemptId}`);
        await expect(target.locator(".vq-option-summary")).toHaveText(
            `Order evidence · orders · ${attemptId.slice(-12)}`,
        );
        await expect(target.locator(".vq-option-separator")).toHaveCount(2);
        await target.click();
        await expect(options.first()).toHaveAttribute("aria-selected", "true");
        expect(await starts(options.first())).toEqual(await starts(options.last()));
        const menuStarts = await starts(options.first());
        expect(
            await headers.evaluateAll((cols) => cols.slice(0, -1).map((cell) => cell.getBoundingClientRect().left)),
        ).toEqual(menuStarts);
        const checkInset = await options
            .first()
            .locator(".vq-dropdown-check")
            .evaluate(
                (check) =>
                    (check.parentElement?.getBoundingClientRect().right ?? 0) - check.getBoundingClientRect().right,
            );
        expect(checkInset).toBeCloseTo(6, 0);
        await page.keyboard.press("Escape");
        await expect(target).toBeFocused();
        await expect(execute).toBeDisabled();
        await rule.click();
        await page.getByRole("option", { name: "paid", exact: true }).click();
    };
    await choose();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    expect(writes).toHaveLength(0);
    await choose();
    await execute.click();
    await acknowledgeOperation(page, /./, "failed");
    await expect(rule).toContainText("paid");
    await execute.click();
    await acknowledgeOperation(page, "Expected value confirmed");
    await expect(dialog).toBeHidden();
    expect(writes).toEqual([
        expect.objectContaining({
            attemptId,
            connectionId: retryId,
            connectionRevision: 2,
            object: "orders",
            rule: "paid",
            requestId: expect.any(String),
        }),
        writes[0],
    ]);
    const view = section.getByRole("button", { name: "View", exact: true });
    await expect(view).toHaveCount(2);
    await view.last().click();
    const details = page.getByRole("dialog", { name: "Database evidence details" });
    const intro = details.locator(".vq-dialog-intro");
    await expect(intro).toContainText(caseExecutionId);
    await expect(intro).toHaveCSS("text-align", /^(start|left)$/);
    const body = requirePresent(await details.locator(".report-preview-body").boundingBox());
    const empty = requirePresent(await details.getByText("No matching evidence rows.").boundingBox());
    expect(empty.x + empty.width / 2).toBeCloseTo(body.x + body.width / 2, 0);
    expect(empty.y + empty.height / 2).toBeCloseTo(body.y + body.height / 2, 0);
    await details.getByRole("button", { name: "Close", exact: true }).click();
    await expect(details).toBeHidden();
    await expect(view.last()).toBeFocused();
    await view.first().click();
    await expect(intro).toContainText(retryId);
    const editor = details.locator(".monaco-editor");
    await expect(editor).toBeVisible();
    const lines = editor.locator(".view-lines");
    await expect(lines).toContainText(/"id":\s*0/);
    const evidence = requirePresent(await lines.textContent());
    const input = details.getByRole("textbox", { name: /Evidence rows/ });
    await input.press("x");
    await expect(input).toBeFocused();
    await expect.poll(() => lines.textContent()).toBe(evidence);
    const before = await intro.boundingBox();
    await editor.hover();
    await page.mouse.wheel(0, 1500);
    await expect
        .poll(async () => Number(await editor.locator(".line-numbers").first().textContent()))
        .toBeGreaterThan(1);
    expect(await intro.boundingBox()).toEqual(before);
    expect(await details.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
    await page.keyboard.press("Escape");
    await expect(details).toBeHidden();
    await expect(view.first()).toBeFocused();
    expect(writes).toHaveLength(2);
});

test("data evidence shows connection names and filters objects and results on the server", async ({ page }) => {
    await reportFixture(page, "en", true, "OWNER");
    const reads: URLSearchParams[] = [];
    const initial = Promise.withResolvers<void>();
    const item = {
        connectionId: retryId,
        connectionName: "Order evidence",
        connectionRevision: 3,
        attemptId,
        snapshotId: caseExecutionId,
        createdAt: "2026-12-21T03:00:00Z",
        object: "orders",
        outcome: "SUPPORTED",
        rule: "paid",
        rows: [],
        truncated: false,
    };
    const observation = { ...item, snapshotId: retryId, rule: undefined, outcome: "OBSERVATION" };
    await page.route(`**${runPath}/database-evidence?*`, async (route) => {
        const params = new URL(route.request().url()).searchParams;
        reads.push(params);
        if (reads.length === 1) {
            await initial.promise;
            return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Evidence unavailable" } });
        }
        return route.fulfill({
            json: {
                page: 1,
                size: 10,
                total: params.has("outcomes") ? 0 : 2,
                totalPages: params.has("outcomes") ? 0 : 1,
                plans: [],
                objectOptions: ["orders", "invoices"],
                items: params.has("outcomes") ? [] : [item, observation],
            },
        });
    });
    await page.goto(reportPath);
    await page.getByRole("tab", { name: "Data evidence", exact: true }).click();
    const section = page.locator(".report-database-evidence");
    const table = section.getByRole("table", { name: "Database evidence" });
    const filter = section.getByRole("button", { name: "Filter", exact: true });
    const state = table.getByRole("cell");
    try {
        await expect.poll(() => reads.length).toBe(1);
        await expect(table.getByRole("columnheader")).toHaveCount(8);
        await expect(filter).toBeVisible();
        await expect(state).toHaveAttribute("colspan", "8");
        await expect(state).toHaveCSS("height", "48px");
        await expect(state.getByRole("status").locator("svg")).toBeVisible();
        await expect(state).not.toContainText("No data");
    } finally {
        initial.resolve();
    }
    await expect(state.getByRole("alert")).toBeVisible();
    await expect(state).toHaveAttribute("colspan", "8");
    await expect(table.getByRole("columnheader")).toHaveCount(8);
    await expect(filter).toBeVisible();
    await state.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(filter).toBeFocused();
    await expect(table.getByRole("alert")).toHaveCount(0);
    await expect.poll(() => reads.length).toBe(2);
    expect(reads[1]?.toString()).toBe(reads[0]?.toString());
    await expect(section.getByRole("columnheader", { name: "Connection name" })).toBeVisible();
    const ruleColumn = await section
        .getByRole("columnheader", { name: "Verification rule" })
        .evaluate((cell: HTMLTableCellElement) => cell.cellIndex);
    const rows = section.locator("tbody tr");
    await expect(rows.first().getByRole("cell").nth(ruleColumn)).toHaveText("paid");
    await expect(rows.nth(1).getByRole("cell").nth(ruleColumn)).toBeEmpty();
    const name = rows.first().getByRole("cell", { name: "Order evidence", exact: true });
    await name.locator("[tabindex]").focus();
    await expect(page.getByRole("tooltip")).toHaveText(`${retryId} · v3`);
    const choose = async (label: string, ...values: string[]) => {
        await filter.click();
        await page.getByRole("menuitem", { name: label, exact: true }).press("ArrowRight");
        for (const value of values) await page.getByRole("menuitemcheckbox", { name: value, exact: true }).click();
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
    };
    await choose("Evidence object", "orders", "invoices");
    await choose("Verification result", "Expected value differs");
    await expect(section.getByText("No data", { exact: true })).toBeVisible();
    expect(Object.fromEntries(requirePresent(reads.at(-1)))).toMatchObject({
        includeLabels: "true",
        objects: "orders,invoices",
        outcomes: "INCONSISTENT",
    });
    await section.getByRole("button", { name: "All", exact: true }).click();
    await expect(name).toBeVisible();
    expect(reads.at(-1)?.has("objects")).toBe(false);
    expect(reads.at(-1)?.has("outcomes")).toBe(false);
});

test("attempt evidence keeps keyboard focus after retry returns no database rows", async ({ page }) => {
    await reportFixture(page, "en", true, "OWNER");
    const reads: (string | null)[] = [];
    await page.route(`**${runPath}/database-evidence?*`, (route) => {
        reads.push(new URL(route.request().url()).searchParams.get("attemptId"));
        if (reads.length === 1)
            return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Evidence unavailable" } });
        return route.fulfill({ json: { plans: [], items: [], page: 1, size: 10, total: 0, totalPages: 0 } });
    });
    await page.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`);
    const open = page.getByRole("button", { name: "Evidence", exact: true });
    const drawer = page.getByRole("dialog", { name: "Evidence", exact: true });
    const database = drawer.getByRole("region", { name: "Database evidence", exact: true });
    await open.press("Enter");
    await database.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(database.getByRole("cell")).toHaveText("No data");
    await expect(database.getByRole("button", { name: "Filter", exact: true })).toBeFocused();
    await expect(database.getByRole("alert")).toHaveCount(0);
    await expect(database.getByRole("button", { name: "Verify database state" })).toHaveCount(0);
    expect(reads).toEqual([attemptId, attemptId]);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(open).toBeFocused();
    await page.getByRole("tab", { name: "Attempt 2 · Passed", exact: true }).click();
    await open.press("Enter");
    await expect.poll(() => reads.at(-1)).toBe(retryId);
    await expect(drawer.getByRole("table", { name: "Evidence", exact: true })).toBeVisible();
    await expect(database).toHaveCount(0);
});

for (const [language, theme] of [
    ["en", "light"],
    ["zh", "dark"],
] as const) {
    test(`evidence drawer pages database results independently of files in ${language}`, async ({ page }) => {
        await page.setViewportSize({ width: language === "en" ? 1280 : 1920, height: 1000 });
        await reportFixture(page, language, true, "OWNER");
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        const reads: URLSearchParams[] = [];
        const plan = {
            attemptId,
            connectionId: retryId,
            connectionRevision: 1,
            connectionName: "Orders",
            object: "orders",
            rules: ["paid"],
            allowExploration: true,
        };
        await page.route(`**${runPath}/database-evidence?*`, (route) => {
            const params = new URL(route.request().url()).searchParams;
            reads.push(params);
            const current = Number(params.get("page")),
                size = Number(params.get("size"));
            const total = params.has("objects") ? 1 : 27;
            const start = (current - 1) * size;
            return route.fulfill({
                json: {
                    plans: [plan],
                    objectOptions: ["orders", "stock"],
                    page: current,
                    size,
                    total,
                    totalPages: Math.ceil(total / size),
                    items: Array.from({ length: Math.min(size, total - start) }, (_, i) => ({
                        ...plan,
                        snapshotId: "88888888-8888-4888-8888-" + String(start + i).padStart(12, "0"),
                        createdAt: "2026-12-21T03:00:00Z",
                        observedAt: "2026-12-21T03:00:05Z",
                        outcome: "SUPPORTED",
                        rule: "paid",
                        object: params.get("objects") ?? (start + i === 26 ? "stock" : "orders"),
                        rows: [],
                        truncated: false,
                    })),
                },
            });
        });
        const files: URLSearchParams[] = [];
        await page.route(`**/attempts/${attemptId}/artifacts?*`, (route) => {
            const params = new URL(route.request().url()).searchParams;
            files.push(params);
            const current = Number(params.get("page"));
            return route.fulfill({
                json: {
                    items: Array.from({ length: current === 1 ? 10 : 1 }, (_, i) => ({
                        id: "file-" + current + "-" + i,
                        filename: "trace-" + current + "-" + i + ".log",
                        attemptId,
                        kind: "LOG",
                        state: "AVAILABLE",
                        sizeBytes: 1024,
                    })),
                    page: current,
                    size: 10,
                    total: 11,
                    totalPages: 2,
                },
            });
        });
        const en = language === "en";
        await page.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`);
        await page.getByRole("button", { name: en ? "Evidence" : "证据", exact: true }).click();
        const drawer = page.locator(".report-evidence-drawer");
        const tables = drawer.locator(".vq-data-table[data-compact-controls]");
        await expect(tables).toHaveCount(2);
        const upper = tables.first(),
            lower = tables.last();
        await expect(upper.locator("tbody tr")).toHaveCount(10);
        await expect(lower).toContainText("trace-1-0.log");
        const firstRow = upper.locator("tbody tr").first();
        const result = requirePresent(
            await firstRow.getByText(en ? "Confirmed" : "符合预期", { exact: true }).boundingBox(),
        );
        const actions = requirePresent(await firstRow.locator(".vq-table-action-column").boundingBox());
        expect(result.x + result.width).toBeLessThanOrEqual(actions.x);
        await expect(
            drawer.getByRole("button", { name: en ? "Verify database state" : "核验数据库状态" }),
        ).toBeVisible();
        for (const bar of await tables.locator(".vq-data-table-toolbar,.vq-data-table-footer").all()) {
            expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth && el.clientHeight <= 58)).toBe(true);
        }

        await lower.getByRole("button", { name: en ? "Next" : "下一页", exact: true }).click();
        await expect(lower).toContainText("trace-2-0.log");
        await upper.getByRole("button", { name: "3", exact: true }).click();
        await expect(upper.locator("tbody tr")).toHaveCount(7);
        await expect(upper).toContainText("stock");
        expect(Object.fromEntries(requirePresent(reads.at(-1)))).toMatchObject({ attemptId, page: "3", size: "10" });
        await upper.getByRole("button", { name: en ? "Filter" : "筛选", exact: true }).click();
        await page.getByRole("menuitem", { name: en ? "Evidence object" : "证据对象" }).press("ArrowRight");
        await page.getByRole("menuitemcheckbox", { name: "stock" }).click();
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await expect(upper.locator("tbody tr")).toHaveCount(1);
        expect(Object.fromEntries(requirePresent(reads.at(-1)))).toMatchObject({
            attemptId,
            page: "1",
            objects: "stock",
        });
        await upper.getByRole("button", { name: en ? "All" : "查看全部", exact: true }).click();
        await expect(upper.locator("tbody tr")).toHaveCount(10);
        await upper.getByRole("button", { name: "2", exact: true }).click();
        await expect(upper.locator("[aria-current=page]")).toHaveText("2");
        await upper.getByRole("combobox").click();
        await page.getByRole("option", { name: "25", exact: true }).click();
        await expect(upper.locator("tbody tr")).toHaveCount(25);
        expect(Object.fromEntries(requirePresent(reads.at(-1)))).toMatchObject({ page: "1", size: "25" });
        if (en) {
            await upper.getByRole("button", { name: "2", exact: true }).click();
            await expect(upper.locator("tbody tr")).toHaveCount(2);
            await upper.getByRole("button", { name: "Sort", exact: true }).click();
            await page.getByRole("menuitem", { name: "Verification result" }).press("ArrowRight");
            await page.getByRole("menuitemradio", { name: "Ascending", exact: true }).click();
            await expect.poll(() => reads.at(-1)?.get("sort")).toBe("outcome:asc");
            expect(reads.at(-1)?.get("page")).toBe("1");
        }
        expect(files.at(-1)?.get("page")).toBe("2");
        await expect(lower).toContainText("trace-2-0.log");
    });
}

test("attempt evidence filters by type and state before paging with a single toolbar row", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await reportFixture(page);
    const rows = Array.from({ length: 11 }, (_, index) => ({
        id: index === 1 ? retryId : "file-" + index,
        filename: ["events.log", "   ", undefined, "aggregated-report-payments.log"][index],
        attemptId,
        kind: index > 8 ? "VIDEO" : "LOG",
        state: index === 10 ? "EXPIRED" : "AVAILABLE",
        sizeBytes: 1024,
    }));
    const reads: URLSearchParams[] = [];
    await page.route(`**/attempts/${attemptId}/artifacts?*`, (route) => {
        const params = new URL(route.request().url()).searchParams;
        reads.push(params);
        const current = Number(params.get("page")),
            size = Number(params.get("size"));
        const matching = rows.filter(
            (row) =>
                (!params.has("states") || params.get("states")?.split(",").includes(row.state)) &&
                (!params.has("kinds") || params.get("kinds")?.split(",").includes(row.kind)),
        );
        return route.fulfill({
            json: {
                items: matching.slice((current - 1) * size, current * size),
                page: current,
                size,
                total: matching.length,
                totalPages: Math.ceil(matching.length / size),
            },
        });
    });
    await page.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`);
    await page.getByRole("button", { name: "Evidence", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Evidence", exact: true });
    const toolbar = drawer.locator(".vq-data-table-toolbar");
    await expect(toolbar.locator("input")).toHaveCount(0);
    const buttons = toolbar.getByRole("button");
    const filter = toolbar.getByRole("button", { name: "Filter", exact: true });
    await expect(filter).toBeVisible();
    await expect(toolbar.getByRole("button", { name: "Sort", exact: true })).toBeVisible();
    await expect(drawer).toHaveCSS("width", "425px");
    expect(await toolbar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const compact = await buttons.evaluateAll((elements) => elements.map((el) => el.getBoundingClientRect().toJSON()));
    expect(new Set(compact.map((button) => button.y)).size).toBe(1);
    expect(compact.every((button, i) => !i || compact[i - 1].right <= button.x)).toBe(true);
    const table = drawer.getByRole("table");
    await expect(table.getByRole("columnheader", { name: "Evidence name", exact: true })).toBeVisible();
    const names = table.locator("tbody tr td:nth-child(2)");
    await expect(names.nth(0)).toHaveText("events.log");
    await expect(names.nth(1)).toHaveText(retryId.slice(-12));
    await expect(names.nth(2)).toHaveText("file-2");
    const number = table.locator("tbody tr").first().getByRole("cell").first();
    await expect(number).toHaveText("1");
    const offsets = await table.evaluate((element) => {
        const viewport = element.parentElement;
        if (!viewport) throw new Error("Missing file evidence viewport");
        const left = () =>
            Array.from(
                element.querySelectorAll("tr:first-child > :is(:first-child, :nth-child(2), :last-child)"),
                (cell) => cell.getBoundingClientRect().left,
            );
        const start = left();
        viewport.scrollLeft = viewport.scrollWidth;
        return { start, end: left(), distance: viewport.scrollLeft };
    });
    expect(offsets.distance).toBeGreaterThan(0);
    expect(offsets.start).toHaveLength(6);
    expect(offsets.end).toHaveLength(6);
    for (const [index, end] of offsets.end.entries()) {
        expect(Math.abs(end - offsets.start[index])).toBeLessThanOrEqual(1);
    }
    await names.nth(1).locator("[tabindex]").focus();
    await expect(page.getByRole("tooltip")).toHaveText(retryId);
    const choose = async (label: string, choice: string) => {
        await filter.click();
        await page.getByRole("menuitem", { name: label, exact: true }).press("ArrowRight");
        await page.getByRole("menuitemcheckbox", { name: choice, exact: true }).click();
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
    };
    await drawer.getByRole("button", { name: "Next", exact: true }).click();
    await expect(table.locator("tbody tr")).toHaveCount(1);
    await expect(number).toHaveText("1");
    await choose("Type", "Video");
    await expect(table.locator("tbody tr")).toHaveCount(2);
    await choose("Status", "Expired");
    await expect(table.locator("tbody tr")).toHaveCount(1);
    await expect(table).toContainText("Expired");
    expect(Object.fromEntries(requirePresent(reads.at(-1)))).toMatchObject({
        page: "1",
        kinds: "VIDEO",
        states: "EXPIRED",
    });
    await toolbar.getByRole("button", { name: "All", exact: true }).click();
    await expect(table.locator("tbody tr")).toHaveCount(10);
    expect(reads.every((params) => !params.has("q"))).toBe(true);
    expect(reads.every((params) => params.get("includeLabels") === "true")).toBe(true);
    expect(reads.at(-1)?.has("states")).toBe(false);
    expect(reads.at(-1)?.has("kinds")).toBe(false);
});

test("the execution attempts tab combines diagnosis filters with the complete retry chain", async ({ page }) => {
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
    await expect(tabs.getByRole("tab").first()).toHaveText("Report");
    await page.getByRole("tab", { name: "Execution attempts", exact: true }).click();
    await expect(tabs.getByRole("tab", { name: "Execution diagnostics", exact: true })).toHaveCount(0);
    const attempts = page.getByRole("region", { name: "Execution attempts", exact: true });
    await expectTabContentGap(tabs, attempts);
    await expect(attempts.getByRole("columnheader", { name: "Diagnostics", exact: true })).toBeVisible();
    await attempts.getByRole("button", { name: "Next", exact: true }).click();
    const recoveredRow = attempts.getByRole("row").filter({ hasText: "Retry recovery" });
    await expect(recoveredRow).toContainText("Execution failed");
    const diagnostics = attempts.getByRole("columnheader", { name: "Diagnostics", exact: true });
    await expect(diagnostics).toHaveCSS("text-align", /^(start|left)$/);
    const badges = recoveredRow.locator(".report-attempt-diagnostics");
    await expect(badges.locator(".vq-state")).toHaveCount(2);
    expect(await badges.evaluate((group) => group.firstElementChild?.getBoundingClientRect().left)).toBeCloseTo(
        requirePresent(await badges.boundingBox()).x,
        0,
    );
    await expect(attempts.getByRole("columnheader", { name: "Status", exact: true })).toHaveCSS("text-align", "center");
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
    await page.getByRole("tab", { name: "Execution attempts", exact: true }).click();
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

async function expectPinnedEventColumns(table: Locator, observer: Locator) {
    const headers = table.getByRole("columnheader");
    const cells = observer.getByRole("cell");
    const coordinates = async () =>
        Promise.all(
            [headers, cells].map((row) =>
                row.evaluateAll((elements) =>
                    [0, 1, 2, elements.length - 1].map((index) => elements[index].getBoundingClientRect().left),
                ),
            ),
        );
    const before = await coordinates();
    const distance = await table.evaluate((element) => {
        const viewport = element.parentElement;
        if (!viewport) throw new Error("Missing event viewport");
        const initial = viewport.scrollLeft;
        viewport.scrollLeft = viewport.scrollWidth;
        return viewport.scrollLeft - initial;
    });
    expect(distance).toBeGreaterThan(100);
    const after = await coordinates();
    for (const index of [0, 1, 3]) {
        expect(after[0][index]).toBeCloseTo(before[0][index], 0);
        expect(after[1][index]).toBeCloseTo(before[1][index], 0);
        expect(after[0][index]).toBeCloseTo(after[1][index], 0);
    }
    for (const row of [0, 1]) expect(before[row][2] - after[row][2]).toBeCloseTo(distance, 0);
}

for (const language of ["zh", "en"] as const) {
    test(`attempt event types use left-aligned labels in ${language}`, async ({ page }) => {
        await reportFixture(page, language);
        await page.addInitScript(
            (theme) => localStorage.setItem("veriq.theme", theme),
            language === "zh" ? "dark" : "light",
        );
        const labels = [
            ["READY", "执行器就绪", "Worker ready"],
            ["OBSERVER_RESULT", "请求关联", "Request correlation"],
            ["DATASET_REQUEST", "请求数据集", "Dataset requested"],
            ["CASE_RESULT", "用例结果", "Case result"],
            ["ARTIFACT", "证据生成", "Evidence created"],
            ["ARTIFACT_MISSING", "证据缺失", "Evidence missing"],
            ["CANCEL_ACK", "已确认取消请求", "Cancellation acknowledged"],
            ["ERROR", "执行错误", "Execution error"],
            ["COMPLETED", "执行完成", "Execution completed"],
            ["UNRECOGNIZED_EVENT", "未知事件", "Unknown event"],
        ] as const;
        const items = labels.map(([type], index) => ({
            type,
            sequence: index + 1,
            timestamp: "2026-12-07T02:00:00Z",
            attemptId,
            payload:
                type === "OBSERVER_RESULT" ? { requests: [{ requestId: "event-request", path: "/checkout" }] } : {},
            valuesAvailable: type === "OBSERVER_RESULT",
        }));
        await page.route(`**/attempts/${attemptId}/history?*`, (route) =>
            route.fulfill({ json: { items, hasMore: false, nextSequence: items.length } }),
        );
        await page.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`);
        const table = page.locator(".report-event-table");
        const headers = table.getByRole("columnheader");
        await expect(headers.first()).toHaveText("#");
        await expect(headers.last()).toHaveAccessibleName(language === "zh" ? "请求关联" : "Request correlation");
        await expect(headers.last()).toBeEmpty();
        const cells = table.locator("tbody tr td:nth-child(4)");
        await expect(cells).toHaveText(labels.map((label) => label[language === "zh" ? 1 : 2]));
        const offsets = await table.evaluate((element) => {
            const left = (cell: Element | null) => {
                if (!cell?.firstChild) throw new Error("Missing event type label");
                const range = document.createRange();
                range.selectNodeContents(cell.firstChild);
                return range.getBoundingClientRect().left;
            };
            const header = left(element.querySelector("th:nth-child(4) button"));
            return Array.from(element.querySelectorAll("tbody tr td:nth-child(4)"), (cell) => left(cell) - header);
        });
        for (const offset of offsets) expect(Math.abs(offset)).toBeLessThan(1);
        const sequence = headers.nth(1);
        await expect(sequence).toHaveText(language === "zh" ? "序号" : "Seq.");
        const numbers = items.map(({ sequence }) => String(sequence));
        for (const order of ["ascending", "descending", "none"]) {
            await sequence.getByRole("button").press("Enter");
            await expect(sequence).toHaveAttribute("aria-sort", order);
            await expect(table.locator("tbody .vq-table-row-number")).toHaveText(numbers);
            await expect(table.locator("tbody .vq-table-sequence")).toHaveText(
                order === "descending" ? [...numbers].reverse() : numbers,
            );
        }
        const frame = page.locator(".vq-data-table:has(.report-event-table)");
        await frame.evaluate((element) => (element.style.width = "425px"));
        await expect(frame).toHaveCSS("width", "425px");
        const observer = table.locator("tbody tr").nth(1);
        await expectPinnedEventColumns(table, observer);
        const request = observer.getByRole("button", {
            name: language === "zh" ? "查看关联请求" : "View request correlation",
        });
        await expect(request).toBeInViewport({ ratio: 1 });
        await request.click();
        const dialog = page.getByRole("dialog", { name: language === "zh" ? "请求关联" : "Request correlation" });
        await expect(dialog).toContainText("event-request");
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await expect(request).toBeFocused();
    });
}

test("attempt history retries a sequence gap from the last complete batch", async ({ page }) => {
    await reportFixture(page);
    const reads: number[] = [];
    const event = (sequence: number) => ({
        attemptId,
        sequence,
        timestamp: "2026-12-07T02:00:00Z",
        type: sequence === 1 ? "ATTEMPT_STARTED" : "STEP_FINISHED",
        payload: { withheld: true },
        valuesAvailable: false,
    });
    await page.route(`**/attempts/${attemptId}/history?*`, (route) => {
        const after = Number(new URL(route.request().url()).searchParams.get("after"));
        reads.push(after);
        const retry = reads.length > 3;
        const items = retry ? [event(2), event(3)] : [event(after === 2 ? 4 : after + 1)];
        return route.fulfill({
            json: { items, nextSequence: items.at(-1)?.sequence, hasMore: !retry && after < 2 },
        });
    });
    await page.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`);
    const detail = page.getByRole("region", { name: "Diagnostic execution attempts" });
    const sequence = detail.locator(".report-event-table tbody tr td.vq-table-sequence");
    const retry = detail.getByRole("alert").getByRole("button", { name: "Retry" });
    await expect(retry).toBeVisible();
    await expect(sequence).toHaveText(["1"]);
    await retry.press("Enter");
    await expect(sequence).toHaveText(["1", "2", "3"]);
    await expect(retry).toHaveCount(0);
    await expect(detail.getByRole("tabpanel")).toBeFocused();
    expect(reads).toEqual([0, 1, 2, 1]);
});

test("report files and diagnostic attempts can retry failed reads in place", async ({ page }) => {
    await reportFixture(page, "en", true, "OWNER");
    await page.route(`**${runPath}/step-files`, (route) => route.fulfill({ json: { files: {} } }));
    await page.route(`**${runPath}/report/artifacts?*`, (route) => route.fulfill({ json: pageData() }));
    const cases = "report/cases?*caseExecutionId=*";
    const display = `attempts/${attemptId}/display`;
    const reloading = Promise.withResolvers<void>();
    const unavailable = new Set(["step-files", "report/artifacts?*", cases, display]);
    for (const path of unavailable) {
        await page.route(`**${runPath}/${path}`, async (route) => {
            if (!unavailable.has(path)) {
                if (path === cases) await reloading.promise;
                return route.fallback();
            }
            return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Read interrupted" } });
        });
    }
    await page.goto(reportPath);
    await page.getByRole("tab", { name: "File evidence", exact: true }).click();
    const files = page.getByRole("tabpanel", { name: "File evidence" });
    const alerts = files.getByRole("alert");
    await expect(alerts).toHaveCount(2);
    unavailable.delete("step-files");
    await alerts.first().getByRole("button", { name: "Retry" }).press("Enter");
    await expect(alerts).toHaveCount(1);
    await expect(files).toBeFocused();
    unavailable.delete("report/artifacts?*");
    await alerts.getByRole("button", { name: "Retry" }).click();
    await expect(alerts).toHaveCount(0);
    await expect(files.getByRole("table", { name: "Run evidence" })).toBeVisible();
    await page.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`);
    await expect(page.getByRole("alert")).toContainText("Read interrupted");
    await expect(page.getByRole("tab", { name: "Attempt 1 · Failed" })).toHaveCount(0);
    const detail = page.getByRole("region", { name: "Diagnostic execution attempts" });
    unavailable.delete(cases);
    try {
        await page.getByRole("alert").getByRole("button", { name: "Retry" }).press("Enter");
        await expect(detail.getByRole("status")).toBeVisible();
        await expect(detail).toBeFocused();
    } finally {
        reloading.resolve();
    }
    await expect(page.getByRole("tab", { name: "Attempt 1 · Failed" })).toBeVisible();
    await expect(detail).toBeFocused();
    const panel = page.getByRole("tabpanel", { name: "Attempt 1 · Failed" });
    await expect(panel.getByRole("alert")).toContainText("Read interrupted");
    unavailable.delete(display);
    await panel.getByRole("alert").getByRole("button", { name: "Retry" }).press("Enter");
    await expect(panel.getByText(/Recovered case/)).toBeVisible();
    await expect(panel).toBeFocused();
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
            "#",
            "Seq.",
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
            "",
        ]);
        await expect(eventTable.getByRole("columnheader", { name: "Seq.", exact: true })).toHaveCSS(
            "text-align",
            "center",
        );
        const start = eventTable.locator("tbody tr").first().getByRole("cell");
        await expect(start.first()).toHaveCSS("text-align", "center");
        await expect(start.nth(1)).toHaveCSS("text-align", "center");
        await expect(start.nth(6)).toBeEmpty();
        await expect(start.last()).toBeEmpty();
        const assertion = eventTable.locator("tbody tr").nth(2).getByRole("cell");
        for (const [index, name] of [
            [6, "Duration"],
            [7, "Severity"],
        ] as const) {
            await expect(eventTable.getByRole("columnheader", { name })).toHaveCSS("text-align", "center");
            await expect(assertion.nth(index)).toHaveCSS("text-align", "center");
        }
        await expect(assertion.nth(6)).toHaveText("45 ms");
        const duration = assertion.nth(6).locator(".report-duration-pill");
        await expect(duration.locator("span")).toHaveText(["45", "ms"]);
        const earlierDuration = eventTable.locator("tbody tr").nth(1).locator(".report-duration-pill");
        await expect(earlierDuration).toHaveText("25 ms");
        expect(requirePresent(await duration.boundingBox()).width).toBe(
            requirePresent(await earlierDuration.boundingBox()).width,
        );
        const severity = assertion.nth(7).locator(".vq-state");
        await expect(severity).toHaveText("Block");
        await expect(severity).toHaveAttribute("data-tone", "danger");
        const sourceCell = assertion.nth(8);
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
        await expect(assertion.nth(9)).toHaveText("200");
        await expect(assertion.nth(10)).toHaveText("502");
        await expect(assertion.nth(11)).toHaveText("ASSERTION_FAILED");
        const observer = eventTable.locator("tbody tr").nth(1);
        await expect(observer).toContainText("Main");
        await expect(observer).not.toContainText("/checkout");
        const requestHeading = eventTable.getByRole("columnheader", { name: "Request correlation", exact: true });
        const requestCell = observer.getByRole("cell").last();
        await expect(requestHeading).toHaveCSS("position", "sticky");
        await expect(requestCell).toHaveCSS("position", "sticky");
        await expectPinnedEventColumns(eventTable, observer);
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
        // The first technical view loads the editor bundle independently of the timeline.
        await expect(technical).toBeVisible();
        await expect(technical.getByRole("status", { name: "Loading…" })).toBeHidden({ timeout: 20_000 });
        await expect(technical.locator(".monaco-editor")).toBeVisible();
        const technicalWidth = requirePresent(await technical.boundingBox()).width;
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
        await expect.poll(async () => requirePresent(await evidence.boundingBox()).width).toBe(technicalWidth);
        const evidenceTable = evidence.getByRole("table");
        await expect(evidenceTable.getByRole("cell", { name: "diagnostic-artifact", exact: true })).toBeVisible();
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
    await expect(drawer).toHaveCSS("width", "425px");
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
        await expect(preview.getByRole("button", { name: "Zoom in screenshot" })).toBeFocused();
        if (i === 0) {
            for (let step = 0; step < 12; step++) await page.keyboard.press("Enter");
            await expect(preview.getByRole("button", { name: "Zoom in screenshot" })).toBeDisabled();
            await expect(preview.getByRole("button", { name: "Zoom out screenshot" })).toBeFocused();
        }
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
    const inputVersion = crypto.randomUUID();
    await page.route(`**${runPath}/step-files`, (route) =>
        route.fulfill({
            json: {
                files: {
                    [`step-files/${inputVersion}`]: {
                        versionId: inputVersion,
                        name: "inputs.txt",
                        sha256: "a".repeat(64),
                    },
                },
            },
        }),
    );
    await page.route(`**/attachment-library/${inputVersion}/content`, (route) =>
        route.fulfill({ contentType: "text/plain", body: "Recorded input" }),
    );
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
    const inputPreview = evidencePanel
        .getByRole("table", { name: "Execution input files" })
        .getByRole("button", { name: "Attachment preview" });
    await inputPreview.press("Enter");
    await expect(page.getByRole("dialog").last()).toContainText("Recorded input");
    await page.keyboard.press("Escape");
    await expect(inputPreview).toBeFocused();
    const table = evidencePanel.getByRole("table", { name: "Run evidence" });
    await expect(table.getByRole("cell", { name: "file-1", exact: true })).toBeVisible();
    const expired = table.getByRole("row").filter({ has: page.getByRole("cell", { name: "file-1", exact: true }) });
    await expect(expired.getByRole("button")).toHaveCount(0);
    await expired.getByText("file-1", { exact: true }).hover();
    // While focus stays on the preview button its hint can overlap the
    // incoming hover hint for a frame. Only the evidence ID should remain.
    await expect(page.getByRole("tooltip")).toHaveText(["evidence-1"]);
    await expect(page.getByRole("tooltip")).toBeInViewport();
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
    await expect(caseEvidence.getByRole("cell", { name: "file-12", exact: true })).toBeVisible();
    await expect(caseEvidence.getByRole("columnheader", { name: "Evidence ID" })).toHaveCount(0);
    await caseEvidence.locator("tbody tr").first().getByRole("cell").first().locator("span").hover();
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

test("file evidence preview aligns the introduction and centers unsupported file guidance", async ({ page }) => {
    await reportFixture(page, "en", true, "OWNER");
    const file = {
        id: "download",
        attemptId,
        caseExecutionId,
        attemptNo: 1,
        kind: "DOWNLOAD",
        state: "AVAILABLE",
        sizeBytes: 3,
    };
    await page.route(`**${runPath}/report/artifacts?*`, (route) => route.fulfill({ json: pageData([file]) }));
    await page.route(`**/attempts/${attemptId}/artifacts/${file.id}`, (route) =>
        route.fulfill({ contentType: "application/octet-stream", body: Buffer.from([0, 1, 2]) }),
    );
    await page.goto(reportPath);
    await page.getByRole("tab", { name: "File evidence", exact: true }).click();
    await page.getByRole("button", { name: "Preview Downloaded file", exact: true }).click();
    const preview = page.getByRole("dialog", { name: "Preview Downloaded file", exact: true });
    await expect(preview.getByText("Download this file to view its contents.")).toBeVisible();
    const offsets = await preview.evaluate((dialog) => {
        const textBox = (selector: string) => {
            const range = document.createRange();
            const element = dialog.querySelector(selector);
            if (!element) throw new Error(`Missing ${selector}`);
            range.selectNodeContents(element);
            return range.getBoundingClientRect();
        };
        const body = dialog.querySelector(".report-preview-body")?.getBoundingClientRect();
        if (!body) throw new Error("Missing preview body");
        const message = textBox(".report-preview-body p");
        return [
            textBox(".vq-dialog-intro").left - textBox("h2").left,
            message.x + message.width / 2 - body.x - body.width / 2,
            message.y + message.height / 2 - body.y - body.height / 2,
        ];
    });
    for (const offset of offsets) expect(Math.abs(offset)).toBeLessThan(1);
});

for (const grants of [[], ["manage_environment"], ["download"], ["manage_environment", "download"]]) {
    test(`cloud originals require both permissions · ${grants.join("+") || "view only"}`, async ({ page }) => {
        const permissions = ["view", ...grants];
        await reportFixture(page, "en", true, "ADMIN", false, permissions);
        const log = { attemptId, caseExecutionId, attemptNo: 1, kind: "LOG", sizeBytes: 128 };
        const files = [
            { ...log, id: "retained-log", filename: "kept.log", state: "AVAILABLE" },
            { ...log, id: "expired-log", filename: "gone.log", state: "EXPIRED" },
        ];
        await page.route(`**${runPath}/report/artifacts?*`, (route) => route.fulfill({ json: pageData(files) }));
        await page.route("**/attempts/*/artifacts?*", (route) => route.fulfill({ json: pageData(files) }));
        let reads = 0;
        await page.route("**/attempts/*/artifacts/*", (route) => {
            reads++;
            expect(route.request().url()).toContain("/artifacts/retained-log");
            return route.fulfill({ contentType: "text/plain", body: "Readable evidence" });
        });
        await page.goto(reportPath);
        await page.getByRole("tab", { name: "File evidence", exact: true }).click();
        const rows = page.getByRole("table", { name: "Run evidence" }).locator("tbody tr");
        await expect(rows).toHaveCount(2);
        await expect(rows.last().getByRole("button")).toHaveCount(0);
        const available = rows.first();
        await expect(available).toContainText("kept.log");
        if (grants.length === 2) {
            const preview = available.getByRole("button", { name: "Preview Log", exact: true });
            await preview.press("Enter");
            const dialog = page.getByRole("dialog", { name: "Preview Log" });
            await expect(dialog).toContainText("Readable evidence");
            await page.keyboard.press("Escape");
            await expect(preview).toBeFocused();
            const [file] = await Promise.all([
                page.waitForEvent("download"),
                available.getByRole("button", { name: "Download Log", exact: true }).click(),
            ]);
            expect(file.suggestedFilename()).toBe("evidence-retained-log.log");
            expect(reads).toBe(2);
        } else {
            await expect(available.getByRole("button")).toHaveCount(0);
            expect(reads).toBe(0);
        }
        await page.goto(`${reportPath}&caseExecutionId=${caseExecutionId}`);
        await page.getByRole("button", { name: "Evidence", exact: true }).click();
        const drawer = page.getByRole("dialog", { name: "Evidence", exact: true });
        const detail = drawer.getByRole("table", { name: "Evidence", exact: true }).locator("tbody tr");
        await expect(detail).toHaveCount(2);
        await expect(detail.last().getByRole("button")).toHaveCount(0);
        if (grants.length === 2) {
            await detail.first().getByRole("button", { name: "Preview Log" }).click();
            await expect(page.getByRole("dialog", { name: "Preview Log" })).toContainText("Readable evidence");
            await page.keyboard.press("Escape");
            const [file] = await Promise.all([
                page.waitForEvent("download"),
                detail.first().getByRole("button", { name: "Download Log" }).click(),
            ]);
            expect(file.suggestedFilename()).toBe("evidence-retained-log.log");
            permissions.pop();
            await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
            await expect(drawer.getByRole("button", { name: /Download Log|Preview Log/ })).toHaveCount(0);
            expect(reads).toBe(4);
        } else {
            await expect(detail.first().getByRole("button")).toHaveCount(0);
            expect(reads).toBe(0);
        }
    });
}

test("read-only report viewers see evidence metadata without raw file actions", async ({ page }) => {
    await reportFixture(page);
    const versionId = crypto.randomUUID();
    await page.route(`**${runPath}/step-files`, (route) =>
        route.fulfill({
            json: {
                files: { [`step-files/${versionId}`]: { versionId, name: "private.txt", sha256: "a".repeat(64) } },
            },
        }),
    );
    const artifact = { attemptId, caseExecutionId, attemptNo: 1, kind: "LOG", state: "AVAILABLE", sizeBytes: 128 };
    await page.route(`**${runPath}/report/artifacts?*`, (route) => {
        expect(new URL(route.request().url()).searchParams.get("includeLabels")).toBe("true");
        return route.fulfill({
            json: pageData([
                { ...artifact, id: "restricted-log" },
                { ...artifact, id: retryId, filename: "  " },
                { ...artifact, id: attemptId, filename: "retained.log" },
            ]),
        });
    });
    await page.goto(reportPath);
    await page.getByRole("tab", { name: "File evidence", exact: true }).click();
    const inputs = page.getByRole("table", { name: "Execution input files" });
    await expect(inputs).toContainText("private.txt");
    await expect(inputs.getByRole("button", { name: "Attachment preview" })).toHaveCount(0);
    const row = page.getByRole("table", { name: "Run evidence" }).locator("tbody tr");
    await expect(row.locator("td:nth-child(2)")).toHaveText(["restricted-log", retryId.slice(-12), "retained.log"]);
    await expect(row.getByRole("cell", { name: "Log", exact: true })).toHaveCount(3);
    await row.nth(1).locator("td:nth-child(2) [tabindex]").focus();
    await expect(page.getByRole("tooltip")).toHaveText(retryId);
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
    await page.mouse.move(0, 0);
    await search.press("ArrowDown");
    await search.press("ArrowDown");
    const keyboardTip = page.getByRole("tooltip");
    await expect(keyboardTip).toHaveText(`${caseExecutionId} · Checkout basket`);
    await expect(search).toBeFocused();
    await search.press("ArrowDown");
    await expect(keyboardTip).toHaveText(`${secondCase} · Payment declined`);
    await search.press("Escape");
    await expect(keyboardTip).toHaveCount(0);
    await expect(popup).toBeHidden();
    await expect(search).toBeFocused();
    await search.click();
    await expect(popup.getByRole("option")).toHaveCount(101);
    const listbox = popup.getByRole("listbox");
    const heading = listbox.locator(".vq-option-header");
    await expect(heading.locator("span")).toHaveText(["Execution ID", "Case name", ""]);
    const headerTop = requirePresent(await heading.boundingBox()).y;
    await listbox.evaluate((list) => {
        list.scrollTop = list.scrollHeight;
    });
    expect(await listbox.evaluate((list) => list.scrollTop)).toBeGreaterThan(0);
    expect(requirePresent(await heading.boundingBox()).y).toBeCloseTo(headerTop, 0);
    await listbox.evaluate((list) => {
        list.scrollTop = 0;
    });
    await expect(less).toHaveCount(0);
    await more.click();
    await expect(popup.getByRole("option")).toHaveCount(103);
    await expect(more).toHaveCount(0);
    await less.click();
    await expect(popup.getByRole("option")).toHaveCount(101);
    const checkout = page.getByRole("option", { name: /Checkout basket/ });
    await expect(checkout).toBeVisible();
    const cells = checkout.locator(":scope > span");
    await expect(cells).toHaveText([caseExecutionId.slice(-12), "Checkout basket"]);
    await expect(cells.first().locator("[data-vq-identifier]")).toHaveCSS("font-family", /monospace/);
    const other = page.getByRole("option", { name: /Payment declined$/ });
    expect(requirePresent(await cells.last().boundingBox()).x).toBeCloseTo(
        requirePresent(await other.locator(":scope > span").last().boundingBox()).x,
        1,
    );
    await expect(checkout).not.toContainText(caseExecutionId);
    await checkout.hover();
    const tip = page.locator(".vq-tooltip").filter({ hasText: "Checkout basket" });
    await expect(tip).toBeVisible();
    await expect(tip).toHaveCSS("pointer-events", "none");
    await expect
        .poll(() =>
            tip.evaluate((bubble: HTMLElement) => {
                const { x, y, width, height } = bubble.getBoundingClientRect();
                const hit = () => document.elementFromPoint(x + width / 2, y + height / 2);
                if (bubble.contains(hit())) return false;
                // Probe paint order synchronously. Passive hints normally let clicks reach the controls below.
                const previous = bubble.style.cssText;
                try {
                    bubble.style.setProperty("pointer-events", "auto", "important");
                    return bubble.contains(hit());
                } finally {
                    bubble.style.cssText = previous;
                }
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
    await expect(search.locator("..").locator(".vq-option-summary")).toHaveText(
        `Payment declined · ${secondCase.slice(-12)}`,
    );
    await search.click();
    const check = popup.getByRole("option", { selected: true }).locator(":scope > svg");
    expect(
        await check.evaluate(
            (icon) => (icon.parentElement?.getBoundingClientRect().right ?? 0) - icon.getBoundingClientRect().right,
        ),
    ).toBeCloseTo(6, 0);
    await page.keyboard.press("Escape");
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
    await page.getByRole("tab", { name: "执行尝试", exact: true }).click();
    const attempts = page.getByRole("region", { name: "执行尝试", exact: true });
    const row = attempts.getByRole("rowheader");
    await expect(row).toHaveCount(1);
    await attempts.getByRole("searchbox", { name: "搜索用例执行或失败代码" }).fill("revoked");
    await expect(attempts.getByRole("alert")).toHaveText("无权查看");
    await expect(row).toHaveCount(0);
    await attempts.getByRole("button", { name: "重新加载报告与历史" }).press("Enter");
    await expect(attempts.getByRole("searchbox")).toBeFocused();
    await expect(attempts.getByRole("alert")).toHaveText("无权查看");
    await expect(row).toHaveCount(0);
    await attempts.getByRole("button", { name: "查看全部", exact: true }).click();
    await expect(row).toHaveCount(1);
});

test("recollecting system logs distinguishes one failed source from several", async ({ page }) => {
    await reportFixture(page, "en", true, "OWNER");
    let failedSources = 0;
    await page.route(`**${runPath}/system-logs/collect`, (route) =>
        route.fulfill({ json: { matched: 8, saved: 7, failedSources: ++failedSources } }),
    );
    await page.goto(reportPath);
    await page.getByRole("tab", { name: "System logs" }).click();
    const collect = page.getByRole("button", { name: "Recollect" });
    for (const message of ["1 source failed", "2 sources failed"]) {
        await collect.click();
        const result = page.getByRole("dialog", { name: "Operation succeeded" });
        await expect(result).toContainText(message);
        await result.getByRole("button", { name: "OK" }).click();
        await expect(collect).toBeFocused();
    }
});

test("system log messages expose the full text by keyboard without covering the toolbar", async ({ page }) => {
    await reportFixture(page);
    const message = `Payment gateway ${"missing receipt ".repeat(15).trim()}`;
    const row = { id: attemptId, eventAt: "2026-12-07T00:00:00Z", level: "ERROR", service: "checkout", message };
    await page.route(`**${runPath}/system-logs?*`, (route) =>
        route.fulfill({ json: { ...pageData([row]), sourceConfigured: true } }),
    );
    await page.goto(`${reportPath}#system-logs`);
    const panel = page.getByRole("tabpanel", { name: "System logs" });
    await panel.getByRole("region", { name: "Log records" }).focus();
    await page.keyboard.press("Tab");
    const tooltip = page.getByRole("tooltip");
    await expect(tooltip).toHaveText(message);
    await expect(panel.getByRole("button", { name: "All", exact: true })).toBeVisible();
    const toolbar = requirePresent(await panel.getByRole("searchbox").boundingBox());
    expect(requirePresent(await tooltip.boundingBox()).y).toBeGreaterThan(toolbar.y + toolbar.height);
    await page.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);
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
    await page.getByRole("tab", { name: "Execution attempts", exact: true }).click();
    await expect(page.getByRole("table", { name: "Execution attempts", exact: true })).toBeVisible();
    await expect(logs).toHaveCount(0);
    await expect(page.getByText("Previously retained", { exact: true })).toHaveCount(0);
    const systemLogsTab = page.getByRole("tab", { name: "System logs" });
    await expect(systemLogsTab).toHaveCount(0);
    configured = true;
    await load();
    await page.getByRole("tab", { name: "Execution attempts", exact: true }).click();
    await page.getByRole("searchbox", { name: "Search case executions or failure codes" }).fill("ERROR");
    await systemLogsTab.click();
    await expect(page.getByRole("table", { name: "Execution attempts", exact: true })).toHaveCount(0);
    await expect(logs).toBeVisible();
    await expect(logs.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Execution attempts" }).click();
    await expect(page.getByRole("searchbox", { name: "Search case executions or failure codes" })).toHaveValue("ERROR");
    await page.goto(reportPath + "#system-logs");
    await expect(systemLogsTab).toHaveAttribute("aria-selected", "true");
    configured = false;
    await page.getByRole("searchbox", { name: "Search system logs" }).fill("disabled");
    await expect(systemLogsTab).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Report", exact: true })).toBeFocused();
    await expect(page.getByText("Previously retained", { exact: true })).toHaveCount(0);
});

test("a rejected report does not request diagnostics", async ({ page }) => {
    const diagnosticReads = await reportFixture(page, "en", false);
    await page.goto(reportPath);
    await expect(page.getByRole("button", { name: "Reload report and history" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Execution attempts" })).toHaveCount(0);
    expect(diagnosticReads()).toBe(0);
});

test("retrying a report header restores focus after rejection and recovery", async ({ page }) => {
    await reportFixture(page);
    let unavailable = true;
    await page.route(`**${runPath}/report/header`, (route) =>
        unavailable
            ? route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Report unavailable" } })
            : route.fulfill({ json: header }),
    );
    const reload = page.getByRole("button", { name: "Reload report and history" });
    for (const [path, name] of [
        [reportPath, "Run report"],
        [`${reportPath}&caseExecutionId=${caseExecutionId}`, "Diagnostic execution attempts"],
    ] as const) {
        unavailable = true;
        await page.goto(path);
        await Promise.all([
            page.waitForResponse(
                (response) => response.url().endsWith(runPath + "/report/header") && response.status() === 503,
            ),
            reload.press("Enter"),
        ]);
        await expect(reload).toBeFocused();
        unavailable = false;
        await reload.press("Enter");
        await expect(page.getByRole("region", { name, exact: true })).toBeFocused();
    }
});

test("run history selects only the current page and preserves other pages for archive", async ({ page }) => {
    await consoleFixture(page);
    const rows = Array.from({ length: 12 }, (_, index) => ({
        ...header.run,
        id: `44444444-4444-4444-8444-${String(index).padStart(12, "0")}`,
        createdAt: "2026-12-01T03:45:00Z",
    }));
    await page.route(`**/api/v1/workspaces/${workspace.id}/runs?*`, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const current = Number(params.get("page"));
        const size = Number(params.get("size"));
        const total = params.get("q") ? 0 : rows.length;
        const items = total ? rows.slice((current - 1) * size, current * size) : [];
        return route.fulfill({ json: { items, page: current, size, total, totalPages: Math.ceil(total / size) } });
    });
    await page.goto(`/reports?workspaceId=${workspace.id}`);
    const table = page.getByRole("table", { name: "Run history" });
    const toggle = table.getByRole("checkbox", { name: "Select all runs on this page" });
    const boxes = table.getByRole("checkbox", { name: /^Select run / });
    const selected = table.getByRole("checkbox", { name: /^Select run /, checked: true });
    const archive = page.getByRole("button", { name: /^Archive \(/ });
    await expect(boxes).toHaveCount(10);
    await expect(toggle).not.toBeChecked();
    await boxes.first().check();
    await expect(toggle).toHaveJSProperty("indeterminate", true);
    await toggle.press("Space");
    await expect(toggle).toBeChecked();
    await expect(selected).toHaveCount(10);
    await expect(archive).toHaveText("Archive (10)");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect(boxes).toHaveCount(2);
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toHaveJSProperty("indeterminate", false);
    await toggle.click();
    await expect(selected).toHaveCount(2);
    await expect(archive).toHaveText("Archive (12)");
    await toggle.click();
    await expect(selected).toHaveCount(0);
    await expect(archive).toHaveText("Archive (10)");
    await page.getByRole("button", { name: "Previous", exact: true }).click();
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(archive).toBeDisabled();
    await page.getByRole("searchbox", { name: "Search run history" }).fill("no matches");
    await expect(boxes).toHaveCount(0);
    await expect(toggle).toBeDisabled();
});

async function enterReportTime(field: Locator, value: string) {
    const [year, month, day, hour, minute] = value.split(/[-T:]/);
    for (const [part, digits] of Object.entries({ year, month, day, hour, minute })) {
        const segment = field.locator(`[role="spinbutton"][data-type="${part}"]`);
        await segment.focus();
        await segment.pressSequentially(digits);
    }
}

async function reportTimeText(field: Locator) {
    const text = requirePresent(await field.locator(".react-aria-DateInput").textContent());
    // Ignore bidi isolates around the time digits and normalize nonbreaking spaces.
    return text.replace(/[\u2066-\u2069]/gu, "").replace(/\s+/gu, " ");
}

for (const [timeZone, placeholder, expected] of [
    ["Asia/Shanghai", "YYYY/MM/DD HH:mm", "2026/12/03 10:25"],
    ["America/New_York", "MM/DD/YYYY hh:mm AM", "12/03/2026 10:25 AM"],
    ["Europe/London", "DD/MM/YYYY HH:mm", "03/12/2026 10:25"],
    ["UTC", "YYYY-MM-DD HH:mm", "2026-12-03 10:25"],
] as const) {
    test(`report date inputs follow the regional format for ${timeZone}`, async ({ page }) => {
        await reportFixture(page);
        await page.route("**/api/v1/account/preferences", (route) => route.fulfill({ json: { sorts: {}, timeZone } }));
        await page.goto(`/reports?workspaceId=${workspace.id}`);
        await page.getByRole("button", { name: "Filter", exact: true }).click();
        const filter = page.getByRole("dialog", { name: "Filter reports" });
        await expect(filter.locator("legend")).toHaveText("Created");
        const field = filter.getByRole("group", { name: "Start time", exact: true });
        expect(await reportTimeText(field)).toBe(placeholder);
        if (timeZone === "America/New_York") {
            await enterReportTime(field, "2026-03-08T02:35");
            await filter.getByRole("button", { name: "Apply filters" }).click();
            await expect(filter.getByRole("alert")).toHaveText("Choose a valid date and time in America/New_York");
        }
        await enterReportTime(field, "2026-12-03T10:25");
        const input = field.locator(".react-aria-DateInput");
        expect(await reportTimeText(field)).toBe(expected);
        expect(await input.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        if (timeZone === "America/New_York") {
            await input.locator('[data-type="dayPeriod"]').press("ArrowUp");
            expect(await reportTimeText(field)).toBe("12/03/2026 10:25 PM");
            const query = page.waitForRequest((req) => req.url().includes("/runs?") && req.url().includes("from="));
            await filter.getByRole("button", { name: "Apply filters" }).click();
            expect(new URL((await query).url()).searchParams.get("from")).toBe("2026-12-04T03:25:00.000Z");
        }
    });
}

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
    await expect(history.getByRole("checkbox")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Run history" })).toHaveCount(0);
    await expect(page.getByText("Workspace audit", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const filter = page.getByRole("dialog", { name: "Filter reports" });
    const combo = (name: string) => filter.getByRole("combobox", { name, exact: true });
    const archive = combo("Archive status");
    const picker = (name: string) =>
        filter.locator(".vq-workspace-picker").filter({ has: page.getByRole("combobox", { name, exact: true }) });
    const archiveBox = requirePresent(await archive.boundingBox());
    const source = requirePresent(await picker("Source").boundingBox());
    const state = requirePresent(await picker("Status").boundingBox());
    const outcome = requirePresent(await picker("Outcome").boundingBox());
    await expect(filter.getByRole("group", { name: "Created", exact: true })).toBeVisible();
    const start = filter.getByRole("group", { name: "Start time", exact: true });
    const end = filter.getByRole("group", { name: "End time", exact: true });
    const startBox = await start.boundingBox();
    const endBox = await end.boundingBox();
    if (!startBox || !endBox) throw new Error("Report filter layout is missing");
    expect(archiveBox.y).toBeCloseTo(source.y, 0);
    expect(archiveBox.x).toBeCloseTo(state.x, 0);
    expect(source.x).toBeCloseTo(outcome.x, 0);
    expect(archiveBox.width).toBeCloseTo(source.width, 0);
    expect(source.y + source.height).toBeLessThan(state.y);
    expect(state.y).toBeCloseTo(outcome.y, 0);
    expect(startBox.y).toBeCloseTo(endBox.y, 0);
    expect(startBox.y).toBeGreaterThan(state.y + state.height);
    await archive.click();
    await page.getByRole("option", { name: "Unarchived", exact: true }).click();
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
    expect(await picker("Source").boundingBox()).toEqual(source);
    await enterReportTime(start, "2026-12-01T10:00");
    await enterReportTime(end, "2026-12-01T09:30");
    await filter.getByRole("button", { name: "Apply filters" }).click();
    await expect(filter).toBeVisible();
    await expect(filter.getByRole("alert")).toHaveText("End time must be after start time");
    expect(queries.some((query) => query.has("from"))).toBe(false);
    await enterReportTime(end, "2026-12-02T10:00");
    await expect(filter.getByRole("alert")).toHaveCount(0);
    await filter.getByRole("button", { name: "Apply filters" }).click();
    await expect.poll(() => queries.at(-1)?.get("to")).toBe("2026-12-02T02:00:00.000Z");
    await expect(history.getByRole("cell", { name: imported.id.slice(-12), exact: true })).toHaveCount(0);
    const applied = requirePresent(queries.at(-1));
    expect(applied.get("from")).toBe("2026-12-01T02:00:00.000Z");
    expect(applied.get("archived")).toBe("false");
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
    expect(await reportTimeText(start)).toBe("2026/12/01 10:00");
    await filter.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect.poll(() => queries.at(-1)?.has("outcomes")).toBe(false);
    expect(queries.at(-1)?.get("page")).toBe("1");
    await expect(history.getByRole("cell", { name: imported.id.slice(-12), exact: true })).toBeVisible();
    await expect(history.getByRole("checkbox")).toHaveCount(0);
});

for (const [language, theme] of [
    ["en", "light"],
    ["zh", "dark"],
] as const) {
    test(`report and case reads show centered spinners in ${language} ${theme}`, async ({ page }) => {
        await reportFixture(page, language);
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        const loadReport = Promise.withResolvers<void>();
        const loadDocument = Promise.withResolvers<void>();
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
        await page.route(
            `**${runPath}/document`,
            async (route) => {
                await loadDocument.promise;
                await route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "UNAVAILABLE" } });
            },
            { times: 1 },
        );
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
            const report = page.getByRole("tabpanel", { name: zh ? "报告" : "Report", exact: true });
            const pending = report.getByRole("status", { name: zh ? "正在加载" : "Loading" });
            await expect(pending.locator("svg")).toBeVisible();
            await expect(pending).toHaveText("");
            loadDocument.resolve();
            const retry = report.getByRole("alert").getByRole("button", { name: zh ? "重试" : "Retry" });
            await retry.press("Enter");
            await expect(report.getByRole("heading", { name: zh ? "1. 整体结论" : "1. Conclusion" })).toBeVisible();
            await expect(report.getByRole("alert")).toHaveCount(0);
            await expect(report.locator(".vq-document")).toHaveCSS("border-width", "0px");
            await expect(report.locator(".vq-document")).toHaveCSS("padding", "0px");
            await expect(report.getByRole("tab")).toHaveCount(9);
            await expect(report.getByRole("tab").locator("svg")).toHaveCount(0);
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
            loadDocument.resolve();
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
        const counts = summary.locator(".report-summary-counts strong");
        await expect(counts).toHaveText(["31", "0", "1", "20"]);
        for (const count of await counts.all()) await expect(count).toHaveCSS("font-size", "12px");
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
        for (const [index, tab] of ["attempts", "system-logs"].entries()) {
            await tables.locator(`[role=tab][id$="-${tab}-tab"]`).click();
            const table = framedTables.nth(index);
            await expect(table).toBeVisible();
            const [headingBox, tableBox] = await Promise.all([
                summary.locator("header").boundingBox(),
                table.boundingBox(),
            ]);
            expect(requirePresent(headingBox).x).toBeCloseTo(requirePresent(tableBox).x, 0);
            expect(requirePresent(headingBox).width).toBeCloseTo(requirePresent(tableBox).width, 0);
            await expect(table).toHaveCSS("border-top-width", "1px");
        }
    });
}

test("closing report archive confirmation returns focus to report actions", async ({ page }) => {
    await reportFixture(page, "en", true, "OWNER");
    await page.goto(reportPath);
    const trigger = page.getByRole("button", { name: "Report actions" });
    await trigger.press("Enter");
    await page.getByRole("menuitem", { name: "Archive (1)" }).press("Enter");
    const dialog = page.getByRole("dialog", { name: "Archive runs?" });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
});

test("failed report writes return focus to the command that can be retried", async ({ page }) => {
    await reportFixture(page, "en", true, "OWNER", true);
    await page.route(`**${runPath}/{archive,document}`, (route) =>
        route.request().method() === "POST"
            ? route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Revision is stale" } })
            : route.fallback(),
    );
    await page.goto(reportPath);
    const trigger = page.getByRole("button", { name: "Report actions" });
    const feedback = page.getByRole("dialog", { name: "Operation failed" });
    await trigger.press("Enter");
    await page.getByRole("menuitem", { name: "Regenerate" }).press("Enter");
    await expect(feedback).toContainText("Revision is stale");
    await feedback.getByRole("button", { name: "OK" }).click();
    await expect(trigger).toBeFocused();
    await trigger.press("Enter");
    await page.getByRole("menuitem", { name: "Archive (1)" }).press("Enter");
    const confirm = page.getByRole("button", { name: "Confirm archive" });
    await confirm.press("Enter");
    await expect(feedback).toContainText("Revision is stale");
    await feedback.getByRole("button", { name: "OK" }).click();
    await expect(confirm).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
});

test("report chapter tabs navigate inside the report and show score limits", async ({ page }) => {
    await reportFixture(page);
    await page.goto(reportPath);
    await page.getByRole("tab", { name: "Report", exact: true }).click();
    await expect(page.getByRole("heading", { name: "1. Conclusion" })).toBeVisible();
    await expectTabContentGap(page.locator(".vq-document [role=tablist]"), page.locator(".vq-doc-body"));
    const document = page.locator(".vq-document");
    await document.screenshot({ path: test.info().outputPath("report-chapters.png") });
    const chapters = document.getByRole("tab");
    const sections = document.getByRole("tabpanel");
    await expect(chapters).toHaveCount(9);
    await expect(sections).toHaveCount(9);
    const start = requirePresent(await document.boundingBox()).x;
    expect(requirePresent(await chapters.first().boundingBox()).x).toBeCloseTo(start, 0);
    expect(requirePresent(await document.getByRole("heading").first().boundingBox()).x).toBeCloseTo(start, 0);
    await chapters.first().focus();
    for (let i = 1; i < 9; i++) {
        await page.keyboard.press("ArrowRight");
        await expect(chapters.nth(i)).toBeFocused();
        await expect(chapters.nth(i - 1)).toHaveAttribute("aria-selected", "true");
        await page.keyboard.press("Enter");
        await expect(sections.nth(i).getByRole("heading")).toBeInViewport();
        await expect(chapters.nth(i)).toHaveAttribute("aria-selected", "true");
    }
    await page.keyboard.press("Home");
    await page.keyboard.press("Space");
    await expect(sections.first().getByRole("heading")).toBeInViewport();
    const trigger = document.getByRole("button", { name: "Report actions" });
    const tabs = requirePresent(await document.getByRole("tablist").boundingBox());
    const actions = requirePresent(await trigger.boundingBox());
    expect(actions.x).toBeGreaterThan(tabs.x + tabs.width);
    expect(actions.y + actions.height / 2).toBeCloseTo(tabs.y + tabs.height / 2, 0);
    await trigger.press("Enter");
    const menu = page.getByRole("menu", { name: "Report actions" });
    await expect(menu.getByRole("menuitem")).toHaveText(["Older", "Newer", "Print / Save PDF"]);
    await expect(menu.getByRole("menuitem", { name: "Older" })).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(document.getByText(/Total time from creation to closure Unknown/)).toBeVisible();
    const evidence = document.getByRole("table", { name: "Evidence", exact: true });
    await expect(evidence.getByRole("row")).toHaveCount(3);
    const failed = evidence.getByRole("row").filter({ hasText: "Retired" });
    const passed = evidence.getByRole("row").filter({ hasText: "Acknowledged" });
    await expect(failed).toContainText("Unknown");
    await expect(passed).toContainText("42 ms");
    await expect(failed.getByText("Failed").locator("..").locator("svg")).toHaveCSS("color", "rgb(217, 45, 32)");
    await expect(passed.getByText("Passed").locator("..").locator("svg")).toHaveCSS("color", "rgb(3, 152, 85)");
    await expect(document.getByRole("table", { name: "Scope", exact: true }).getByRole("row")).toHaveCount(3);
    const conclusion = document.locator(".vq-doc-conclusion");
    await expect(conclusion).toContainText("Unstable");
    await expect(conclusion).toContainText("Resolve failed");
    const status = requirePresent(await conclusion.getByText("Unstable").boundingBox());
    const advice = requirePresent(await conclusion.getByText(/Resolve failed/).boundingBox());
    expect(status.y).toBeCloseTo(advice.y, 0);
    const scope = document.getByRole("table", { name: "Scope", exact: true });
    await expect(scope.getByRole("link").first()).toHaveAttribute(
        "href",
        reportPath + `&caseExecutionId=${caseExecutionId}`,
    );
    await expect(passed.getByRole("link")).toHaveAttribute(
        "href",
        reportPath + `&caseExecutionId=${caseExecutionId}&attemptId=${retryId}`,
    );
    await expect(document.getByRole("img", { name: "Case outcomes" })).toHaveCSS("background-image", /^conic-gradient/);
    await expect(document.locator(".vq-doc-breakdown")).toContainText("100.00%");
    await expect(
        document.getByRole("listitem").filter({ hasText: "Unmapped requirements" }).locator("svg"),
    ).toBeVisible();
    await page.getByRole("tab", { name: "Confidence", exact: true }).click();
    await expect(page.getByRole("heading", { name: "4. Confidence" })).toBeInViewport();
    await expect(page.getByText(/79.99 \/ 100/)).toBeVisible();
    await page.getByRole("tab", { name: "Method", exact: true }).click();
    await expect(page.getByText(/VQ-1/)).toBeInViewport();
});

test("report actions use the selected revision and keep archive confirmation outside the menu", async ({ page }) => {
    await reportFixture(page, "zh");
    const defectId = "aaaa0000-1111-4444-8888-aaaaaaaaaaaa";
    let latest = 2;
    const writes: number[] = [];
    let archived = false;
    await page.route(`**${runPath}/archive`, (route) => {
        archived = true;
        return route.fulfill({ json: { accepted: true } });
    });
    await page.route(`**${runPath}/document*`, (route) => {
        const req = route.request();
        if (req.method() === "POST") {
            writes.push(req.postDataJSON().revision);
            latest++;
        }
        const revision = Number(new URL(req.url()).searchParams.get("revision") || latest);
        return route.fulfill({
            json: {
                revision,
                latest,
                manage: true,
                execute: true,
                repositoryBytes: 1048576,
                run: header.run,
                generatedAt: "2026-01-01T00:00:00Z",
                attempts: [],
                totals: {},
                defects: [{ id: defectId, title: "模拟缺陷", state: "OPEN", attempt: attemptId, plan: "ENVIRONMENT" }],
                analysis: { basis: "演示依据", suggestions: ["核对请求", "核对权限"] },
                confidence: {
                    algorithm: "VQ-1",
                    score: null,
                    availableWeight: 0,
                    axes: Array.from({ length: 6 }, () => ({ hits: 0, total: 0, weight: 0, value: null })),
                },
            },
        });
    });
    await page.goto(reportPath);
    await page.getByRole("tab", { name: "报告", exact: true }).click();
    const document = page.locator(".vq-document");
    const trigger = document.getByRole("button", { name: "报告操作" });
    const item = (name: string) => page.getByRole("menuitem", { name, exact: true });
    await expect(document.getByText("V2")).toBeVisible();
    await expect(document.getByRole("table", { name: "缺陷分析" })).toContainText("模拟缺陷");
    await expect(document.getByRole("table", { name: "修复方案" })).toContainText("核对引擎版本");
    await expect(document.getByText("核对请求")).toBeVisible();
    await expect(document.getByText("暂无执行结果")).toBeVisible();
    await expect(document.locator(".vq-doc-pie")).toHaveCount(0);
    const names = document.getByRole("columnheader", { name: "缺陷名称" });
    await expect(names).toHaveCount(2);
    const widths = await names.evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
    expect(widths[0]).toEqual(widths[1]);
    const links = document.getByRole("link", { name: "模拟缺陷" });
    await expect(links).toHaveCount(2);
    for (const link of await links.all()) {
        await expect(link).toHaveAttribute(
            "href",
            `/quality/test-defects?workspaceId=${workspace.id}&defectId=${defectId}`,
        );
    }
    for (const table of await document.getByRole("table").all()) {
        const backgrounds = await table
            .getByRole("columnheader")
            .evaluateAll((cells) => cells.map((cell) => getComputedStyle(cell).backgroundColor));
        expect(new Set(backgrounds).size).toBe(1);
    }
    await trigger.click();
    await expect(item("下一版")).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByRole("menu")).toContainText("1.00 MiB");
    await item("上一版").click();
    await expect(document.getByText("V1")).toBeVisible();
    await trigger.click();
    await expect(item("上一版")).toHaveAttribute("aria-disabled", "true");
    await item("下一版").click();
    await expect(document.getByText("V2")).toBeVisible();
    await trigger.click();
    await item("归档 (1)").click();
    await expect(page.getByRole("dialog", { name: "确认归档任务？" })).toBeVisible();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(archived).toBe(false);
    await trigger.click();
    await item("重新生成").click();
    await expect(document.getByText("V3")).toBeVisible();
    expect(writes).toEqual([2]);
    await page.emulateMedia({ media: "print" });
    await page.setViewportSize({ width: 704, height: 1026 });
    await expect(trigger).toBeHidden();
    const body = document.locator(".vq-doc-body");
    expect(await body.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(704);
    const printedId = body.locator("td[data-print-id]").first();
    expect(await printedId.evaluate((el) => getComputedStyle(el, "::after").content)).toContain(attemptId);
    await expect(document.getByRole("heading")).toHaveCount(9);
    await expect(document.locator(".vq-doc-body")).toHaveCSS("overflow", "visible");
});

test("report filter calendars keep the last week clickable within the dialog", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await reportFixture(page, "en", true, "OWNER");
    await page.goto("/reports");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const filter = page.getByRole("dialog", { name: "Filter reports" });
    for (const name of [/Select start date/, /Select end date/]) {
        const trigger = filter.getByRole("button", { name });
        await trigger.press("Enter");
        const calendar = filter.getByRole("dialog", { name });
        const last = calendar.locator(".react-aria-CalendarCell:not([data-outside-month])").last();
        await expect(last).toBeVisible();
        await expect
            .poll(() =>
                last.evaluate((cell) => {
                    const { x, y, width, height } = cell.getBoundingClientRect();
                    return cell.contains(document.elementFromPoint(x + width / 2, y + height / 2));
                }),
            )
            .toBe(true);
        await last.click();
        await expect(calendar).toBeHidden();
        await expect(trigger).toBeFocused();
        await expect(filter).toBeVisible();
    }
});

// Browser download events alone cannot distinguish the selected version from an error payload.
async function checkReportFile(page: Page, trigger: Locator, filename: string, expected: Buffer) {
    const [download] = await Promise.all([page.waitForEvent("download"), trigger.press("Enter")]);
    expect(download.suggestedFilename()).toBe(filename);
    expect(await download.failure()).toBeNull();
    const { buffer } = await import("node:stream/consumers");
    const actual = await buffer(await download.createReadStream());
    expect(actual.byteLength).toBe(expected.byteLength);
    expect(actual.equals(expected)).toBe(true);
}

test("report file drilldown retries a replaced execution input after digest rejection and restores focus", async ({
    page,
}) => {
    await reportFixture(page, "en", true, "OWNER");
    const original = crypto.randomUUID();
    const replacement = crypto.randomUUID();
    const other = crypto.randomUUID();
    const name = "run-input.txt";
    const bytes = Buffer.from("Recorded replacement\r\n执行输入 42\r\n", "utf8");
    const digest = Buffer.from(await crypto.subtle.digest("SHA-256", bytes));
    const selected = { name, versionId: replacement, sha256: digest.toString("hex"), sizeBytes: bytes.length };
    await page.route(`**${runPath}/step-files`, (route) =>
        route.fulfill({
            json: {
                files: {
                    [`step-files/${other}`]: { name, versionId: other, sha256: "a".repeat(64) },
                    [`step-files/${original}`]: selected,
                },
            },
        }),
    );
    await page.route(`**${runPath}/report/artifacts?*`, (route) => route.fulfill({ json: pageData([]) }));
    const reads: string[] = [];
    const path = `/api/v1/workspaces/${workspace.id}/attachment-library/${replacement}/content`;
    await page.context().route("**/attachment-library/*/content", (route) => {
        reads.push(new URL(route.request().url()).pathname);
        return route.fulfill({
            contentType: "text/plain",
            headers: {
                "Content-Digest": "sha-256=:" + digest.toString("base64") + ":",
                "Content-Disposition": 'attachment; filename="' + name + '"',
            },
            body: reads.length === 1 ? Buffer.from("Unverified replacement") : bytes,
        });
    });
    await page.goto(reportPath);
    const evidence = page.getByRole("tab", { name: "File evidence", exact: true });
    await evidence.click();
    const inputs = page.getByRole("table", { name: "Execution input files", exact: true });
    const row = inputs.getByRole("row").filter({ hasText: "Replaced for this run" });
    await expect(inputs.locator("tbody tr")).toHaveCount(2);
    await expect(inputs.locator("tbody tr").first()).toContainText("Default file");
    await expect(row).toContainText(selected.sha256);
    const version = row.getByText(replacement.slice(-12), { exact: true });
    await version.hover();
    await expect(page.getByRole("tooltip")).toHaveText(replacement);
    await expect(row).toContainText(original.slice(-12));
    const opener = row.getByRole("button", { name: "Attachment preview", exact: true });
    await opener.press("Enter");
    const dialog = page
        .getByRole("dialog")
        .filter({ has: page.getByRole("button", { name: "Download", exact: true }) });
    await expect(dialog.getByRole("alert")).toContainText("Cannot read attachment");
    await expect(dialog).not.toContainText("Unverified replacement");
    expect(reads).toEqual([path]);
    await dialog.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(dialog).toContainText("Recorded replacement");
    await expect(dialog).toContainText("执行输入 42");
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    const width = async () => requirePresent(await dialog.boundingBox()).width;
    const initial = await width();
    await dialog.getByRole("button", { name: "Maximize", exact: true }).click();
    await expect.poll(width).toBeGreaterThan(initial);
    await dialog.getByRole("button", { name: "Restore", exact: true }).click();
    await expect.poll(width).toBe(initial);
    // Direct attachment navigation bypasses Playwright's fetch routes. The Rust journey verifies those bytes.
    await expect(dialog.getByRole("button", { name: "Download", exact: true })).toBeEnabled();
    expect(reads).toEqual([path, path]);
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    await expect(evidence).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL(reportPath);
});

test("report file drilldown recovers a rejected log preview and downloads the complete untruncated bytes", async ({
    page,
}) => {
    await reportFixture(page, "en", true, "OWNER");
    const id = crypto.randomUUID();
    const limit = 256 * 1024;
    const start = "Attempt output\n".padEnd(limit - 1, "x");
    const bytes = Buffer.from(start + "界\nFinal output after the preview boundary\r\n", "utf8");
    const artifact = {
        id,
        attemptId,
        caseExecutionId,
        attemptNo: 1,
        kind: "LOG",
        state: "AVAILABLE",
        sizeBytes: bytes.length,
    };
    await page.route(`**${runPath}/step-files`, (route) => route.fulfill({ json: { files: {} } }));
    await page.route(`**${runPath}/report/artifacts?*`, (route) => route.fulfill({ json: pageData([artifact]) }));
    const reads: string[] = [];
    const path = `/api/v1/workspaces/${workspace.id}/attempts/${attemptId}/artifacts/${id}`;
    await page.route(`**/attempts/*/artifacts/${id}`, (route) => {
        reads.push(new URL(route.request().url()).pathname);
        if (reads.length === 1)
            return route.fulfill({ status: 503, json: { code: "BUSY", message: "Evidence store busy" } });
        if (reads.length === 3)
            return route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Download access denied" } });
        return route.fulfill({ contentType: "text/plain", body: bytes });
    });
    let downloads = 0;
    page.on("download", () => downloads++);
    await page.goto(reportPath);
    const evidence = page.getByRole("tab", { name: "File evidence", exact: true });
    await evidence.click();
    const table = page.getByRole("table", { name: "Run evidence", exact: true });
    const preview = table.getByRole("button", { name: "Preview Log", exact: true });
    const download = table.getByRole("button", { name: "Download Log", exact: true });
    const dialog = page.getByRole("dialog", { name: "Preview Log", exact: true });
    await preview.press("Enter");
    await expect(dialog.getByRole("alert")).toHaveText("Evidence store busy");
    await expect(dialog.locator("pre")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(preview).toBeFocused();
    await preview.click();
    await expect(dialog.getByText(/This preview shows the start of the file/)).toBeVisible();
    const head = await dialog.locator("pre").textContent();
    expect(head?.length).toBe(start.length);
    expect(head === start).toBe(true);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(preview).toBeFocused();
    await download.press("Enter");
    const denied = page.getByRole("dialog", { name: "Operation failed", exact: true });
    await expect(denied).toContainText("Download access denied");
    expect(downloads).toBe(0);
    await denied.getByRole("button", { name: "OK", exact: true }).click();
    await expect(download).toBeFocused();
    await checkReportFile(page, download, `evidence-${id}.log`, bytes);
    await acknowledgeOperation(page, "Evidence download started");
    await expect(download).toBeFocused();
    await expect(evidence).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL(reportPath);
    expect(reads).toEqual([path, path, path, path]);
    expect(downloads).toBe(1);
});

const previewSwitchTitle =
    "report file drilldown keeps the attempt drawer open when a pending preview closes and the next file opens";
test(previewSwitchTitle, async ({ page }) => {
    await reportFixture(page, "en", true, "OWNER");
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const context = page.context();
    const detailRead = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const served = Promise.withResolvers<void>();
    const reads: string[] = [];
    const retained = Buffer.from("Current attempt output\r\n新记录\n");
    await context.route(`**${runPath}/report/cases?*`, (route) =>
        route.fulfill({
            json: pageData([
                {
                    id: caseExecutionId,
                    state: "FINISHED",
                    outcome: "FAILED",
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
            ]),
        }),
    );
    await context.route(`**/attempts/${attemptId}/artifacts?*`, (route) =>
        route.fulfill({
            json: pageData(
                [first, second].map((id, i) => ({
                    id,
                    attemptId,
                    kind: "LOG",
                    state: "AVAILABLE",
                    filename: i ? "current.log" : "previous.log",
                    sizeBytes: retained.length,
                })),
            ),
        }),
    );
    for (const id of [first, second]) {
        await context.route(`**/attempts/*/artifacts/${id}`, async (route) => {
            reads.push(new URL(route.request().url()).pathname);
            if (id === first) {
                detailRead.resolve();
                await release.promise;
                try {
                    await route.fulfill({ contentType: "text/plain", body: "Late output from a closed preview" });
                } finally {
                    served.resolve();
                }
            } else {
                await route.fulfill({ contentType: "text/plain", body: retained });
            }
        });
    }
    await page.goto(reportPath);
    const attempts = page.getByRole("tab", { name: "Execution attempts", exact: true });
    await attempts.click();
    const launch = page.getByRole("link", { name: "Attempt 1 Failed", exact: true });
    const [detail] = await Promise.all([page.waitForEvent("popup"), launch.click()]);
    try {
        const evidence = detail.getByRole("button", { name: "Evidence", exact: true });
        await evidence.press("Enter");
        const drawer = detail.getByRole("dialog", { name: "Evidence", exact: true });
        const rows = drawer.getByRole("table", { name: "Evidence", exact: true });
        const row = (filename: string) => rows.getByRole("row").filter({ hasText: filename });
        const preview = (filename: string) => row(filename).getByRole("button", { name: "Preview Log", exact: true });
        const log = detail.getByRole("dialog", { name: "Preview Log", exact: true });
        await preview("previous.log").press("Enter");
        await detailRead.promise;
        await expect(log.locator(".vq-spinner")).toBeVisible();
        await detail.keyboard.press("Escape");
        await expect(log).toBeHidden();
        await expect(drawer).toBeVisible();
        await expect(preview("previous.log")).toBeFocused();
        await preview("current.log").click();
        await expect(log.locator("pre")).toContainText("Current attempt output");
        release.resolve();
        await served.promise;
        await expect(log.locator("pre")).toContainText("新记录");
        await expect(log).not.toContainText("Late output");
        await log.getByRole("button", { name: "Close", exact: true }).click();
        await expect(preview("current.log")).toBeFocused();
        const download = row("current.log").getByRole("button", { name: "Download Log", exact: true });
        await checkReportFile(detail, download, `evidence-${second}.log`, retained);
        await acknowledgeOperation(detail, "Evidence download started");
        await expect(download).toBeFocused();
        await drawer.getByRole("button", { name: "Close", exact: true }).press("Enter");
        await expect(drawer).toBeHidden();
        await expect(evidence).toBeFocused();
        expect(reads).toEqual(
            [first, second, second].map(
                (id) => `/api/v1/workspaces/${workspace.id}/attempts/${attemptId}/artifacts/${id}`,
            ),
        );
    } finally {
        release.resolve();
        await detail.close();
    }
    await expect(page).toHaveURL(reportPath);
    await expect(attempts).toHaveAttribute("aria-selected", "true");
    await expect(launch).toBeVisible();
});

function fileReportDocument(revision: number, archive?: string) {
    return {
        revision,
        latest: revision,
        manage: !!archive,
        execute: !archive,
        repositoryBytes: archive === "ARCHIVED" ? 0 : 1048576,
        run: header.run,
        generatedAt: "2026-01-01T00:00:00Z",
        attempts: [],
        totals: {},
        defects: [],
        archive: archive && { state: archive, actor: "Archive operator", at: "2026-01-01T01:00:00Z" },
        confidence: {
            algorithm: "VQ-1",
            score: null,
            availableWeight: 0,
            axes: Array.from({ length: 6 }, () => ({ hits: 0, total: 0, weight: 0, value: null })),
        },
    };
}

test("report file drilldown retries failed archive confirmation and follows cleanup to the archived report", async ({
    page,
}) => {
    // A live archive refreshes every four seconds. Keep the menu open across both server transitions.
    test.setTimeout(60000);
    await reportFixture(page, "en", true, "OWNER");
    const writes: unknown[] = [];
    const reads = new Set<string>();
    let state = "FAILED";
    await page.route(`**${runPath}/document`, (route) => {
        expect(route.request().method()).toBe("GET");
        reads.add(state);
        return route.fulfill({ json: fileReportDocument(1, state) });
    });
    await page.route(`**${runPath}/archive`, (route) => {
        expect(route.request().method()).toBe("POST");
        writes.push(route.request().postDataJSON());
        if (writes.length === 1)
            return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Archive still locked" } });
        state = "QUEUED";
        return route.fulfill({ json: { accepted: true } });
    });
    await page.goto(reportPath);
    const actions = page.getByRole("button", { name: "Report actions", exact: true });
    const menu = page.getByRole("menu", { name: "Report actions" });
    const archive = menu.getByRole("menuitem", { name: "Archive (1)", exact: true });
    await actions.press("Enter");
    await expect(menu).toContainText("Archive failed");
    await expect(menu).toContainText("Archive operator");
    await archive.press("Enter");
    const confirmation = page.getByRole("dialog", { name: "Archive runs?", exact: true });
    const submit = confirmation.getByRole("button", { name: "Confirm archive", exact: true });
    await submit.press("Enter");
    const failure = page.getByRole("dialog", { name: "Operation failed", exact: true });
    await expect(failure).toContainText("Archive still locked");
    await failure.getByRole("button", { name: "OK", exact: true }).click();
    await expect(submit).toBeFocused();
    expect(writes).toEqual([{ confirm: true }]);
    await submit.press("Enter");
    await acknowledgeOperation(page, "Archive requested");
    await expect(confirmation).toBeHidden();
    await expect(actions).toBeFocused();
    await actions.press("Enter");
    await expect(menu).toContainText("Queued");
    await expect(archive).toHaveCount(0);
    state = "CLEANING";
    await expect(menu).toContainText("Cleaning up", { timeout: 12000 });
    await expect(archive).toHaveCount(0);
    state = "ARCHIVED";
    await expect(menu).toContainText("Archived", { timeout: 12000 });
    await page.keyboard.press("Escape");
    await expect(actions).toBeFocused();
    await page.reload();
    await actions.press("Enter");
    await expect(menu).toContainText("Archived");
    await expect(archive).toHaveCount(0);
    expect([...reads]).toEqual(["FAILED", "QUEUED", "CLEANING", "ARCHIVED"]);
    expect(writes).toEqual([{ confirm: true }, { confirm: true }]);
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(reportPath);
});

const evidenceDownloadTitle =
    "report file drilldown downloads named evidence from its attachment preview and returns through both dialogs";
test(evidenceDownloadTitle, async ({ page }) => {
    await reportFixture(page, "en", true, "OWNER");
    const id = crypto.randomUUID();
    const bytes = Buffer.from("Run-scoped file\r\nDownloaded evidence 取证\n", "utf8");
    const artifact = {
        id,
        attemptId,
        caseExecutionId,
        attemptNo: 1,
        kind: "DOWNLOAD",
        state: "AVAILABLE",
        filename: "output.txt",
        sizeBytes: bytes.length,
    };
    await page.route(`**${runPath}/step-files`, (route) => route.fulfill({ json: { files: {} } }));
    await page.route(`**${runPath}/report/artifacts?*`, (route) => route.fulfill({ json: pageData([artifact]) }));
    const path = `/api/v1/workspaces/${workspace.id}/attempts/${attemptId}/artifacts/${id}`;
    const urls: string[] = [];
    await page.route(`**/attempts/*/artifacts/${id}`, (route) => {
        urls.push(new URL(route.request().url()).pathname);
        if (urls.length === 2)
            return route.fulfill({ status: 503, json: { code: "BUSY", message: "Retry this file" } });
        return route.fulfill({ contentType: "text/plain", body: bytes });
    });
    let downloads = 0;
    page.on("download", () => downloads++);
    await page.goto(reportPath);
    const evidence = page.getByRole("tab", { name: "File evidence", exact: true });
    await evidence.click();
    const row = page
        .getByRole("table", { name: "Run evidence", exact: true })
        .getByRole("row")
        .filter({ hasText: artifact.filename });
    const opener = row.getByRole("button", { name: "Preview Downloaded file", exact: true });
    await opener.press("Enter");
    const dialog = page
        .getByRole("dialog")
        .filter({ has: page.getByRole("button", { name: "Download", exact: true }) });
    await expect(dialog).toContainText("Run-scoped file");
    const download = dialog.getByRole("button", { name: "Download", exact: true });
    await download.press("Enter");
    await acknowledgeOperation(page, "Retry this file", "failed");
    await expect(download).toBeFocused();
    await expect(dialog).toContainText("Downloaded evidence 取证");
    expect(downloads).toBe(0);
    await checkReportFile(page, download, `evidence-${id}.bin`, bytes);
    await acknowledgeOperation(page, "Evidence download started");
    await expect(download).toBeFocused();
    await dialog.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    await expect(evidence).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL(reportPath);
    expect(downloads).toBe(1);
    expect(urls).toEqual([path, path, path]);
});

test("report file drilldown recovers a document read, generates the first revision and invokes print", async ({
    page,
}) => {
    await reportFixture(page, "en", true, "OWNER", true);
    let available = false;
    const writes: unknown[] = [];
    await page.route(`**${runPath}/document`, (route) => {
        if (!available)
            return route.fulfill({
                status: 503,
                json: { code: "BUSY", message: "Report snapshot unavailable", requestId: runId },
            });
        if (route.request().method() === "POST") writes.push(route.request().postDataJSON());
        return route.fulfill({ json: fileReportDocument(writes.length) });
    });
    await page.goto(reportPath);
    const error = page.getByRole("alert").filter({ hasText: "Report snapshot unavailable" });
    await expect(error).toBeVisible();
    available = true;
    await error.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    const document = page.locator(".vq-document");
    const sections = document.getByRole("tablist", { name: "Report sections", exact: true });
    await expect(document).toContainText("Reports are available after execution and evidence collection");
    await expect(sections).toHaveCount(0);
    const actions = document.getByRole("button", { name: "Report actions", exact: true });
    const menu = page.getByRole("menu", { name: "Report actions" });
    await actions.press("Enter");
    await expect(menu.getByRole("menuitem")).toHaveText(["Generate report"]);
    await menu.getByRole("menuitem", { name: "Generate report" }).press("Enter");
    await expect(sections.getByRole("tab")).toHaveCount(9);
    await expect(actions).toBeEnabled();
    await expect(document.getByText(/V1 · Generated/)).toBeVisible();
    expect(writes).toEqual([{ revision: 0 }]);
    await actions.click();
    await expect(menu.getByRole("menuitem", { name: "Regenerate" })).toBeEnabled();
    for (const name of ["Older", "Newer"])
        await expect(menu.getByRole("menuitem", { name })).toHaveAttribute("aria-disabled", "true");
    await page.evaluate(() =>
        window.addEventListener("beforeprint", () => performance.mark("report-print-start"), { once: true }),
    );
    await menu.getByRole("menuitem", { name: "Print / Save PDF", exact: true }).press("Enter");
    await expect(menu).toBeHidden();
    await expect.poll(() => page.evaluate(() => performance.getEntriesByName("report-print-start").length)).toBe(1);
    const pdf = await page.pdf({ format: "A4", printBackground: true });
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.subarray(-16).toString()).toContain("%%EOF");
    await expect(page).toHaveURL(reportPath);
    await expect(actions).toBeVisible();
    expect(writes).toHaveLength(1);
});

for (const language of ["zh", "en"] as const) {
    for (const scope of ["run", "attempt"] as const) {
        test(`${scope} file evidence drops stale pagination after a failed refresh in ${language}`, async ({
            page,
        }) => {
            const zh = language === "zh";
            const attempt = scope === "attempt";
            await reportFixture(page, language);
            await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), zh ? "dark" : "light");
            const requests: string[] = [];
            let unavailable = false;
            let total = 21;
            await page.route(
                attempt ? `**/attempts/${attemptId}/artifacts?*` : `**${runPath}/report/artifacts?*`,
                (route) => {
                    const url = new URL(route.request().url());
                    requests.push(url.search);
                    if (unavailable)
                        return route.fulfill({
                            status: 503,
                            json: { code: "UNAVAILABLE", message: "Refresh unavailable" },
                        });
                    const page = Number(url.searchParams.get("page"));
                    const size = Number(url.searchParams.get("size"));
                    const offset = (page - 1) * size;
                    const items = Array.from({ length: Math.min(size, total - offset) }, (_, index) => ({
                        id: `evidence-${offset + index + 1}`,
                        filename: `log-${offset + index + 1}.txt`,
                        attemptId,
                        caseExecutionId,
                        attemptNo: 1,
                        kind: "LOG",
                        state: "AVAILABLE",
                        sizeBytes: 128,
                    }));
                    return route.fulfill({ json: { items, page, size, total, totalPages: Math.ceil(total / size) } });
                },
            );
            await page.goto(attempt ? `${reportPath}&caseExecutionId=${caseExecutionId}` : reportPath);
            const evidence = zh ? "证据" : "Evidence";
            const trigger = attempt
                ? page.getByRole("button", { name: evidence, exact: true })
                : page.getByRole("tab", { name: zh ? "文件证据" : "File evidence", exact: true });
            await trigger.press("Enter");
            const table = page.getByRole("table", {
                name: attempt ? evidence : zh ? "运行证据" : "Run evidence",
                exact: true,
            });
            const controls = page.locator(".vq-data-table").filter({ has: table });
            const count = controls.locator(".vq-data-table-count");
            const pages = controls.locator(".vq-page");
            await expect(pages).toHaveText(["1", "2", "3"]);
            await expect(page.locator("html")).toHaveAttribute("data-theme", zh ? "dark" : "light");
            await pages.nth(1).press("Enter");
            await expect(table.getByText("log-20.txt", { exact: true })).toBeVisible();
            await expect(count).toContainText("21");
            const query = requests.at(-1);
            expect(query).toContain("page=2");
            unavailable = true;
            await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
            const alert = table.getByRole("alert");
            await expect(alert).toContainText("Refresh unavailable");
            await expect(table.getByRole("cell")).toHaveCount(1);
            await expect(table.getByRole("cell")).toHaveAttribute("colspan", attempt ? "6" : "8");
            expect(await table.locator("tbody tr").evaluate((row) => row.getBoundingClientRect().height)).toBeCloseTo(
                48,
                0,
            );
            await expect(count).toContainText(zh ? "共 0 条" : "of 0 entries");
            if (attempt) await expect(count.locator("[aria-hidden]")).toHaveText("0 / 0");
            await expect(pages).toHaveText(["1"]);
            await expect(pages).toHaveAttribute("aria-current", "page");
            await expect(controls.locator(".vq-pagination button:not(.vq-page):enabled")).toHaveCount(0);
            expect(requests.at(-1)).toBe(query);
            unavailable = false;
            total = 12;
            await alert.getByRole("button", { name: zh ? "重试" : "Retry" }).press("Enter");
            await expect(table.getByText("log-12.txt", { exact: true })).toBeVisible();
            await expect(table.getByText("log-20.txt", { exact: true })).toHaveCount(0);
            await expect(count).toContainText(zh ? "共 12 条" : "of 12 entries");
            if (attempt) await expect(count.locator("[aria-hidden]")).toHaveText("11–12 / 12");
            await expect(pages).toHaveText(["1", "2"]);
            await expect(pages.nth(1)).toHaveAttribute("aria-current", "page");
            await expect(controls.getByRole("button", { name: zh ? "筛选" : "Filter", exact: true })).toBeFocused();
            expect(requests.at(-1)).toBe(query);
        });
    }

    test(`file evidence retries stay inside the run and attempt tables in ${language}`, async ({ page }) => {
        const zh = language === "zh";
        await reportFixture(page, language);
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), zh ? "dark" : "light");
        for (const attempt of [false, true]) {
            const requests: string[] = [];
            await page.route(
                attempt ? `**/attempts/${attemptId}/artifacts?*` : `**${runPath}/report/artifacts?*`,
                (route) => {
                    requests.push(route.request().url());
                    if (requests.length === 1)
                        return route.fulfill({
                            status: 503,
                            json: { code: "UNAVAILABLE", message: "Evidence unavailable" },
                        });
                    return route.fulfill({ json: pageData([]) });
                },
            );
            await page.goto(attempt ? `${reportPath}&caseExecutionId=${caseExecutionId}` : reportPath);
            const evidence = zh ? "证据" : "Evidence";
            const trigger = attempt
                ? page.getByRole("button", { name: evidence, exact: true })
                : page.getByRole("tab", { name: zh ? "文件证据" : "File evidence", exact: true });
            await trigger.press("Enter");
            const table = page.getByRole("table", {
                name: attempt ? evidence : zh ? "运行证据" : "Run evidence",
                exact: true,
            });
            const controls = page.locator(".vq-data-table").filter({ has: table });
            const alert = table.getByRole("alert");
            await expect(alert).toContainText("UNAVAILABLE");
            await expect(table.getByRole("cell")).toHaveAttribute("colspan", attempt ? "6" : "8");
            const geometry = await alert.evaluate((element) => {
                const viewport = element.closest(".table-scroll");
                const row = element.closest("tr");
                if (!viewport || !row) throw new Error("Missing file table viewport");
                const start = element.querySelector("span")?.getBoundingClientRect();
                const end = element.querySelector("button")?.getBoundingClientRect();
                if (!start || !end) throw new Error("Missing error message or retry action");
                return {
                    height: row.getBoundingClientRect().height,
                    start: start.left - viewport.getBoundingClientRect().left,
                    end: viewport.getBoundingClientRect().right - end.right,
                };
            });
            expect(geometry.height).toBeCloseTo(48, 0);
            expect(Math.abs(geometry.start - geometry.end)).toBeLessThanOrEqual(2);
            await alert.getByRole("button", { name: zh ? "重试" : "Retry" }).press("Enter");
            await expect(table.getByRole("cell")).toHaveText(zh ? "暂无数据" : "No data");
            await expect(controls.getByRole("button", { name: zh ? "筛选" : "Filter", exact: true })).toBeFocused();
            await expect(alert).toHaveCount(0);
            expect(requests).toEqual([requests[0], requests[0]]);
            if (attempt) {
                await page.keyboard.press("Escape");
                await expect(trigger).toBeFocused();
            }
        }
    });
}

test("run history drops stale page totals on failure and preserves an empty successful page", async ({ page }) => {
    await consoleFixture(page);
    const queries: string[] = [];
    let unavailable = false;
    let total = 12;
    await page.route(`**/api/v1/workspaces/${workspace.id}/runs?*`, (route) => {
        const url = new URL(route.request().url());
        queries.push(url.search);
        if (unavailable) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Read failed" } });
        const current = Number(url.searchParams.get("page"));
        const size = Number(url.searchParams.get("size"));
        const offset = (current - 1) * size;
        const items = Array.from({ length: Math.max(0, Math.min(total - offset, size)) }, (_, i) => ({
            ...header.run,
            id: `44444444-4444-4444-8444-${String(offset + i + 1).padStart(12, "0")}`,
            createdAt: "2026-12-01T03:45:00Z",
        }));
        return route.fulfill({ json: { items, page: current, size, total, totalPages: Math.ceil(total / size) } });
    });
    await page.goto(`/reports?workspaceId=${workspace.id}`);
    const table = page.getByRole("table", { name: "Run history" });
    const area = page.locator(".vq-data-table").filter({ has: table });
    const count = area.locator(".vq-data-table-count");
    const pages = area.locator(".vq-page");
    await pages.nth(1).press("Enter");
    await expect(count).toHaveText("Showing 11 to 12 of 12 entries");
    const query = queries.at(-1);
    expect(query).toContain("page=2");
    unavailable = true;
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    const retry = page.getByRole("button", { name: "Reload report and history", exact: true });
    await expect(retry).toBeVisible();
    await expect(table.getByRole("cell")).toHaveAttribute("colspan", "7");
    await expect(table.getByRole("cell").getByRole("button")).toBeVisible();
    await expect(table.getByRole("checkbox", { name: /^Select run / })).toHaveCount(0);
    await expect(count).toHaveText("Showing 0 to 0 of 0 entries");
    await expect(pages).toHaveText(["1"]);
    await expect(pages).toHaveAttribute("aria-current", "page");
    unavailable = false;
    total = 9;
    await retry.press("Enter");
    await expect(retry).toHaveCount(0);
    await expect(count).toHaveText("Showing 0 to 0 of 9 entries");
    await expect(area.getByRole("searchbox")).toBeFocused();
    expect(queries.at(-1)).toBe(query);
    await pages.first().press("Enter");
    await expect(count).toHaveText("Showing 1 to 9 of 9 entries");
});

for (const language of ["en", "zh"]) {
    test(`read-only report retries retain context and chart labels fit in ${language}`, async ({ page }) => {
        await reportFixture(page, language);
        const zh = language === "zh",
            theme = zh ? "dark" : "light";
        await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), theme);
        const reads = new Map<string, string[]>();
        const writes: string[] = [];
        await page.route(`**${runPath}/**`, (route) => {
            const request = route.request(),
                url = new URL(request.url());
            if (request.method() !== "GET") writes.push(url.pathname);
            const path = url.pathname.slice(runPath.length + 1);
            if (!["document", "step-files", "system-logs"].includes(path)) return route.fallback();
            const urls = reads.get(path) ?? [];
            urls.push(request.url());
            reads.set(path, urls);
            if (urls.length === 1)
                return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Read interrupted" } });
            if (path === "step-files")
                return route.fulfill({
                    json: {
                        files: {
                            [`step-files/${retryId}`]: {
                                versionId: retryId,
                                name: "input.txt",
                                sha256: "7".repeat(64),
                            },
                        },
                    },
                });
            return route.fallback();
        });
        await page.goto(reportPath);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const tabs = page.getByRole("tablist", { name: zh ? "诊断与日志" : "Diagnostics and logs" });
        for (const [path, name] of [
            ["document", zh ? "报告" : "Report"],
            ["step-files", zh ? "文件证据" : "File evidence"],
            ["system-logs", zh ? "系统日志" : "System logs"],
        ] as const) {
            await tabs.getByRole("tab", { name, exact: true }).press("Enter");
            const panel = page.getByRole("tabpanel", { name, exact: true });
            const retry = panel.getByRole("alert").getByRole("button", { name: zh ? "重试" : "Retry" });
            await expect(retry).toBeVisible();
            if (path !== "document") {
                const table = panel.getByRole("table", {
                    name: path === "system-logs" ? name : zh ? "执行输入文件" : "Execution input files",
                    exact: true,
                });
                await expect
                    .soft(table.locator("thead th"))
                    .toHaveCount(path === "system-logs" ? 6 : 5, { timeout: 1000 });
                await expect
                    .soft(table.locator("tbody td"))
                    .toHaveAttribute("colspan", path === "system-logs" ? "6" : "5", { timeout: 1000 });
            }
            await retry.press("Enter");
            await expect(retry).toBeHidden();
            if (path === "document") {
                const radar = panel.locator(".vq-doc-radar > svg");
                await expect(radar.locator("text")).toHaveCount(6);
                expect
                    .soft(
                        await radar.evaluate((svg) => {
                            const box = svg.getBoundingClientRect();
                            return [...svg.querySelectorAll("text")].every((label) => {
                                const rect = label.getBoundingClientRect();
                                return (
                                    rect.left >= box.left &&
                                    rect.right <= box.right &&
                                    rect.top >= box.top &&
                                    rect.bottom <= box.bottom
                                );
                            });
                        }),
                    )
                    .toBe(true);
            } else if (path === "step-files") {
                await expect(panel.getByText("input.txt", { exact: true })).toBeVisible();
            } else {
                await expect(panel.getByRole("table", { name, exact: true })).toBeVisible();
                await expect(panel.getByRole("button", { name: zh ? "重新采集" : "Recollect" })).toHaveCount(0);
            }
            await expect
                .soft(path === "system-logs" ? panel.getByRole("searchbox") : panel)
                .toBeFocused({ timeout: 1500 });
            const urls = reads.get(path);
            expect(urls).toHaveLength(2);
            expect(urls?.[1]).toBe(urls?.[0]);
        }
        expect(writes).toEqual([]);
    });
}

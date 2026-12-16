import { currentSession, installation } from "../support/control-session";
import { consoleFixture } from "../support/mock-console";
import { origin as testOrigin } from "../support/editor-fixture";
import {
    chooseLanguage,
    chooseWorkspace,
    openWorkspaceMenu,
    profileButton,
    workspaceOption,
    workspacePicker,
} from "../support/console-controls";
import { test } from "../support/editor-fixture";
import { expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import type { PlatformComponents } from "@veriq/contracts";
test("reports show real Workspace history and clear scope on switch", async ({ page }) => {
    const state = await installation(await page.request.get("/api/v1/setup"));
    if (!state.initialized)
        expect(
            (
                await page.request.post("/api/v1/setup", {
                    headers: {
                        Origin: testOrigin,
                        "X-CSRF-Token": state.csrfToken,
                    },
                    data: {
                        installationSecret: "browser-operator-secret",
                        email: "browser-admin@example.com",
                        displayName: "Browser Administrator",
                        password: "Browser password 123!",
                    },
                })
            ).status(),
        ).toBe(201);
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toBeVisible();
    const session = await currentSession(page.request);
    const headers = {
        Origin: testOrigin,
        "X-CSRF-Token": session.csrfToken,
    };
    const key = randomUUID();
    const a = await page.request.post("/api/v1/workspaces", {
        headers,
        data: { key: `reports-a-${key}`, name: "Reports A" },
    });
    const b = await page.request.post("/api/v1/workspaces", {
        headers,
        data: { key: `reports-b-${key}`, name: "Reports B" },
    });
    expect(a.status()).toBe(201);
    expect(b.status()).toBe(201);
    // Start navigation in the same event turn and hand focus to the top bar, verifying that navigation commit
    // does not interrupt the employee's already-started next action.
    await page.getByRole("link", { name: "Reports", exact: true }).evaluate((link: HTMLAnchorElement) => {
        link.click();
        link.ownerDocument.querySelector<HTMLButtonElement>(".vq-sidebar-footer button.vq-user-trigger")?.focus();
    });
    await expect(
        page.getByRole("navigation", { name: "Breadcrumb" }).getByText("Reports", { exact: true }),
    ).toBeVisible();
    await expect(profileButton(page)).toBeFocused();
    await chooseLanguage(page, "en");
    await chooseWorkspace(page, (await a.json()).data.id);
    await expect(page.getByText("No runs in this Workspace", { exact: true })).toBeVisible();
    await chooseWorkspace(page, (await b.json()).data.id);
    await expect(page.getByText("No runs in this Workspace", { exact: true })).toBeVisible();
    await expect(page.getByText("Select a run to inspect its report.", { exact: true })).toHaveCount(0);
});

/**
 * The workspace selection regression creates only real account spaces and reads real server pagination,
 * constructing no Run, Attempt, or report data; it therefore covers URL and manual selection but cannot
 * replace subscription and history acceptance produced by the managed engine.
 */
async function reportSession(page: Page) {
    const setup = await installation(await page.request.get("/api/v1/setup"));
    if (!setup.initialized) {
        const response = await page.request.post("/api/v1/setup", {
            headers: { Origin: testOrigin, "X-CSRF-Token": setup.csrfToken },
            data: {
                installationSecret: "browser-operator-secret",
                email: "browser-admin@example.com",
                displayName: "Browser Administrator",
                password: "Browser password 123!",
            },
        });
        expect(response.status()).toBe(201);
    }
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toBeVisible();
    const session = await currentSession(page.request);
    return { Origin: testOrigin, "X-CSRF-Token": session.csrfToken };
}

test("reports discover URL workspace on a later genuine page and retain manual choice", async ({ page }) => {
    test.setTimeout(240_000);
    const headers = await reportSession(page);
    type WorkspacePage = PlatformComponents["schemas"]["WorkspaceDTOPageEnvelope"]["data"];
    const readDirectory = async (pageNumber: number): Promise<WorkspacePage> => {
        const response = await page.request.get("/api/v1/workspaces", { params: { page: pageNumber, size: 100 } });
        expect(response.status()).toBe(200);
        return (await response.json()).data;
    };
    const existing = await readDirectory(1);
    for (let index = existing.total; index <= 100; index += 1) {
        const response = await page.request.post("/api/v1/workspaces", {
            headers,
            data: { key: `reports-page-${randomUUID()}`, name: `Report pagination ${index}` },
        });
        expect(response.status()).toBe(201);
    }
    const first = await readDirectory(1);
    if (first.totalPages < 2 || !first.items.length) throw new Error("Expected genuine workspace pagination");
    const second = await readDirectory(2);
    const target = second.items[0];
    const fallback = first.items[0];
    if (!target || !fallback) throw new Error("Expected two populated workspace pages");
    const selector = workspacePicker(page);
    // Opening the specified Run from the conversation requires directly verifying the second page's workspace;
    // an unknown Run is still rejected by the real report API and must not fall back to another workspace.
    const missingRun = randomUUID();
    const runPath = `/workspaces/${target.id}/runs/${missingRun}`;
    const lookup = page.waitForResponse(
        (response) =>
            response.url().endsWith(runPath + "/report/header") || response.url().endsWith(runPath + "/events/stream"),
    );
    await page.goto(`/reports?workspaceId=${target.id}&runId=${missingRun}`);
    await expect(selector).toHaveAttribute("data-workspace-id", target.id);
    expect((await lookup).status()).toBe(404);
    await page.goto(`/reports?workspaceId=${target.id}`);
    await expect(selector).toHaveAttribute("data-workspace-id", target.id);
    await chooseWorkspace(page, fallback.id);
    const menu = await openWorkspaceMenu(page);
    const option = workspaceOption(page, target.id).and(menu.getByRole("option"));
    await expect(option).toHaveCount(0);
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    await option.click();
    await expect(selector).toHaveAttribute("data-workspace-id", target.id);
    await chooseWorkspace(page, fallback.id);
    await chooseLanguage(page, "en");
    await expect(
        page.getByRole("navigation", { name: "Breadcrumb" }).getByText("Reports", { exact: true }),
    ).toBeVisible();
    await expect(selector).toHaveAttribute("data-workspace-id", fallback.id);
    // The same real list also covers first-screen visible targets and missing targets, and page navigation
    // creates a selection lifecycle; do not assume creation order is server order, as all targets and fallback
    // items come from the API page just read.
    await page.goto(`/reports?workspaceId=${fallback.id}`);
    await expect(selector).toHaveAttribute("data-workspace-id", fallback.id);
    const other = first.items.find((item) => item.id !== fallback.id);
    if (!other) throw new Error("Expected a manual alternative workspace");
    await chooseWorkspace(page, other.id);
    await chooseLanguage(page, "zh");
    const localizedSelector = workspacePicker(page);
    await expect(localizedSelector).toHaveAttribute("data-workspace-id", other.id);
    await page.goto(`/reports?workspaceId=${randomUUID()}`);
    await expect(localizedSelector).toHaveAttribute("data-workspace-id", "");
});

for (const initialResponse of ["stale report", "authentication error"]) {
    test(`a delayed ${initialResponse} cannot replace the live terminal report or its evidence`, async ({ page }) => {
        const headers = await reportSession(page);
        const created = await page.request.post("/api/v1/workspaces", {
            headers,
            data: { key: `reports-${randomUUID()}`, name: "Report subscription ordering" },
        });
        expect(created.status(), await created.text()).toBe(201);
        const ws = (await created.json()).data.id;
        const runId = randomUUID();
        const attemptId = randomUUID();
        const gate = { passed: true, reasons: [] };
        const createdAt = "2026-01-01T00:00:00Z";
        const run = { id: runId, workspaceId: ws, source: "CONNECTED_LOCAL", snapshotHash: "0".repeat(64), createdAt };
        const attempt = {
            id: attemptId,
            attemptNo: 1,
            runtimeId: null,
            phase: "FINISHED",
            outcome: "PASSED",
            createdAt,
            activatedAt: null,
            finishedAt: createdAt,
            lastSequence: 0,
            facts: {},
            provenance: {},
            gateAtExecution: gate,
            gateNow: gate,
            compensations: [],
        };
        const report = {
            run: { ...run, state: "FINISHED", outcome: "PASSED" },
            cases: [
                {
                    id: randomUUID(),
                    caseVersionId: randomUUID(),
                    state: "FINISHED",
                    outcome: "PASSED",
                    provenance: {},
                    attempts: [attempt],
                },
            ],
            gateAtExecution: gate,
            gateNow: gate,
            statistics: { caseCount: 1, firstPassCount: 1, retryPassCount: 0, infrastructureErrorCount: 0 },
        };
        const { cases, ...summary } = report;
        const header = { ...summary, finishedCaseCount: cases.length };
        const root = `**/api/v1/workspaces/${ws}`;
        const path = `${root}/runs/${runId}`;
        const envelope = (data: unknown) => ({ json: { data, requestId: randomUUID() } });
        const delayed = Promise.withResolvers<void>();
        const firstRead = Promise.withResolvers<void>();
        const completed = Promise.withResolvers<void>();
        let requests = 0;
        let revoked = false;
        await page.context().route(`${path}/report/header`, async (route) => {
            if (revoked)
                return route.fulfill({
                    status: 403,
                    json: { code: "WORKSPACE_FORBIDDEN", message: "Workspace access revoked" },
                });
            const running = { ...header, run: { ...run, state: "RUNNING" }, finishedCaseCount: 0 };
            if (++requests === 1) {
                firstRead.resolve();
                await delayed.promise;
                try {
                    if (initialResponse === "stale report") await route.fulfill(envelope(running));
                    else
                        await route.fulfill({
                            status: 401,
                            json: {
                                code: "AUTHENTICATION_REQUIRED",
                                message: "Please sign in",
                                requestId: randomUUID(),
                            },
                        });
                } finally {
                    completed.resolve();
                }
                return;
            }
            return route.fulfill(envelope(requests === 2 ? running : header));
        });
        await page
            .context()
            .route(path + "/report/cases?*", (route) =>
                route.fulfill(envelope({ items: report.cases, page: 1, size: 25, total: 1, totalPages: 1 })),
            );
        let streamRequests = 0;
        await page.route(`${path}/events/stream`, (route) => {
            expect(route.request().postDataJSON()).toEqual({ projection: "header" });
            streamRequests++;
            if (streamRequests === 1) return route.abort("connectionreset");
            if (streamRequests === 2)
                return route.fulfill({ status: 503, contentType: "text/plain", body: "Gateway unavailable" });
            const body = `event: header\ndata: ${JSON.stringify(header)}\n\n`;
            return route.fulfill({ contentType: "text/event-stream", body });
        });
        await page
            .context()
            .route(`${path}/attempts/${attemptId}/display`, (route) =>
                route.fulfill(envelope({ display: null, metadataStatus: "ABSENT", environment: {} })),
            );
        await page
            .context()
            .route(`${root}/attempts/${attemptId}/history*`, (route) =>
                route.fulfill(envelope({ items: [], nextSequence: 0, hasMore: false })),
            );
        await page.context().route(`${root}/attempts/${attemptId}/artifacts?*`, (route) =>
            route.fulfill(
                envelope({
                    page: 1,
                    size: 25,
                    total: 1,
                    totalPages: 1,
                    items: [
                        {
                            id: randomUUID(),
                            attemptId,
                            sha256: "1".repeat(64),
                            sizeBytes: 42,
                            kind: "TRACE",
                            sensitivity: "CREDENTIAL_RESTRICTED",
                            state: "AVAILABLE",
                        },
                    ],
                }),
            ),
        );
        // A subscription waits for its header. Navigate away and back to create an independent
        // subscription while the original header is still outstanding.
        await page.goto(`/reports?workspaceId=${ws}&runId=${runId}`);
        await firstRead.promise;
        await page.getByRole("navigation").getByRole("link", { name: "Reports", exact: true }).first().click();
        await expect(page).toHaveURL(/\/reports$/);
        await expect(page.getByRole("table", { name: "Run history", exact: true })).toBeVisible();
        await page.goBack();
        await expect.poll(() => requests).toBeGreaterThanOrEqual(2);
        await expect.poll(() => streamRequests, { timeout: 20000 }).toBeGreaterThanOrEqual(3);
        await expect(page.locator(".report-summary-status")).toContainText("Passed", { timeout: 20000 });
        await page.getByRole("tab", { name: "Execution attempts", exact: true }).click();
        const terminal = page.getByRole("link", { name: "Attempt 1 Passed", exact: true });
        const [detail] = await Promise.all([page.waitForEvent("popup"), terminal.click()]);
        await detail.getByRole("button", { name: "Evidence", exact: true }).click();
        const evidence = detail.getByRole("button", { name: "Download Trace", exact: true });
        await expect(evidence).toBeVisible();
        // Wait for the GET JSON body to reach React and for post-submit rendering to finish, then check that the
        // single terminal frame still takes effect.
        delayed.resolve();
        await completed.promise;
        await page.evaluate(
            () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
        );
        await expect(page.locator(".report-summary-status")).toContainText("Passed");
        await expect.poll(() => streamRequests).toBeGreaterThanOrEqual(3);
        await expect(terminal).toBeVisible();
        await expect(evidence).toBeVisible();
        await detail.close();
        revoked = true;
        await page.bringToFront();
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await expect(page.getByRole("alert").filter({ hasText: "Workspace access revoked" })).toBeVisible();
        await expect(terminal).toBeHidden();
    });
}

test("report history stays independent of the workspace audit feed", async ({ page }) => {
    await consoleFixture(page);
    const reads: string[] = [];
    page.on("request", (request) => {
        if (/\/api\/v1\/workspaces\/[^/]+\/audit(?:\?|$)/.test(request.url())) reads.push(request.url());
    });
    await page.goto("/reports");
    await chooseLanguage(page, "en");
    await expect(page.getByRole("table", { name: "Run history" })).toBeVisible();
    await expect(page.getByText("Workspace audit", { exact: true })).toHaveCount(0);
    expect(reads).toEqual([]);
});

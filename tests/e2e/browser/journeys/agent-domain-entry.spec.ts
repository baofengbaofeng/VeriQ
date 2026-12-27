import { createHash } from "node:crypto";
import { captureUploads } from "../support/attachment-uploads";
import type { PlatformComponents } from "@veriq/contracts";
import { expect, test, type Page } from "../../support/interactive-test";
import { consoleFixture, pageData, workspace } from "../support/mock-console";

const workspacePath = `/api/v1/workspaces/${workspace.id}`;
const runId = "44444444-4444-4444-8444-444444444444";
const defectId = "55555555-5555-4555-8555-555555555555";
const sessionId = "66666666-6666-4666-8666-666666666666";
const turnId = "77777777-7777-4777-8777-777777777777";
const originalRunId = "88888888-8888-4888-8888-888888888888";
const previousTurnId = "99999999-9999-4999-8999-999999999999";
const requirementDocumentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const time = "2026-06-30T12:30:00Z";
const session = { id: sessionId, workspaceId: workspace.id, title: "Private chat", archived: false, createdAt: time };
const olderSession = {
    ...session,
    id: "77777777-bbbb-4777-8777-777777777777",
    title: "Earlier investigation",
    archived: true,
};

type Turn = PlatformComponents["schemas"]["AgentTurnDTO"];
async function agentFixture(
    page: Page,
    {
        failFirst = false,
        history,
        supportsImages = false,
        configured = true,
        includeArchived = false,
    }: {
        failFirst?: boolean;
        history?: Turn[];
        supportsImages?: boolean;
        configured?: boolean;
        includeArchived?: boolean;
    } = {},
) {
    const uploads = await captureUploads(page, "ASSISTANT");
    let sessions = 0;
    const turns: Record<string, unknown>[] = [];
    const persisted = [...(history ?? [])];
    await page.route(`**${workspacePath}/agent/**`, (route) => {
        const request = route.request();
        const { pathname, searchParams } = new URL(request.url());
        const data = (value: unknown) => route.fulfill({ json: value });
        switch (pathname.slice(workspacePath.length)) {
            case "/agent/settings":
                return data(
                    configured ? { providerStatus: "READY", supportsImages } : { providerStatus: "UNCONFIGURED" },
                );
            case "/agent/sessions":
                if (request.method() === "POST") {
                    sessions++;
                    return data(session);
                }
                return data(
                    pageData(
                        (searchParams.get("archived") === "true"
                            ? includeArchived
                                ? [olderSession]
                                : []
                            : [session]
                        ).filter((row) =>
                            row.title.toLowerCase().includes((searchParams.get("q") ?? "").toLowerCase()),
                        ),
                    ),
                );
            case `/agent/sessions/${sessionId}`:
                return data(session);
            case `/agent/sessions/${sessionId}/turns`:
                return data(pageData(persisted));
            case `/agent/sessions/${olderSession.id}`:
                return data(olderSession);
            case `/agent/sessions/${olderSession.id}/turns`:
            case `/agent/sessions/${sessionId}/tasks`:
                return data(pageData([]));
            case `/agent/sessions/${sessionId}/turns/stream`: {
                const submitted = request.postDataJSON();
                turns.push(submitted);
                if (failFirst && turns.length === 1)
                    return route.fulfill({
                        status: 502,
                        json: { code: "AGENT_SETTLEMENT_UNKNOWN", message: "Receipt unavailable" },
                    });
                const reply: Turn = {
                    id: turnId,
                    text: submitted.text,
                    reply: "Private reply.",
                    status: "COMPLETED",
                    createdAt: time,
                };
                persisted.push(reply);
                return route.fulfill({
                    contentType: "text/event-stream",
                    body: `event: done\ndata: ${JSON.stringify(reply)}\n\n`,
                });
            }
            default:
                return route.fallback();
        }
    });
    return { sessions: () => sessions, turns, uploads };
}

test("skill preview keeps the sandbox input and conversation after a failed run", async ({ page }) => {
    await consoleFixture(page);
    await agentFixture(page);
    const skill = {
        skillId: previousTurnId,
        versionId: turnId,
        code: "REVIEW",
        name: "Review",
        enabled: true,
        approved: true,
        permitted: true,
        scripted: true,
        revision: 1,
        uses: 0,
    };
    let available = false;
    await page.route(`**${workspacePath}/skills?*`, (route) =>
        available
            ? route.fulfill({ json: pageData([skill]) })
            : route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Try later", requestId: "demo" } }),
    );
    const script = "review.js";
    const url = `**${workspacePath}/skills/${skill.versionId}`;
    await page.route(url, (route) =>
        route.fulfill({
            json: {
                files: { [script]: "42" },
                manifest: { files: [{ path: script, size: 2, script: true }] },
            },
        }),
    );
    await page.route(url + "/execute", (route) =>
        route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Sandbox offline", requestId: "demo" } }),
    );
    await page.goto("/ai/history");
    await page.getByRole("button", { name: "Open Agent window" }).click();
    const message = page.getByRole("textbox", { name: "Message", exact: true });
    await message.fill("Check the report");
    await page.getByRole("button", { name: "Skill · Session defaults" }).click();
    const picker = page.getByRole("dialog", { name: "Select skills" });
    await expect(picker.getByRole("alert")).toBeVisible();
    available = true;
    await picker.getByRole("button", { name: "Retry" }).click();
    await picker.getByRole("button", { name: "View" }).click();
    const input = page.getByRole("textbox", { name: "Script input" });
    await input.fill("Local review");
    await expect(page.locator(".vq-skill-picker")).toBeHidden();
    const form = page.locator(".vq-skill-preview form");
    const inputWidth = await input.evaluate((node) => {
        if (!(node instanceof HTMLElement)) throw new Error("Expected an HTML input");
        return node.offsetWidth;
    });
    expect(inputWidth).toBe(await form.evaluate((node) => node.clientWidth));
    const submit = page.getByRole("button", { name: "Run in sandbox" });
    await submit.click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(submit).toBeFocused();
    await expect(input).toHaveValue("Local review");
    await submit.press("Escape");
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("button", { name: "View" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(message).toHaveValue("Check the report");
});

async function openReportAnalysis(page: Page, supportsImages?: boolean) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await consoleFixture(page, "en", "OWNER");
    const agent = await agentFixture(page, {
        failFirst: supportsImages,
        supportsImages,
        configured: supportsImages !== undefined,
        includeArchived: true,
    });
    const evidenceId = "d0d0d0d0-d0d0-40d0-80d0-d0d0d0d0d0d0";
    const screenshotId = "d1d1d1d1-d1d1-41d1-81d1-d1d1d1d1d1d1";
    const attemptId = "e0e0e0e0-e0e0-40e0-80e0-e0e0e0e0e0e0";
    const log = Buffer.from("Checkout assertion timed out");
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4t3YfAAS2Ako5Hvp4AAAAAElFTkSuQmCC";
    const screenshot = Buffer.from(pngBase64, "base64");
    const downloads: string[] = [];
    await page.route(`**${workspacePath}/attempts/${attemptId}/artifacts/${evidenceId}`, (route) => {
        downloads.push(evidenceId);
        return route.fulfill({ contentType: "application/octet-stream", body: log });
    });
    await page.route(`**${workspacePath}/attempts/${attemptId}/artifacts/${screenshotId}`, (route) => {
        downloads.push(screenshotId);
        return route.fulfill({ contentType: "application/octet-stream", body: screenshot });
    });
    await page.route(`**${workspacePath}/runs/${runId}/**`, (route) => {
        const { pathname, searchParams } = new URL(route.request().url());
        if (pathname.endsWith("/events/stream")) return route.fulfill({ contentType: "text/event-stream", body: "" });
        if (pathname.endsWith("/report/cases") && searchParams.get("includeCaseTitles") === "true") {
            return route.fulfill({
                json: pageData([
                    {
                        id: originalRunId,
                        title: "Checkout validation",
                        diagnostics: { failureCodes: ["ASSERTION_FAILED"], retryRecovered: false },
                        attempts: [{ id: attemptId, outcome: "FAILED" }],
                    },
                ]),
            });
        }
        if (pathname.endsWith("/report/artifacts") && searchParams.get("caseExecutionId") === originalRunId) {
            return route.fulfill({
                json: pageData([
                    {
                        id: evidenceId,
                        attemptId,
                        caseExecutionId: originalRunId,
                        kind: "LOG",
                        sizeBytes: log.length,
                        sha256: "a".repeat(64),
                        state: "AVAILABLE",
                    },
                    {
                        id: screenshotId,
                        attemptId,
                        caseExecutionId: originalRunId,
                        kind: "SCREENSHOT",
                        sizeBytes: screenshot.length,
                        sha256: "b".repeat(64),
                        state: "AVAILABLE",
                    },
                ]),
            });
        }
        if (!pathname.endsWith("/report/header")) return route.fallback();
        return route.fulfill({
            json: {
                run: { id: runId, state: "FINISHED", source: "CONNECTED_LOCAL", outcome: "FAILED" },
                statistics: { caseCount: 1, firstPassCount: 0, retryPassCount: 0, infrastructureErrorCount: 1 },
                gateAtExecution: { passed: false, reasons: ["RUN_NOT_PASSED"] },
                gateNow: { passed: false, reasons: ["CURRENT_RUNTIME_AUTHORITY_REVOKED", "RUN_NOT_PASSED"] },
            },
        });
    });
    const reportPath = `/reports?workspaceId=${workspace.id}&runId=${runId}`;
    await page.goto(reportPath);
    await page.getByRole("button", { name: "Analyze report with Agent" }).click();
    await expect(page).toHaveURL(reportPath);
    await expect(page.getByRole("dialog", { name: "Agent", exact: true })).toBeVisible();
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    const screenshotName = `screenshot-${screenshotId}.png`;
    if (supportsImages === undefined) {
        await expect(page.getByText("No AI Provider configured", { exact: true })).toBeVisible();
        await expect(draft).toHaveCount(0);
        await expect(page.getByText(screenshotName, { exact: true })).toHaveCount(0);
        expect(agent.sessions()).toBe(0);
    } else {
        await expect(draft).toHaveValue(
            /Analyze this run[\s\S]*Run ID[\s\S]*Checkout validation[\s\S]*ASSERTION_FAILED/,
        );
        await expect(page.getByText(`log-${evidenceId}.txt`, { exact: true })).toBeVisible();
        await expect(page.getByText(screenshotName, { exact: true })).toBeVisible();
        await expect(page.getByText(/Not supported by this Agent model|Unsupported attachment format/)).toHaveCount(0);
        expect(agent.sessions()).toBe(1);
    }
    expect(downloads).toEqual([]);
    expect(agent.turns).toEqual([]);
    return { draft, agent, evidenceId, log, screenshotId, screenshotName, pngBase64, downloads };
}

for (const { language, theme, open, history, status, report, analyze } of [
    {
        language: "en",
        theme: "light",
        open: "Open Agent window",
        history: "Session history",
        status: "Run status",
        report: "Open full report",
        analyze: "Analyze in background",
    },
    {
        language: "zh",
        theme: "dark",
        open: "打开 Agent 窗口",
        history: "会话历史",
        status: "运行状态",
        report: "打开完整报告",
        analyze: "在后台分析",
    },
]) {
    test(`Agent system message uses right-aligned transparent Run actions in ${theme} mode`, async ({ page }) => {
        await consoleFixture(page, language, "OWNER");
        await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), theme);
        await agentFixture(page, {
            history: [{ id: turnId, text: "Run the plan", status: "COMPLETED", createdAt: time, relatedRunId: runId }],
        });
        await page.route(`**${workspacePath}/runs/${runId}/report/header`, (route) =>
            route.fulfill({
                json: {
                    run: { id: runId, workspaceId: workspace.id, state: "FINISHED", outcome: "FAILED" },
                    statistics: { caseCount: 1, firstPassCount: 0, retryPassCount: 0, infrastructureErrorCount: 0 },
                    gateAtExecution: { passed: false },
                    gateNow: { passed: false },
                },
            }),
        );
        await page.goto(`/reports?workspaceId=${workspace.id}`);
        await page.getByRole("button", { name: open, exact: true }).click();
        await page.getByRole("button", { name: history, exact: true }).click();
        await page.getByRole("button", { name: session.title, exact: true }).click();
        if (theme === "dark") await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
        const actions = page.getByRole("region", { name: status, exact: true }).locator(".vq-agent-message-actions");
        const reportLink = actions.getByRole("link", { name: report, exact: true });
        const analyzeButton = actions.getByRole("button", { name: analyze, exact: true });
        for (const control of [reportLink, analyzeButton]) {
            await expect(control).toHaveClass(/vq-btn-ghost/);
            await expect(control).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
            await expect(control).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
        }
        await expect(analyzeButton).toBeEnabled();
        const rightInset = await analyzeButton.evaluate(
            (button) =>
                (
                    button.parentElement ??
                    (() => {
                        throw new Error("Missing test fixture");
                    })()
                ).getBoundingClientRect().right - button.getBoundingClientRect().right,
        );
        expect(rightInset).toBeCloseTo(0, 0);
        const href = `/reports?workspaceId=${workspace.id}&runId=${runId}`;
        await expect(reportLink).toHaveAttribute("href", href);
        await reportLink.click();
        await expect(page).toHaveURL(new URL(href, page.url()).href);
    });
}

test("report shortcut sends PNG failure evidence only on explicit submission and preserves it on retry", async ({
    page,
}) => {
    const { draft, agent, evidenceId, log, screenshotId, screenshotName, pngBase64, downloads } =
        await openReportAnalysis(page, true);
    const notes = Buffer.alloc(512 * 1024 + 11, "Checkout observations");
    await draft.fill("Explain the failed checkout.");
    await page.locator(".vq-agent-composer input[type=file]").setInputFiles({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: notes,
    });
    const attachments = page.getByRole("list", { name: "Selected attachments", exact: true });
    await expect(attachments.getByRole("listitem")).toHaveCount(2);
    await expect(attachments.getByText(screenshotName, { exact: true })).toHaveCount(0);
    const expand = page.getByRole("button", { name: "Show all 3 attachments", exact: true });
    await expect(expand).toHaveAttribute("aria-expanded", "false");
    await expand.press("Enter");
    await expect(attachments.getByRole("listitem")).toHaveCount(3);
    await expect(attachments.getByText(screenshotName, { exact: true })).toBeVisible();
    const collapse = page.getByRole("button", { name: "Collapse attachments", exact: true });
    await expect(collapse).toHaveAttribute("aria-expanded", "true");
    await collapse.press("Space");
    await expect(attachments.getByRole("listitem")).toHaveCount(2);
    expect(agent.turns).toEqual([]);
    expect(agent.uploads).toHaveLength(0);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(draft).toHaveValue("Explain the failed checkout.");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Private reply.", { exact: true })).toBeVisible();
    expect(agent.sessions()).toBe(1);
    expect(agent.turns).toHaveLength(2);
    expect(agent.uploads).toHaveLength(6);
    const hashes = [notes, log, Buffer.from(pngBase64, "base64")].map((bytes) =>
        createHash("sha256").update(bytes).digest("hex"),
    );
    expect(agent.uploads.map((upload) => upload.sha256)).toEqual([...hashes, ...hashes]);
    expect(agent.turns[0]?.requestId).toMatch(/^[a-f0-9-]{36}$/i);
    for (const [index, turn] of agent.turns.entries()) {
        const offset = index * 3;
        expect(turn).toEqual({
            requestId: agent.turns[0]?.requestId,
            text: "Explain the failed checkout.",
            domain: "EXECUTION_REPORT",
            runId,
            attachments: [
                { name: "notes.txt", mediaType: "text/plain", ...agent.uploads[offset] },
                { name: `log-${evidenceId}.txt`, mediaType: "text/plain", ...agent.uploads[offset + 1] },
                { name: screenshotName, mediaType: "image/png", ...agent.uploads[offset + 2] },
            ],
        });
    }
    expect(downloads).toEqual([evidenceId, screenshotId, evidenceId, screenshotId]);
});

test("report shortcut keeps PNG in the draft until removed for a text-only model", async ({ page }) => {
    const { agent, downloads, evidenceId, screenshotName } = await openReportAnalysis(page, false);
    const send = page.getByRole("button", { name: "Send", exact: true });
    await send.click();
    await expect(page.getByText(/The selected model does not accept images/)).toBeVisible();
    expect(agent.turns).toEqual([]);
    expect(downloads).toEqual([]);
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await page.getByRole("button", { name: `Remove ${screenshotName}`, exact: true }).click();
    await send.click();
    await expect(page.getByText("Private reply.", { exact: true })).toBeVisible();
    expect(agent.turns).toHaveLength(1);
    expect(downloads).toEqual([evidenceId]);
});

test("report shortcut waits for model configuration before staging evidence", async ({ page }) => {
    const { agent, downloads, screenshotName, draft } = await openReportAnalysis(page);
    const panel = page.getByRole("dialog", { name: "Agent", exact: true });
    const configure = panel.getByRole("button", { name: "No AI Provider configured" });
    await expect(configure).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const promptBox = await configure.boundingBox();
    const bodyBox = await panel.locator(".vq-agent-unconfigured").boundingBox();
    if (!promptBox || !bodyBox) throw new Error("Missing Agent setup prompt");
    expect(promptBox.x + promptBox.width / 2).toBeCloseTo(bodyBox.x + bodyBox.width / 2, 0);
    expect(promptBox.y + promptBox.height / 2).toBeCloseTo(bodyBox.y + bodyBox.height / 2, 0);
    await expect(panel.getByRole("button", { name: "Model settings", exact: true })).toHaveCount(0);
    for (const name of ["Session history", "Add attachments", "Send", "New conversation"]) {
        await expect(panel.getByRole("button", { name, exact: true })).toHaveCount(0);
    }
    // Re-read the provider after the workspace is configured. The original shortcut must retain its PNG.
    await page.route(`**${workspacePath}/agent/settings`, (route) =>
        route.fulfill({ json: { providerStatus: "READY", supportsImages: true } }),
    );
    await page.getByRole("main").focus();
    await expect(panel).toBeHidden();
    await page.getByRole("button", { name: "Open Agent window", exact: true }).click();
    await expect(draft).toHaveValue(/Analyze this run[\s\S]*ASSERTION_FAILED/);
    await expect(panel.getByText(screenshotName, { exact: true })).toBeVisible();
    expect(agent.sessions()).toBe(1);
    expect(agent.turns).toEqual([]);
    expect(downloads).toEqual([]);
});

test("report shortcut preserves its draft when switching through the searchable history", async ({ page }) => {
    const { agent, draft, downloads, screenshotName } = await openReportAnalysis(page, true);
    const panel = page.getByRole("dialog", { name: "Agent", exact: true });
    const historyButton = panel.getByRole("button", { name: "Session history", exact: true });
    await panel.getByRole("button", { name: "View context", exact: true }).click();
    await expect(panel.getByText(runId, { exact: true })).toBeVisible();
    const values = panel.locator(".vq-agent-context-card dd");
    await expect(values).toHaveCount(4);
    for (const value of await values.all()) await expect(value).toHaveCSS("font-weight", "400");
    await panel.getByRole("button", { name: "Hide context", exact: true }).click();
    await draft.fill("Keep this report draft.");
    await historyButton.click();
    const history = panel.getByRole("region", { name: "Session history", exact: true });
    await expect(history).toBeFocused();
    await history.getByRole("tab", { name: "Archived conversations", exact: true }).click();
    const search = history.getByRole("searchbox", { name: "Search conversations", exact: true });
    await search.fill("Earlier");
    await history.getByRole("button", { name: "Earlier investigation", exact: true }).click();
    await expect(panel.getByText("Earlier investigation", { exact: true })).toBeVisible();
    await historyButton.click();
    await history.getByRole("tab", { name: "Recent", exact: true }).click();
    await search.fill("");
    await history.getByRole("button", { name: "Private chat", exact: true }).click();
    await expect(draft).toHaveValue("Keep this report draft.");
    await expect(panel.getByText(screenshotName, { exact: true })).toBeVisible();

    const more = panel.getByRole("button", { name: "More conversation actions", exact: true });
    await more.click();
    const menu = panel.getByRole("menu");
    await expect(menu.getByRole("menuitem")).toHaveText([
        "Rename conversation",
        "Refresh conversation",
        "Background tasks",
        "Archive conversation",
    ]);
    await menu.getByRole("menuitem", { name: "Background tasks", exact: true }).click();
    const tasks = panel.getByRole("region", { name: "Background tasks" });
    await expect(tasks).toBeVisible();
    await tasks.press("Escape");
    await expect(more).toBeFocused();
    expect(agent.turns).toEqual([]);
    expect(downloads).toEqual([]);
});

test("report shortcut lets users remove files from a scrollable list at the minimum Agent height", async ({ page }) => {
    const { agent, draft, downloads, screenshotName } = await openReportAnalysis(page, true);
    const panel = page.getByRole("dialog", { name: "Agent", exact: true });
    await panel.getByLabel("Resize Agent window", { exact: true }).press("Home");
    await expect(panel).toHaveCSS("height", "450px");
    await page.locator(".vq-agent-composer input[type=file]").setInputFiles(
        [1, 2, 3, 4, 5].map((number) => ({
            name: `checkout-test-notes-${String(number).repeat(70)}.txt`,
            mimeType: "text/plain",
            buffer: Buffer.from(`Checkout observation ${number}`),
        })),
    );
    await panel.getByRole("button", { name: "Show all 7 attachments", exact: true }).click();
    const list = panel.getByRole("list", { name: "Selected attachments", exact: true });
    await expect(list.getByRole("listitem")).toHaveCount(7);
    expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBeTruthy();
    const name = list.getByText(`checkout-test-notes-${"1".repeat(70)}.txt`, { exact: true });
    await expect(name).toHaveCSS("text-overflow", "ellipsis");
    await name.focus();
    await expect(page.getByRole("tooltip")).toHaveText((await name.textContent()) ?? "");
    await list.getByRole("button", { name: `Remove ${screenshotName}`, exact: true }).click();
    await expect(list.getByRole("listitem")).toHaveCount(6);
    await expect(draft).toHaveValue(/Analyze this run/);
    await expect(panel.getByRole("button", { name: "View context", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(panel.getByRole("button", { name: "Send", exact: true })).toBeInViewport({ ratio: 1 });
    expect(agent.turns).toEqual([]);
    expect(downloads).toEqual([]);
});

const defectPath = `/quality/test-defects?workspaceId=${workspace.id}`;

const defectAttachmentId = "abababab-abab-4bab-8bab-abababababab";
const defectAttachmentBody = "Proof of the checkout failure";

async function openDefect(page: Page, includeAttachment = false) {
    const defect = {
        id: defectId,
        title: "Checkout failure",
        description: "Receipt missing",
        state: "OPEN",
        revision: 1,
        createdAt: time,
        manualExecutionId: previousTurnId,
        ...(includeAttachment && {
            attachments: [{ id: defectAttachmentId, name: "observations.txt", sizeBytes: defectAttachmentBody.length }],
        }),
    };
    await page.route(`**${workspacePath}/test-defects**`, (route) => {
        const { pathname } = new URL(route.request().url());
        const data = (value: unknown) => route.fulfill({ json: value });
        if (pathname.endsWith(`/attachments/${defectAttachmentId}`))
            return route.fulfill({ contentType: "application/octet-stream", body: defectAttachmentBody });
        if (pathname.endsWith("/repair-context"))
            return data({
                defectId,
                runId,
                sourceRepository: null,
                knowledgeRepository: null,
                logCount: 0,
                suggestedActions: [],
                repositoryEvidence: [],
                repositoryConfigured: true,
            });
        return data(pathname.endsWith(defectId) ? defect : pageData([defect]));
    });
    await page.goto(defectPath);
    await page
        .getByRole("row", { name: new RegExp(defect.title) })
        .getByRole("button", { name: /查看测试缺陷|View test defect/ })
        .click();
}

test("repository analysis drafts a prompt and sends only after confirmation in the selected defect chat", async ({
    page,
}) => {
    await consoleFixture(page, "zh", "OWNER");
    const agent = await agentFixture(page);
    await openDefect(page);
    await expect(page.getByRole("button", { name: "与 Agent 分析缺陷", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "与 Agent 分析仓库代码", exact: true }).click();
    await expect(page).toHaveURL(defectPath);
    await expect(page.getByRole("dialog", { name: "Agent", exact: true })).toBeVisible();
    expect(agent.turns).toEqual([]);
    const draft = page.getByRole("textbox", { name: "消息", exact: true });
    await expect(draft).toHaveValue(/Git/);
    await page.getByRole("button", { name: "查看上下文", exact: true }).click();
    await expect(page.locator(".vq-agent-context-card dd")).toHaveCSS("font-weight", "400");
    expect(agent.sessions()).toBe(1);
    const text = await draft.inputValue();
    expect(agent.turns).toEqual([]);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByText("Private reply.", { exact: true })).toBeVisible();
    expect(agent.turns).toEqual([
        {
            requestId: expect.stringMatching(/^[a-f0-9-]{36}$/i),
            domain: "DEFECT_REPAIR",
            defectId,
            text,
        },
    ]);
});

test("defect analysis opens the Agent window and retains the draft after dismissal", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    const agent = await agentFixture(page);
    await openDefect(page, true);
    await page.getByRole("button", { name: "Analyze defect with Agent", exact: true }).click();
    await expect(page).toHaveURL(defectPath);
    const dialog = page.getByRole("dialog", { name: "Agent", exact: true });
    await expect(dialog).toBeVisible();
    const draft = dialog.getByRole("textbox", { name: "Message", exact: true });
    await expect(draft).toHaveValue(
        /Review this defect[\s\S]*Checkout failure[\s\S]*Repair context[\s\S]*Receipt missing/,
    );
    await expect(dialog.getByRole("list", { name: "Selected attachments" })).toContainText("observations.txt");
    expect(agent.sessions()).toBe(1);
    await draft.fill("Compare the observed checkout result.");
    await page.locator("main").click({ position: { x: 12, y: 18 } });
    await expect(dialog).toBeHidden();
    await page.getByRole("button", { name: "Open Agent window", exact: true }).click();
    await expect(draft).toHaveValue("Compare the observed checkout result.");
    await expect(dialog.getByRole("list", { name: "Selected attachments" })).toContainText("observations.txt");
    await draft.press("Escape");
    await expect(dialog).toBeHidden();
    const reopen = page.getByRole("button", { name: "Open Agent window", exact: true });
    await expect(reopen).toBeFocused();
    await reopen.press("Enter");
    await expect(draft).toHaveValue("Compare the observed checkout result.");
    await expect(dialog.getByRole("list", { name: "Selected attachments" })).toContainText("observations.txt");
    expect(agent.sessions()).toBe(1);
    expect(agent.turns).toEqual([]);
    await dialog.getByRole("button", { name: "Send", exact: true }).click();
    await expect(dialog.getByText("Private reply.", { exact: true })).toBeVisible();
    expect(agent.uploads).toHaveLength(1);
    expect(agent.uploads[0]?.sha256).toBe(createHash("sha256").update(defectAttachmentBody).digest("hex"));
    expect(agent.turns).toEqual([
        {
            requestId: expect.stringMatching(/^[a-f0-9-]{36}$/i),
            text: "Compare the observed checkout result.",
            domain: "DEFECT_REPAIR",
            defectId,
            attachments: [
                {
                    name: "observations.txt",
                    mediaType: "text/plain",
                    ...agent.uploads[0],
                },
            ],
        },
    ]);
});

test("the design shortcut sends the selected requirement revision after explicit submission", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    const agent = await agentFixture(page);
    const requirement = {
        documentId: requirementDocumentId,
        key: "refund",
        sourceName: "refund.md",
        revision: 1,
        createdAt: time,
        source: { lines: [{ line: 1, text: "Refund policy" }] },
    };
    await page.route(`**${workspacePath}/requirement-documents**`, (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/case-links")) return route.fulfill({ json: pageData() });
        return route.fulfill({
            json: path.endsWith(requirementDocumentId) ? requirement : pageData([requirement]),
        });
    });
    await page.goto("/resources/requirements");
    await page
        .getByRole("row")
        .filter({ hasText: "refund" })
        .getByRole("button", { name: "View", exact: true })
        .click();
    await page.getByRole("button", { name: "Design tests with Agent", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Agent", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    const draft = "Design tests from this requirement. Ask about unresolved rules first.";
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue(draft);
    expect(agent.turns).toEqual([]);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Private reply.", { exact: true })).toBeVisible();
    expect(agent.turns).toEqual([
        {
            requestId: expect.stringMatching(/^[a-f0-9-]{36}$/i),
            domain: "TEST_DESIGN",
            requirementDocumentId,
            requirementAttachmentIds: [],
            text: draft,
        },
    ]);
});

test("editing a private turn preserves its saved explicit target in a different shortcut", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    const agent = await agentFixture(page, {
        history: [
            {
                id: previousTurnId,
                text: "Analyze the earlier run.",
                reply: "Earlier reply.",
                status: "COMPLETED",
                createdAt: time,
                routing: { domains: ["EXECUTION_REPORT"], domain: "EXECUTION_REPORT", runId: originalRunId },
            },
        ],
    });
    await openDefect(page);
    await page.getByRole("button", { name: "Analyze defect with Agent", exact: true }).click();
    await expect.poll(agent.sessions).toBe(1);
    await page.getByRole("button", { name: "Session history", exact: true }).click();
    await page.getByRole("button", { name: "Private chat", exact: true }).click();
    await page.getByRole("button", { name: "Edit message" }).click();
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("Analyze the earlier run.");
    await page.getByRole("button", { name: "View context", exact: true }).click();
    await expect(page.getByText(originalRunId, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Private reply.", { exact: true })).toBeVisible();
    expect(agent.turns).toEqual([
        {
            requestId: expect.stringMatching(/^[a-f0-9-]{36}$/i),
            text: "Analyze the earlier run.",
            domain: "EXECUTION_REPORT",
            runId: originalRunId,
        },
    ]);
    expect(agent.sessions()).toBe(1);
});

test("the execution plan shortcut opens an editable draft without leaving the list", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    const agent = await agentFixture(page);
    const planId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const plan = {
        id: planId,
        name: "Smoke plan",
        archived: false,
        revision: 1,
        overlapPolicy: "QUEUE",
        suiteVersionId: "11111111-1111-4111-8111-111111111112",
        environmentVersionId: "11111111-1111-4111-8111-111111111113",
        roleKeys: ["reader"],
        browsers: ["chromium"],
        runtimeIds: [],
        maxCaseRetries: 0,
        variables: {},
    };
    await page.route(`**${workspacePath}/execution-plans?*`, (route) => route.fulfill({ json: pageData([plan]) }));
    await page.goto("/execution-plans");
    await page.getByRole("button", { name: "Discuss with Agent", exact: true }).click();
    await expect(page).toHaveURL(/\/execution-plans$/);
    const dialog = page.getByRole("dialog", { name: "Agent", exact: true });
    await expect(dialog).toBeVisible();
    expect(agent.sessions()).toBe(0);
    await dialog.getByRole("button", { name: "New conversation", exact: true }).click();
    await expect(dialog.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(new RegExp(planId));
    expect(agent.turns).toEqual([]);
});

test("creating a conversation locks the old composer and a rejected creation restores its draft", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    const agent = await agentFixture(page);
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(`**${workspacePath}/agent/sessions`, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        requested.resolve();
        await release.promise;
        return route.fulfill({
            status: 503,
            json: { code: "UNAVAILABLE", message: "Session unavailable", requestId: "test" },
        });
    });
    await page.goto("/ai/history");
    await page.getByRole("button", { name: "Open Agent window" }).click();
    const panel = page.getByRole("dialog", { name: "Agent", exact: true });
    const message = panel.getByRole("textbox", { name: "Message", exact: true });
    const attach = panel.getByRole("button", { name: "Add attachments" });
    const skills = panel.getByRole("button", { name: "Skill · Session defaults" });
    const submit = panel.getByRole("button", { name: "Send", exact: true });
    const create = panel.getByRole("button", { name: "New conversation", exact: true });
    await message.fill("Keep this with the original session");
    await expect(submit).toBeEnabled();
    await create.click();
    await requested.promise;
    try {
        await expect(create).toBeDisabled();
        await expect(message).toBeDisabled();
        await expect(attach).toBeDisabled();
        await expect(skills).toBeDisabled();
        await expect(submit).toBeDisabled();
    } finally {
        release.resolve();
    }
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(message).toBeEditable();
    await expect(message).toHaveValue("Keep this with the original session");
    await expect(attach).toBeEnabled();
    await expect(skills).toBeEnabled();
    await expect(submit).toBeEnabled();
    await expect(create).toBeEnabled();
    expect(agent.turns).toEqual([]);
    expect(agent.uploads).toEqual([]);
});

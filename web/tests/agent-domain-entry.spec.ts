import type { PlatformComponents } from "@veriq/contracts";
import { expect, test, type Page } from "@playwright/test";
import { consoleFixture, pageData, workspace } from "./support/mock-console";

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

type Turn = PlatformComponents["schemas"]["AgentTurnDTO"];
async function agentFixture(
    page: Page,
    { failFirst = false, history }: { failFirst?: boolean; history?: Turn[] } = {},
) {
    let sessions = 0;
    const turns: Record<string, unknown>[] = [];
    const persisted = [...(history ?? [])];
    await page.route(`**${workspacePath}/agent/**`, (route) => {
        const request = route.request();
        const { pathname, searchParams } = new URL(request.url());
        const data = (value: unknown) => route.fulfill({ json: { data: value } });
        switch (pathname.slice(workspacePath.length)) {
            case "/agent/settings":
                return data({ providerStatus: "READY", supportsImages: false });
            case "/agent/sessions":
                if (request.method() === "POST") {
                    sessions++;
                    return data(session);
                }
                return data(pageData(searchParams.get("archived") === "true" ? [] : [session]));
            case `/agent/sessions/${sessionId}`:
                return data(session);
            case `/agent/sessions/${sessionId}/turns`:
                return data(pageData(persisted));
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
    return { sessions: () => sessions, turns };
}

test("report shortcut sends the exact run in a private chat and retries the same attachment request", async ({
    page,
}) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await consoleFixture(page, "en", "OWNER");
    const agent = await agentFixture(page, { failFirst: true });
    await page.route(`**${workspacePath}/runs/${runId}/**`, (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname.endsWith("/events/stream")) return route.fulfill({ contentType: "text/event-stream", body: "" });
        if (!pathname.endsWith("/report/header")) return route.fallback();
        return route.fulfill({
            json: {
                data: {
                    run: { id: runId, state: "FINISHED", source: "MANUAL", outcome: "FAILED" },
                    statistics: { caseCount: 1, firstPassCount: 0, retryPassCount: 0, infrastructureErrorCount: 1 },
                    gateAtExecution: { passed: true },
                    gateNow: { passed: true },
                },
            },
        });
    });
    await page.goto(`/reports?workspaceId=${workspace.id}&runId=${runId}`);
    await page.getByRole("link", { name: "Analyze report with Agent" }).click();
    await expect(page).toHaveURL(
        (url) => url.searchParams.get("domain") === "EXECUTION_REPORT" && url.searchParams.get("runId") === runId,
    );
    await expect(page.getByRole("heading", { name: "Test Agent", exact: true, level: 1 })).toBeVisible();
    expect(agent.sessions()).toBe(0);
    expect(agent.turns).toEqual([]);
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("Explain the failed checkout.");
    await page.locator(".vq-agent-composer input[type=file]").setInputFiles({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Checkout observations"),
    });
    expect(agent.turns).toEqual([]);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(draft).toHaveValue("Explain the failed checkout.");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Private reply.", { exact: true })).toBeVisible();
    expect(agent.sessions()).toBe(1);
    expect(agent.turns).toHaveLength(2);
    expect(agent.turns[0]).toEqual({
        requestId: expect.stringMatching(/^[a-f0-9-]{36}$/i),
        text: "Explain the failed checkout.",
        domain: "EXECUTION_REPORT",
        runId,
        attachments: [
            {
                name: "notes.txt",
                mediaType: "text/plain",
                dataBase64: Buffer.from("Checkout observations").toString("base64"),
            },
        ],
    });
    expect(agent.turns[1]).toEqual(agent.turns[0]);
});

test("repository analysis drafts a prompt and sends only after confirmation in the selected defect chat", async ({
    page,
}) => {
    await consoleFixture(page, "zh", "OWNER");
    const agent = await agentFixture(page);
    const defect = {
        id: defectId,
        title: "Checkout failure",
        description: "Receipt missing",
        state: "OPEN",
        revision: 1,
        createdAt: time,
    };
    await page.route(`**${workspacePath}/test-defects**`, (route) => {
        const { pathname } = new URL(route.request().url());
        const data = (value: unknown) => route.fulfill({ json: { data: value } });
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
    await page.goto(`/quality/test-defects?workspaceId=${workspace.id}`);
    await page.getByRole("button", { name: defect.title, exact: true }).click();
    await expect(page.getByRole("link", { name: "与 Agent 分析缺陷", exact: true })).toBeVisible();
    await page.getByRole("link", { name: "与 Agent 分析仓库代码", exact: true }).click();
    await expect(page).toHaveURL(
        (url) =>
            url.searchParams.get("domain") === "DEFECT_REPAIR" &&
            url.searchParams.get("defectId") === defectId &&
            url.searchParams.get("analysis") === "repository",
    );
    expect(agent.sessions()).toBe(0);
    expect(agent.turns).toEqual([]);
    await page.getByRole("button", { name: "新建会话", exact: true }).click();
    const draft = page.getByRole("textbox", { name: "消息", exact: true });
    await expect(draft).toHaveValue(/Git/);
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

test("an ambiguous shortcut cannot attach more than one target to a message", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    const agent = await agentFixture(page);
    await page.goto(`/agent?workspaceId=${workspace.id}&domain=DEFECT_REPAIR&defectId=${defectId}&runId=${runId}`);
    await expect(page.getByRole("alert")).toHaveText("This Test Agent context link is invalid.");
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("General discussion");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Private reply.", { exact: true })).toBeVisible();
    expect(agent.turns).toEqual([{ requestId: expect.stringMatching(/^[a-f0-9-]{36}$/i), text: "General discussion" }]);
});

test("the design shortcut sends the selected requirement revision after explicit submission", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    const agent = await agentFixture(page);
    await page.goto(
        `/agent?workspaceId=${workspace.id}&domain=TEST_DESIGN&requirementDocumentId=${requirementDocumentId}`,
    );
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
    await page.goto(`/agent?workspaceId=${workspace.id}&domain=DEFECT_REPAIR&defectId=${defectId}`);
    await page.getByRole("combobox", { name: "Choose a conversation" }).click();
    await page.getByRole("option", { name: "Private chat" }).click();
    await page.getByRole("button", { name: "Edit message" }).click();
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("Analyze the earlier run.");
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
    expect(agent.sessions()).toBe(0);
});

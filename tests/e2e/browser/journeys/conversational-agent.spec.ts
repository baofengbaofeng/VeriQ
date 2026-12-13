import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { origin as testOrigin } from "../support/editor-fixture";
/**
 * The browser accesses the current workspace through a real employee session; model responses are produced
 * only at the approved local protocol boundary, and plans, receipts, and reports are all persisted by real
 * services.
 */
import { chooseWorkspace, workspacePicker } from "../support/console-controls";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { test, expect, type BrowserContext, type Page, type Response as BrowserResponse } from "@playwright/test";
import type { PlatformComponents } from "@veriq/contracts";
import { acknowledgeOperation, editorScope, type EditorScope } from "../support/editor-fixture";
import { captureTextResponse } from "../support/capture-text-response";

type S = PlatformComponents["schemas"];
const modelPort = Number(process.env.VERIQ_TEST_MODEL_PORT ?? "18890");
let model: Server;
let output: { reply: string; proposal?: unknown };
let modelCalls = 0;
let hold: { entered: () => void; released: Promise<void> } | undefined;

test.beforeAll(async ({ request }) => {
    const state = (await (await request.get("/api/v1/setup")).json()).data;
    if (!state.initialized) {
        const response = await request.post("/api/v1/setup", {
            headers: { Origin: testOrigin, "X-CSRF-Token": state.csrfToken },
            data: {
                installationSecret: "browser-operator-secret",
                email: "browser-admin@example.com",
                displayName: "Browser administrator",
                password: "Browser password 123!",
            },
        });
        expect(response.status()).toBe(201);
    }
    model = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        let input: { stream?: boolean; messages: { role: string }[] };
        try {
            input = JSON.parse(Buffer.concat(chunks).toString());
        } catch {
            response.writeHead(400).end();
            return;
        }
        modelCalls++;
        if (hold) {
            hold.entered();
            await hold.released;
        }
        const meta = {
            id: "conversation-emulator",
            created: 0,
            model: "emulator",
            usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        };
        // The non-streaming title request still returns a complete response; a streaming turn with a proposal
        // first sends the tool call, and after receiving that turn's tool receipt sends the body.
        if (input.stream) {
            const proposal = output.proposal && input.messages.at(-1)?.role !== "tool";
            const delta = proposal
                ? {
                      tool_calls: [
                          {
                              index: 0,
                              id: "conversation-preview",
                              type: "function",
                              function: {
                                  name: "prepare_execution_action_v1",
                                  arguments: JSON.stringify({ proposal: output.proposal }),
                              },
                          },
                      ],
                  }
                : { content: output.reply };
            const event = {
                ...meta,
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta, finish_reason: proposal ? "tool_calls" : "stop" }],
            };
            response.writeHead(200, { "Content-Type": "text/event-stream" });
            response.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
            return;
        }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
            JSON.stringify({
                ...meta,
                object: "chat.completion",
                choices: [
                    {
                        index: 0,
                        finish_reason: "stop",
                        message: { role: "assistant", content: JSON.stringify(output) },
                    },
                ],
            }),
        );
    });
    await new Promise<void>((resolve) => model.listen(modelPort, "127.0.0.1", resolve));
});
test.afterAll(async () => {
    if (!model?.listening) return;
    await new Promise<void>((resolve, reject) => model.close((error) => (error ? reject(error) : resolve())));
});

/**
 * Create a valid model through the existing settings page's candidate source; the test key is used only for
 * the local protocol simulator, and the server still enforces real egress and budget limits.
 */
async function provider(page: Page, workspaceId: string, headers: Record<string, string>) {
    const result = await page.request.post(`/api/v1/workspaces/${workspaceId}/ai/providers`, {
        headers,
        data: {
            name: "Conversation emulator",
            adapter: "OPENAI_COMPATIBLE",
            baseURL: `http://127.0.0.1:${modelPort}/v1`,
            model: "emulator",
            apiKey: "synthetic-conversation-provider-key",
            enabled: true,
            monthlyBudgetUsd: 1,
            inputUsdPerMillion: 1,
            outputUsdPerMillion: 2,
            maxOutputTokens: 1024,
            maxRequestUsd: 0.5,
        },
    });
    expect(result.status(), await result.text()).toBe(201);
    return ((await result.json()).data as S["ProviderDTO"]).id;
}

/**
 * Reuse the control service's published resources and queued device fixtures, verifying subsequent
 * conversation writes and report authorization through real workspace APIs.
 */
async function agentAssets(workspaceId: string) {
    const libraryPath = process.env.VERIQ_TEST_DYLD_LIBRARY_PATH;
    const fixture = await promisify(execFile)(
        "uv",
        [
            "run",
            "--project",
            "srv",
            "--frozen",
            "--no-sync",
            "python",
            "srv/tests/auth/browser_agent_fixture.py",
            workspaceId,
        ],
        {
            cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
            env: {
                ...process.env,
                UV_CACHE_DIR: "/tmp/veriq-t02-uv",
                ...(libraryPath ? { DYLD_LIBRARY_PATH: libraryPath } : {}),
            },
        },
    );
    return JSON.parse(fixture.stdout) as {
        environmentVersionId: string;
        suiteVersionId: string;
        runtimeId: string;
    };
}

/**
 * The first path goes through user-visible settings, proposals, real plan saving, and run reports; returning
 * to archived history can read the confirmed content again.
 */
test("inherits a model and persists plan and Run receipts through authorized UI", async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1920, height: 800 });
    const scope = await editorScope(page, `conversation-run-${crypto.randomUUID()}`);
    await chooseWorkspace(page, scope.workspaceId);
    await page.getByRole("banner").getByRole("button", { name: "Open Agent window", exact: true }).click();
    const base = `/api/v1/workspaces/${scope.workspaceId}`;
    const providerId = await provider(page, scope.workspaceId, scope.headers);
    await page.getByRole("button", { name: "Model settings", exact: true }).click();
    await page.getByRole("combobox", { name: "Workspace default provider", exact: true }).click();
    await page.getByRole("option", { name: "Conversation emulator · emulator", exact: true }).click();
    await page.getByRole("combobox", { name: "Conversation provider", exact: true }).click();
    await page.getByRole("option", { name: "Inherit workspace default", exact: true }).click();
    const saving = page.waitForResponse(
        (response) => response.url().endsWith("/agent/settings") && response.request().method() === "PUT",
    );
    await page.getByRole("button", { name: "Save model settings" }).click();
    const savedSettings = await saving;
    expect(savedSettings.request().postDataJSON()).toEqual({ defaultProviderId: providerId, agentProviderId: null });
    expect(savedSettings.status(), await savedSettings.text()).toBe(200);
    await acknowledgeOperation(page, "Model settings saved");
    await expect(page.getByRole("button", { name: "Model settings", exact: true })).toHaveText("Ready");
    await expect(page.getByText("Ready", { exact: true })).toBeVisible();
    const { environmentVersionId, suiteVersionId, runtimeId } = await agentAssets(scope.workspaceId);
    const plan = {
        name: "Conversation smoke",
        suiteVersionId,
        environmentVersionId,
        browsers: ["chromium"],
        runtimeIds: [runtimeId],
        roleKeys: ["reader"],
        overlapPolicy: "QUEUE",
        maxCaseRetries: 0,
    };
    await newAgentSession(page, "Smoke history");
    output = { reply: "Payment is outside this smoke plan.", proposal: { type: "SAVE_PLAN", plan } };
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("Plan the reader smoke coverage");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Payment is outside this smoke plan.")).toBeVisible();
    await expect(page.getByRole("region", { name: "Plan preview" })).toContainText("Conversation smoke");
    expect((await (await page.request.get(`${base}/execution-plans`)).json()).data.items).toHaveLength(0);
    await page.getByRole("button", { name: "Confirm save plan" }).click();
    await expect(page.getByText("Plan saved", { exact: true })).toBeVisible();
    const [saved] = (await (await page.request.get(`${base}/execution-plans`)).json()).data.items;
    expect(saved.name).toBe(plan.name);
    output = {
        reply: "Change the plan name and keep its selections.",
        proposal: {
            type: "SAVE_PLAN",
            planId: saved.id,
            plan: { revision: saved.revision, name: "Revised smoke" },
        },
    };
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("Rename the saved plan");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByRole("region", { name: "Plan preview" }).last()).toContainText("Revised smoke");
    await expect(page.getByRole("region", { name: "Plan preview" }).last()).toContainText("Conversation smoke");
    output = {
        reply: "Run the smoke plan once.",
        proposal: { type: "TRIGGER_PLAN", planId: saved.id, planRevision: saved.revision },
    };
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("Execute the saved reader smoke plan now");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByRole("button", { name: "Confirm run saved plan" })).toBeVisible();
    const lastIntent = "**/agent/sessions/*/turns";
    let lost: S["AgentTurnSubmit"] | undefined;
    let lostTurn: S["AgentTurnDTO"] | undefined;
    // The first confirmation has reached the real service, but the browser did not receive the receipt.
    // Another client then proposes a different run in the same conversation.
    await page.route(lastIntent, async (route) => {
        const request = route.request();
        if (request.method() !== "POST" || lost || request.postDataJSON().text !== "confirm run")
            return route.continue();
        lost = request.postDataJSON();
        const response = await route.fetch();
        expect(response.status(), await response.text()).toBe(200);
        lostTurn = (await response.json()).data as S["AgentTurnDTO"];
        expect(lostTurn.receipt).toMatchObject({ decision: "ENQUEUED" });
        await route.abort();
    });
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("confirm run");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await acknowledgeOperation(page, "Unable to complete the request. Try again", "failed");
    const sessionList = await page.request.get(`${base}/agent/sessions`);
    const sessionId = (await sessionList.json()).data.items[0].id;
    output = {
        reply: "A second client proposes another run.",
        proposal: { type: "TRIGGER_PLAN", planId: saved.id, planRevision: saved.revision },
    };
    const newer = await page.request.post(`${base}/agent/sessions/${sessionId}/turns`, {
        headers: scope.headers,
        data: { requestId: crypto.randomUUID(), text: "Queue a second run from the other client" },
    });
    expect(newer.status(), await newer.text()).toBe(200);
    const replacement = (await newer.json()).data.id;
    expect(replacement).not.toBe(lost?.expectedProposalId);
    const previousCalls = modelCalls;
    const settings = await page.request.put(`${base}/agent/settings`, {
        headers: scope.headers,
        data: { defaultProviderId: null, agentProviderId: null },
    });
    expect(settings.status()).toBe(200);
    await page.reload();
    await chooseWorkspace(page, scope.workspaceId);
    await expect(page.getByRole("dialog", { name: "Agent", exact: true })).toBeVisible();
    await expect(page.locator(".vq-agent-panel-header").getByText("Unconfigured", { exact: true })).toBeVisible();
    await expect(page.getByText("No AI Provider configured", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "New conversation", exact: true })).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveCount(0);
    const configuredAgain = await page.request.put(`${base}/agent/settings`, {
        headers: scope.headers,
        data: { defaultProviderId: providerId, agentProviderId: null },
    });
    expect(configuredAgain.status()).toBe(200);
    await page.reload();
    await expect(page.getByRole("button", { name: "Model settings", exact: true })).toHaveText("Ready");
    const stream = page.waitForRequest((request) => request.url().endsWith("/events/stream"));
    await selectAgentSession(page, "Smoke history");
    await expect(page.getByText("A second client proposes another run.")).toBeVisible();
    const replay = page.waitForResponse(
        (response) => response.url().endsWith("/turns") && response.request().method() === "POST",
    );
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("confirm run");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const repeated = await replay;
    expect(repeated.status(), await repeated.text()).toBe(200);
    expect(repeated.request().postDataJSON()).toEqual(lost);
    expect((await repeated.json()).data).toEqual(lostTurn);
    expect((await (await page.request.get(`${base}/runs`)).json()).data.items).toHaveLength(1);
    await expect(page.getByRole("button", { name: "Confirm run saved plan" })).toBeVisible();
    const run = page.getByRole("region", { name: "Run status" });
    await expect(run).toContainText("ENQUEUED");
    await expect(run).toContainText("QUEUED");
    expect(modelCalls).toBe(previousCalls);
    const report = run.getByRole("link", { name: "Open full report" });
    await expect(report).toBeVisible();
    await expect(report).toHaveClass(/vq-btn-ghost/);
    await expect(report).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(report.locator("..")).toHaveCSS("justify-content", /^(flex-end|flow-end)$/);
    const link = await report.getAttribute("href");
    const reportHref = new URL(requirePresent(link), testOrigin);
    const runId = reportHref.searchParams.get("runId");
    expect(reportHref.searchParams.get("workspaceId")).toBe(scope.workspaceId);
    const authorized = await page.request.get(`${base}/runs/${runId}/report`);
    expect(authorized.status(), await authorized.text()).toBe(200);
    expect((await authorized.json()).data.run.id).toBe(runId);
    expect((await stream).url()).toContain(`${base}/runs/${runId}`);
    const cancelled = await page.request.post(`${base}/runs/${runId}/cancel`, {
        headers: scope.headers,
        data: { reason: "Cancel the queued conversation test Run" },
    });
    expect(cancelled.status(), await cancelled.text()).toBe(200);
    await expect(run).toContainText("FINISHED");
    await expect(run).toContainText("CANCELLED");

    await page.reload();
    await chooseWorkspace(page, scope.workspaceId);
    await expect(page.getByRole("dialog", { name: "Agent", exact: true })).toBeVisible();
    await selectAgentSession(page, "Smoke history");
    await expect(page.getByText("Payment is outside this smoke plan.")).toBeVisible();
    await expect(page.getByRole("region", { name: "Run status" })).toContainText("CANCELLED");
    await agentConversationAction(page, "Archive conversation");
    await page
        .getByRole("dialog", { name: "Archive conversation", exact: true })
        .getByRole("button", { name: "Archive conversation", exact: true })
        .click();
    const historyPanel = page.getByRole("region", { name: "Session history", exact: true });
    await expect(historyPanel).toBeVisible();
    await historyPanel.getByRole("tab", { name: "Recent", exact: true }).click();
    await expect(sessionEntry(page, "Smoke history")).toHaveCount(0);
    await historyPanel.getByRole("tab", { name: "Archived conversations", exact: true }).click();
    await selectAgentSession(page, "Smoke history");
    await expect(page.getByRole("link", { name: "Open full report" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: "Open full report" }).click();
    await expect(page.getByRole("region", { name: "Run report" })).toContainText("Cancelled");

    await page.goto(`/execution-plans?workspaceId=${scope.workspaceId}&planId=${saved.id}`);
    const detail = page.getByRole("dialog", { name: plan.name, exact: true });
    await expect(detail).toContainText(saved.id);
    await detail.getByRole("button", { name: "Discuss with Agent", exact: true }).click();
    await expect(detail).toHaveCount(0);
    await expect(page).toHaveURL(/\/execution-plans/);
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(new RegExp(saved.id));
    expect(modelCalls).toBe(previousCalls);
});

/**
 * When switching workspaces requests may finish at the old end; only the current workspace's private
 * conversation may appear in the new view, and old turns can still be recovered through authorized history.
 */
test("a delayed model reply cannot repopulate another Workspace", async ({ page }) => {
    const first = await editorScope(page, `conversation-first-${crypto.randomUUID()}`);
    const second = await page.request.post("/api/v1/workspaces", {
        headers: first.headers,
        data: { key: `conversation-second-${crypto.randomUUID()}`, name: "Second conversation Workspace" },
    });
    expect(second.status()).toBe(201);
    const secondId = (await second.json()).data.id;
    const id = await provider(page, first.workspaceId, first.headers);
    const secondProvider = await provider(page, secondId, first.headers);
    const otherSettings = await page.request.put(`/api/v1/workspaces/${secondId}/agent/settings`, {
        headers: first.headers,
        data: { defaultProviderId: secondProvider, agentProviderId: null },
    });
    expect(otherSettings.status()).toBe(200);
    const base = `/api/v1/workspaces/${first.workspaceId}/agent`;
    expect(
        (
            await page.request.put(`${base}/settings`, {
                headers: first.headers,
                data: { defaultProviderId: id, agentProviderId: null },
            })
        ).status(),
    ).toBe(200);
    await page.setViewportSize({ width: 1920, height: 900 });
    await page.goto(`/execution-plans?workspaceId=${first.workspaceId}`);
    await page.getByRole("button", { name: "Open Agent window", exact: true }).click();
    await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", first.workspaceId);
    await newAgentSession(page, "Private conversation");
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    output = { reply: "Private delayed reply." };
    hold = { entered: entered.resolve, released: released.promise };
    try {
        await page.getByRole("textbox", { name: "Message", exact: true }).fill("Assess this Workspace");
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await entered.promise;
        await chooseWorkspace(page, secondId);
        released.resolve();
        const sessions = (await (await page.request.get(`${base}/sessions`)).json()).data.items;
        const history = `${base}/sessions/${sessions[0].id}/turns`;
        await expect
            .poll(async () => (await (await page.request.get(history)).json()).data.items[0]?.reply)
            .toBe("Private delayed reply.");
        await showAgentSessions(page);
        const directory = page.getByRole("searchbox", { name: "Search conversations", exact: true });
        await directory.fill("Private conversation");
        await expect(page.getByText("No conversations found", { exact: true })).toBeVisible();
        await expect(sessionEntry(page, "Private conversation")).toHaveCount(0);
        await directory.press("Escape");
        await expect(page.getByText("Private delayed reply.")).toHaveCount(0);
        await chooseWorkspace(page, first.workspaceId);
        await selectAgentSession(page, "Private conversation");
        await expect(page.getByText("Private delayed reply.")).toBeVisible();
    } finally {
        released.resolve();
        hold = undefined;
    }
});

/**
 * React strict mode as used by the desktop can replay mount effects. Even when the first server response is
 * persisted but lost, a reload must reuse the original send identity.
 */
test("StrictMode preserves conversation requests and reload retries reuse the same intent", async ({ page }) => {
    const scope = await editorScope(page, `conversation-strict-${crypto.randomUUID()}`);
    const id = await provider(page, scope.workspaceId, scope.headers);
    const base = `/api/v1/workspaces/${scope.workspaceId}/agent`;
    const settings = await page.request.put(`${base}/settings`, {
        headers: scope.headers,
        data: { defaultProviderId: id, agentProviderId: null },
    });
    expect(settings.status()).toBe(200);
    await page.goto(`/tests/agent-strict-fixture.html?workspaceId=${scope.workspaceId}`);
    const strictSessionId = await newAgentSession(page, "Replay safe");

    output = { reply: "The strict workspace replied once." };
    const callsBefore = modelCalls;
    const text = "Assess this reload-safe Workspace";
    const boundary = "**/agent/sessions/*/turns/stream";
    let originalId = "";
    // The first POST has reached the real service and only the browser lost the response; hand it to the
    // default network afterward, avoiding fabricating business replay with an interceptor.
    await page.route(boundary, async (route) => {
        if (route.request().method() !== "POST" || originalId) return route.continue();
        originalId = route.request().postDataJSON().requestId;
        const response = await route.fetch();
        expect(response.status(), await response.text()).toBe(200);
        await route.abort();
    });
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await acknowledgeOperation(page, "Unable to complete the request. Try again", "failed");
    const stored = await page.evaluate(() =>
        Object.entries(sessionStorage).filter(([key]) => key.startsWith("veriq.agent.retry/")),
    );
    expect(stored.map(([, value]) => value)).toEqual([
        expect.stringMatching(new RegExp(`^[a-f0-9]{64}/${originalId}/$`)),
    ]);
    expect(JSON.stringify(stored)).not.toContain(text);
    await page.reload();
    await selectAgentSession(page, "Replay safe");
    await expect(page.getByText("The strict workspace replied once.")).toBeVisible();
    const replay = page.waitForResponse(
        (response) => response.url().endsWith("/turns/stream") && response.request().method() === "POST",
    );
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const repeated = await replay;
    expect(repeated.status()).toBe(200);
    expect(repeated.headers()["content-type"]).toContain("text/event-stream");
    expect(repeated.request().postDataJSON().requestId).toBe(originalId);
    await expect(page.getByText(text, { exact: true })).toHaveCount(1);
    expect(modelCalls).toBe(callsBefore + 1);
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("");
    const next = page.waitForResponse(
        (response) => response.url().endsWith("/turns/stream") && response.request().method() === "POST",
    );
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const fresh = await next;
    expect(fresh.status()).toBe(200);
    expect(fresh.headers()["content-type"]).toContain("text/event-stream");
    expect(fresh.request().postDataJSON().requestId).not.toBe(originalId);
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("");
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();
    await expect(page.getByText(text, { exact: true })).toHaveCount(2);
    expect(modelCalls).toBe(callsBefore + 2);
    const persisted = await page.request.get(`${base}/sessions/${strictSessionId}/turns`);
    expect(persisted.status(), await persisted.text()).toBe(200);
    const turns = (await persisted.json()).data.items as S["AgentTurnDTO"][];
    expect(turns.map((turn) => ({ text: turn.text, status: turn.status }))).toEqual([
        { text, status: "COMPLETED" },
        { text, status: "COMPLETED" },
    ]);
    expect(new Set(turns.map((turn) => turn.id)).size).toBe(2);
});

async function completedStreamTurn(view: Page, response: BrowserResponse, text: string): Promise<S["AgentTurnDTO"]> {
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("text/event-stream");
    expect(response.request().postDataJSON()).toMatchObject({ text, requestId: expect.any(String) });
    const message = view.getByRole("textbox", { name: "Message", exact: true });
    await expect(message).toHaveValue("");
    await expect(message).toBeEnabled();
    // After the proposal enters the UI, the same employee reads the new conversation's authoritative history.
    // The DTO does not expose the internal request identifier, and the complete submitted text in this case
    // uniquely corresponds to this turn.
    const history = new URL(response.url());
    history.pathname = history.pathname.replace(/\/stream$/u, "");
    history.search = new URLSearchParams({ page: "1", size: "25" }).toString();
    const listed = await view.request.get(history.href);
    expect(listed.status(), await listed.text()).toBe(200);
    const data = (await listed.json()).data as S["AgentTurnDTOPageEnvelope"]["data"];
    const turns = data.items.filter((turn) => turn.text === text);
    expect(turns).toHaveLength(1);
    const [turn] = turns;
    expect(turn.status).toBe("COMPLETED");
    return turn;
}

const memberOrigin = testOrigin;

/**
 * The two browser contexts hold Owner and ordinary employee sessions respectively; when disabling a member,
 * continue using the same employee Cookie to observe read denial.
 */
async function agentMember(owner: Page, member: BrowserContext, key: string, role: "EDITOR" | "ADMIN" = "EDITOR") {
    const scope = await editorScope(owner, key);
    const workspace = `/api/v1/workspaces/${scope.workspaceId}`;
    const email = `${key}@example.com`;
    const password = "Authorization member 123!";
    const user = await owner.request.post("/api/v1/admin/users", {
        headers: scope.headers,
        data: { email, displayName: "Authorization member", password, systemAdmin: false },
    });
    expect(user.status(), await user.text()).toBe(201);
    const userId: string = (await user.json()).data.id;
    const bootstrap = await member.request.get("/api/v1/setup");
    const login = await member.request.post("/api/v1/auth/login", {
        headers: { Origin: memberOrigin, "X-CSRF-Token": (await bootstrap.json()).data.csrfToken },
        data: { email, password },
    });
    expect(login.status(), await login.text()).toBe(200);
    const headers = { Origin: memberOrigin, "X-CSRF-Token": (await login.json()).data.csrfToken };
    const invite = await owner.request.post(`${workspace}/invitations`, {
        headers: scope.headers,
        data: { email, role },
    });
    expect(invite.status(), await invite.text()).toBe(201);
    const fragment = new URL((await invite.json()).data.invitationUrl).hash;
    const token = new URLSearchParams(fragment.slice(1)).get("token");
    const accepted = await member.request.post("/api/v1/auth/invitations/accept", { headers, data: { token } });
    expect(accepted.status(), await accepted.text()).toBe(200);
    const providerId = await provider(owner, scope.workspaceId, scope.headers);
    const configured = await owner.request.put(`${workspace}/agent/settings`, {
        headers: scope.headers,
        data: { defaultProviderId: providerId, agentProviderId: null },
    });
    expect(configured.status(), await configured.text()).toBe(200);
    async function membership(role: S["MemberWrite"]["role"], status: S["MemberWrite"]["status"]) {
        const response = await owner.request.put(`${workspace}/members/${userId}`, {
            headers: scope.headers,
            data: { role, status } satisfies S["MemberWrite"],
        });
        expect(response.status(), await response.text()).toBe(200);
        expect((await response.json()).data).toMatchObject({ userId, role, status });
    }

    return { scope, workspace, userId, membership };
}

function agentSessionPicker(page: Page) {
    return page.getByRole("combobox", { name: "Choose a conversation", exact: true });
}

async function showAgentSessions(page: Page) {
    if (await page.getByRole("dialog", { name: "Agent", exact: true }).isVisible()) {
        const history = page.getByRole("region", { name: "Session history", exact: true });
        if (!(await history.isVisible()))
            await page.getByRole("button", { name: "Session history", exact: true }).click();
        return;
    }
    const picker = agentSessionPicker(page);
    if ((await picker.getAttribute("aria-expanded")) !== "true") await picker.click();
}

function sessionEntry(page: Page, title: string, pressed?: boolean) {
    const selected = agentSessionPicker(page).and(
        page.locator(`input[value=${JSON.stringify(title)}][aria-expanded="false"]`),
    );
    const selectedTitle = page.locator(".vq-agent-thread-title").and(page.getByText(title, { exact: true }));
    if (pressed) return selected.or(selectedTitle);
    const historyEntry = page
        .getByRole("region", { name: "Session history", exact: true })
        .getByRole("button", { name: title, exact: true });
    return page.getByRole("option", { name: title, exact: true }).or(selected).or(selectedTitle).or(historyEntry);
}

async function selectAgentSession(page: Page, title: string) {
    if (await page.getByRole("dialog", { name: "Agent", exact: true }).isVisible()) {
        await showAgentSessions(page);
        const history = page.getByRole("region", { name: "Session history", exact: true });
        await history.getByRole("searchbox", { name: "Search conversations", exact: true }).fill(title);
        await history.getByRole("button", { name: title, exact: true }).click();
    } else {
        await agentSessionPicker(page).fill(title);
        await page.getByRole("listbox").getByRole("option", { name: title, exact: true }).click();
    }
    await expectSelectedSession(page, title);
}

async function expectSelectedSession(page: Page, title: string) {
    await expect(sessionEntry(page, title, true)).toBeVisible();
}

async function agentConversationAction(page: Page, name: string) {
    const menu = page.getByRole("button", { name: "More conversation actions", exact: true });
    if (await page.getByRole("dialog", { name: "Agent", exact: true }).isVisible()) {
        await menu.click();
        await page.getByRole("menuitem", { name, exact: true }).click();
    } else {
        await page.getByRole("button", { name, exact: true }).click();
    }
}

/**
 * Wait for the selected real conversation's write request to return, then verify by user-visible title that
 * the corresponding thread was entered and return the server-assigned private conversation identifier.
 */
async function newAgentSession(page: Page, title: string) {
    const creating = page.waitForResponse(
        (response) => response.url().endsWith("/agent/sessions") && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    const created = await creating;
    expect(created.status(), await created.text()).toBe(201);
    const session = (await created.json()).data as S["AgentSessionDTO"];
    await expectSelectedSession(page, session.title);
    await agentConversationAction(page, "Rename conversation");
    const dialog = page.getByRole("dialog", { name: "Rename conversation", exact: true });
    await dialog.getByLabel("Conversation title").fill(title);
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Operation succeeded", exact: true })
        .getByRole("button", { name: "OK", exact: true })
        .click();
    await expect(dialog).not.toBeVisible();
    await expectSelectedSession(page, title);
    return session.id;
}

/**
 * The Owner presets a published plan and device sharing, while the member still uses the actual chat
 * proposal to confirm a run, with the control service generating the real queue receipt.
 */
async function queueableAgentPlan(owner: Page, scope: EditorScope, workspace: string, userId: string) {
    const assets = await agentAssets(scope.workspaceId);
    const grant = await owner.request.put(`${workspace}/runtimes/${assets.runtimeId}/grants`, {
        headers: scope.headers,
        data: { workspaceId: scope.workspaceId, userIds: [userId], sharedWithWorkspace: false },
    });
    expect(grant.status(), await grant.text()).toBe(200);
    const plan = {
        name: "Private Agent plan",
        suiteVersionId: assets.suiteVersionId,
        environmentVersionId: assets.environmentVersionId,
        browsers: ["chromium"],
        runtimeIds: [assets.runtimeId],
        roleKeys: ["reader"],
        overlapPolicy: "QUEUE",
        maxCaseRetries: 0,
    };
    const saved = await owner.request.post(`${workspace}/execution-plans`, {
        headers: scope.headers,
        data: { ...plan, variables: {} },
    });
    expect(saved.status(), await saved.text()).toBe(201);
    const savedPlan = (await saved.json()).data as S["ExecutionPlanDTO"];
    return { plan, savedPlan };
}

/**
 * Two independent browser contexts open a private conversation as the same owner; only after the old
 * confirmation is explicitly rejected can the new proposal be reviewed and sent again from the UI.
 */
test("R12 settles a superseded confirmation before the same phrase can confirm the new proposal", async ({
    page,
    browser,
}) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1920, height: 800 });
    test.info().annotations.push({ type: "browser", description: browser.version() });
    const scope = await editorScope(page, `conversation-retry-r12-${crypto.randomUUID()}`);
    const workspace = `/api/v1/workspaces/${scope.workspaceId}`;
    const identity = await page.request.get("/api/v1/auth/session");
    expect(identity.status(), await identity.text()).toBe(200);
    const { plan, savedPlan } = await queueableAgentPlan(page, scope, workspace, (await identity.json()).data.user.id);
    const replacement = await page.request.post(`${workspace}/execution-plans`, {
        headers: scope.headers,
        data: { ...plan, name: "Replacement Agent plan", variables: {} },
    });
    expect(replacement.status(), await replacement.text()).toBe(201);
    const nextPlan = (await replacement.json()).data as S["ExecutionPlanDTO"];
    const providerId = await provider(page, scope.workspaceId, scope.headers);
    const settings = await page.request.put(`${workspace}/agent/settings`, {
        headers: scope.headers,
        data: { defaultProviderId: providerId, agentProviderId: null },
    });
    expect(settings.status(), await settings.text()).toBe(200);
    await page.goto(`/execution-plans?workspaceId=${scope.workspaceId}`);
    await page.getByRole("button", { name: "Open Agent window", exact: true }).click();
    const away = "Other private conversation";
    await newAgentSession(page, away);
    const title = "Review before retry";
    const sessionId = await newAgentSession(page, title);
    const endpoint = `${workspace}/agent/sessions/${sessionId}/turns`;
    const phrase = "confirm run";

    // The real turn response provides both the new proposal identifier and submitted text; for the old
    // window only network requests are observed, and all confirmations go through the manual click entry.
    async function send(view: Page, transport: "stream" | "confirmation" = "stream") {
        const path = transport === "stream" ? `${endpoint}/stream` : endpoint;
        const posted = view.waitForResponse(
            (response) => new URL(response.url()).pathname === path && response.request().method() === "POST",
        );
        await view.getByRole("button", { name: "Send", exact: true }).click();
        return posted;
    }

    output = {
        reply: "Review the original run proposal.",
        proposal: { type: "TRIGGER_PLAN", planId: savedPlan.id, planRevision: savedPlan.revision },
    };
    const originalText = "Propose the original saved plan";
    const cached = page.waitForResponse(async (response) => {
        if (new URL(response.url()).pathname !== endpoint || response.request().method() !== "GET" || !response.ok()) {
            return false;
        }
        const data = (await response.json()).data as S["AgentTurnDTOPageEnvelope"]["data"];
        return data.items.some((turn) => turn.text === originalText);
    });
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(originalText);
    const proposed = await send(page);
    await expect(page.getByText("Review the original run proposal.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Confirm run saved plan", exact: true })).toBeVisible();
    const first = await completedStreamTurn(page, proposed, originalText);
    await cached;
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(phrase);

    const releaseHistory = Promise.withResolvers<void>();
    const other = await browser.newContext({
        baseURL: memberOrigin,
        storageState: await page.context().storageState(),
        viewport: { width: 1920, height: 800 },
    });
    try {
        const second = await other.newPage();
        await second.goto(`/execution-plans?workspaceId=${scope.workspaceId}`);
        await second.getByRole("button", { name: "Open Agent window", exact: true }).click();
        await selectAgentSession(second, title);
        await expect(second.getByText("Review the original run proposal.")).toBeVisible();
        output = {
            reply: "Review the replacement run proposal.",
            proposal: { type: "TRIGGER_PLAN", planId: nextPlan.id, planRevision: nextPlan.revision },
        };
        const replacementText = "Propose the replacement saved plan";
        await second.getByRole("textbox", { name: "Message", exact: true }).fill(replacementText);
        const superseding = await send(second);
        await expect(second.getByText("Review the replacement run proposal.")).toBeVisible();
        await expect(second.getByRole("button", { name: "Confirm run saved plan", exact: true })).toBeVisible();
        const newer = await completedStreamTurn(second, superseding, replacementText);
        expect(newer.id).not.toBe(first.id);
        await expect(page.getByText("Review the replacement run proposal.")).toHaveCount(0);

        const firstRefresh = Promise.withResolvers<void>();
        const reopenedRefresh = Promise.withResolvers<void>();
        let reopened = false;
        let confirmationPosts = 0;
        page.on("request", (request) => {
            const path = new URL(request.url()).pathname;
            if (request.method() === "POST" && (path === endpoint || path === `${endpoint}/${first.id}/confirm`)) {
                confirmationPosts++;
            }
        });
        // The real history already contains the new proposal and only delivery to the old window is deferred.
        // After both reads each reach the service, check the remount cache and confirmation entry.
        await page.route(
            (url) => url.pathname === endpoint,
            async (route) => {
                if (route.request().method() !== "GET") {
                    await route.continue();
                    return;
                }
                const refresh = reopened ? reopenedRefresh : firstRefresh;
                const response = await route.fetch();
                expect(response.status(), await response.text()).toBe(200);
                const data = (await response.json()).data as S["AgentTurnDTOPageEnvelope"]["data"];
                expect(data.items.some((turn) => turn.id === newer.id)).toBe(true);
                refresh.resolve();
                await releaseHistory.promise;
                await route.fulfill({ response });
            },
        );
        const calls = modelCalls;
        const rejected = await send(page, "confirmation");
        const original = rejected.request().postDataJSON() as S["AgentTurnSubmit"];
        expect(original).toMatchObject({ text: phrase, expectedProposalId: first.id });
        expect(rejected.status(), await rejected.text()).toBe(409);
        const rejection = (await rejected.json()) as S["ErrorEnvelope"];
        expect(rejection.code).toBe("AGENT_PROPOSAL_SUPERSEDED");
        await acknowledgeOperation(page, rejection.code, "failed");
        await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(phrase);
        await firstRefresh.promise;
        await selectAgentSession(page, away);
        await expectSelectedSession(page, away);
        reopened = true;
        await selectAgentSession(page, title);
        await reopenedRefresh.promise;
        await expect(page.getByText("Review the original run proposal.")).toBeVisible();
        await expect(page.getByText("Review the replacement run proposal.")).toHaveCount(0);
        await page.getByRole("textbox", { name: "Message", exact: true }).fill(phrase);
        const beforeReview = {
            textEnabled: await page.getByRole("button", { name: "Send", exact: true }).isEnabled(),
            quickEnabled: await page.getByRole("button", { name: "Confirm run saved plan", disabled: false }).count(),
            confirmationPosts,
        };
        await test.info().attach("confirmation-before-reopened-history", {
            body: JSON.stringify({ status: rejected.status(), code: rejection.code, ...original, ...beforeReview }),
            contentType: "application/json",
        });
        expect(beforeReview).toEqual({ textEnabled: false, quickEnabled: 0, confirmationPosts: 1 });
        releaseHistory.resolve();
        await expect(page.getByText("Review the replacement run proposal.")).toBeVisible();
        const before = await page.request.get(endpoint);
        expect(before.status(), await before.text()).toBe(200);
        const beforeTurns = (await before.json()).data.items as S["AgentTurnDTO"][];
        expect(beforeTurns.map((turn) => turn.id)).toEqual([first.id, newer.id]);
        expect(beforeTurns.filter((turn) => turn.receipt)).toHaveLength(0);
        const beforeRuns = await page.request.get(`${workspace}/runs`);
        expect(beforeRuns.status(), await beforeRuns.text()).toBe(200);
        expect((await beforeRuns.json()).data.items).toHaveLength(0);
        await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(phrase);

        const accepted = await send(page, "confirmation");
        const attempted = accepted.request().postDataJSON() as S["AgentTurnSubmit"];
        await test.info().attach("confirmation-transport", {
            contentType: "application/json",
            body: JSON.stringify({
                proposals: [first.id, newer.id],
                rejected: { status: rejected.status(), code: rejection.code, ...original },
                attempted: { status: accepted.status(), ...attempted },
                receiptsBeforeRetry: beforeTurns.filter((turn) => turn.receipt).length,
                runsBeforeRetry: 0,
            }),
        });
        expect(attempted.requestId).not.toBe(original.requestId);
        expect(attempted).toMatchObject({ text: phrase, expectedProposalId: newer.id });
        expect(accepted.status(), await accepted.text()).toBe(200);
        const confirmed = (await accepted.json()).data as S["AgentTurnDTO"];
        expect(confirmed.receipt).toMatchObject({ type: "TRIGGER_PLAN", planId: nextPlan.id, decision: "ENQUEUED" });
        await expect(page.getByRole("region", { name: "Run status" })).toContainText("ENQUEUED");
        const history = await page.request.get(endpoint);
        expect(history.status(), await history.text()).toBe(200);
        const recorded = (await history.json()).data.items as S["AgentTurnDTO"][];
        expect(recorded.map((turn) => turn.id)).toEqual([first.id, newer.id, confirmed.id]);
        expect(recorded.map((turn) => turn.receipt)).toEqual([undefined, confirmed.receipt, confirmed.receipt]);
        const runs = await page.request.get(`${workspace}/runs`);
        expect(runs.status(), await runs.text()).toBe(200);
        expect((await runs.json()).data.items).toEqual([expect.objectContaining({ id: confirmed.relatedRunId })]);
        expect(confirmationPosts).toBe(2);
        expect(modelCalls).toBe(calls);
    } finally {
        releaseHistory.resolve();
        await other.close();
    }
});

/**
 * First establish the on-screen report stream and private proposal through existing APIs, then switch the
 * real member permission to check read denial, late results, and explicit recovery.
 */
test("R15 StrictMode withdraws cached private Agent content after real member disablement", async ({
    page,
    browser,
}) => {
    test.setTimeout(120_000);
    test.info().annotations.push({ type: "browser", description: browser.version() });
    const member = await browser.newContext({ baseURL: memberOrigin });
    const releaseDetail = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const releaseHistory = Promise.withResolvers<void>();
    try {
        const { scope, workspace, userId, membership } = await agentMember(page, member, "conversation-auth-r15");
        const { plan, savedPlan } = await queueableAgentPlan(page, scope, workspace, userId);
        const view = await member.newPage();
        const streamAborts: number[] = [];
        const streamStarts: number[] = [];
        const initialList = Promise.withResolvers<void>();
        await view.exposeFunction("observeInitialAgentDirectory", () => initialList.resolve());
        await view.exposeFunction("observeAgentReportStream", (id: number, aborted: boolean) => {
            (aborted ? streamAborts : streamStarts).push(id);
        });
        await view.addInitScript((sessionPath) => {
            const { observeAgentReportStream: observe, observeInitialAgentDirectory: observeInitial } =
                window as Window & {
                    observeAgentReportStream?: (id: number, aborted: boolean) => void;
                    observeInitialAgentDirectory?: () => void;
                };
            if (!observe || !observeInitial) {
                throw new Error("Missing Agent report stream observer.");
            }
            const initialDirectoryRelease = new Promise<void>((resolve) => {
                window.addEventListener("releaseInitialAgentDirectory", () => resolve(), { once: true });
            });
            const fetch = window.fetch.bind(window);
            let stream = 0;
            let pausedStream = 0;
            window.addEventListener("pauseAgentReportRead", () => {
                pausedStream = stream;
            });
            window.fetch = async (input, options) => {
                const signal = options?.signal;
                if (typeof input !== "string") return fetch(input, options);
                const url = new URL(input, location.origin);
                if (url.pathname === sessionPath && url.searchParams.get("archived") === "false") {
                    const response = await fetch(input, options);
                    if (response.ok && (await response.clone().json()).data.items.length === 0) {
                        observeInitial();
                        await initialDirectoryRelease;
                    }
                    return response;
                }
                if (!input.endsWith("/events/stream") || !signal) {
                    return fetch(input, options);
                }
                const id = ++stream;
                observe(id, false);
                const cancelled = new Promise<void>((resolve) =>
                    signal.addEventListener(
                        "abort",
                        () => {
                            observe(id, true);
                            resolve();
                        },
                        { once: true },
                    ),
                );
                const response = await fetch(input, options);
                if (response.ok && response.body) {
                    const body = response.body.pipeThrough(
                        new TransformStream<Uint8Array, Uint8Array>({
                            async transform(chunk, controller) {
                                if (id === pausedStream) {
                                    await cancelled;
                                } else {
                                    controller.enqueue(chunk);
                                }
                            },
                        }),
                    );
                    Object.defineProperty(response, "body", { value: body });
                }
                return response;
            };
        }, `${workspace}/agent/sessions`);
        await view.goto(`/tests/agent-strict-fixture.html?workspaceId=${scope.workspaceId}`);
        await expect(view.getByRole("button", { name: "New conversation", exact: true })).toBeEnabled();
        // First obtain the real empty list response and hold it; after a successful submit, the conversation
        // directory should be re-queried even if the old query is still undelivered.
        await initialList.promise;
        const title = "Private revocation conversation";
        const sessionId = await newAgentSession(view, title);
        await view.evaluate(() => window.dispatchEvent(new Event("releaseInitialAgentDirectory")));
        const detailPath = `${workspace}/agent/sessions/${sessionId}`;
        const historyPath = `${detailPath}/turns`;
        const historyRead = (response: BrowserResponse) => {
            const url = new URL(response.url());
            return (
                response.request().method() === "GET" &&
                url.pathname === historyPath &&
                url.searchParams.get("page") === "1" &&
                url.searchParams.get("size") === "100"
            );
        };
        const message = view.getByRole("textbox", { name: "Message", exact: true });
        const send = view.getByRole("button", { name: "Send", exact: true });
        const refresh = view.getByRole("button", { name: "Refresh conversation", exact: true });
        const card = view.getByRole("region", { name: "Run status" });

        output = {
            reply: "The private Agent proposes a queued smoke run.",
            proposal: { type: "TRIGGER_PLAN", planId: savedPlan.id, planRevision: savedPlan.revision },
        };
        await message.fill("Execute the saved plan once");
        await send.click();
        const stream = view.waitForResponse((response) => response.url().endsWith("/events/stream"));
        await view.getByRole("button", { name: "Confirm run saved plan" }).click();
        expect((await stream).status()).toBe(200);
        await expect(card).toContainText("ENQUEUED");
        await expect(card).toContainText("QUEUED");

        const reply = "The private Agent proposes a distinct plan.";
        const proposal = view.getByRole("button", { name: "Confirm save plan" });
        output = { reply, proposal: { type: "SAVE_PLAN", plan: { ...plan, name: "Delayed private plan" } } };
        await message.fill("Prepare a distinct private plan");
        await send.click();
        await expect(view.getByText(reply, { exact: true })).toBeVisible();
        await expect(proposal).toBeVisible();

        // Simulate an ordinary transport error on turn read; the conversation's old body is still readable,
        // then explicitly restore history to verify permission decisions do not depend on that fault.
        const offline = (url: URL) => url.pathname === historyPath;
        await view.route(offline, (route) => route.abort("internetdisconnected"));
        await refresh.click();
        await expect(view.getByRole("alert")).toHaveText("Unable to load conversation data. Retry the request.");
        await expect(view.getByText(reply, { exact: true })).toBeVisible();
        await view.unroute(offline);
        await refresh.click();
        await expect(view.getByRole("alert")).toHaveCount(0);

        await expect(message).toBeEnabled();
        const readableHistory = await member.request.get(historyPath);
        expect(readableHistory.status(), await readableHistory.text()).toBe(200);
        const priorTurns = (await readableHistory.json()).data.items.map((turn: S["AgentTurnDTO"]) => turn.id);
        await membership("VIEWER", "ACTIVE");
        const afterWriteDetail = view.waitForResponse(
            (response) => response.url().endsWith(detailPath) && response.request().method() === "GET",
        );
        const afterWriteHistory = view.waitForResponse(historyRead);
        await message.fill("This member can still read but cannot write");
        const refused = await captureTextResponse(
            view,
            "POST",
            (url) => url.origin === memberOrigin && url.pathname === `${historyPath}/stream`,
            // The denied response triggers two parallel reads; after they deliver responses, uninstall the
            // observing route, so interception switching does not interfere with the same batch of requests.
            () => Promise.all([send.click(), afterWriteDetail, afterWriteHistory]),
        );
        expect(refused.status).toBe(200);
        expect(refused.contentType).toContain("text/event-stream");
        expect(refused.body).toBe('event: error\ndata: {"code": "WORKSPACE_FORBIDDEN"}\n\n');
        expect((await afterWriteDetail).status()).toBe(200);
        const stillReadable = await afterWriteHistory;
        expect(stillReadable.status()).toBe(200);
        expect((await stillReadable.json()).data.items.map((turn: S["AgentTurnDTO"]) => turn.id)).toEqual(priorTurns);
        await acknowledgeOperation(view, "WORKSPACE_FORBIDDEN", "failed");
        await expect(view.getByText(reply, { exact: true })).toBeVisible();
        await membership("EDITOR", "ACTIVE");

        // Delay the real confirmation receipt; confirmation has been committed to the control service, and
        // the client still retains the original digest, request identifier, and confirmed turn.
        const writeReady = Promise.withResolvers<S["AgentTurnSubmit"]>();
        const writeReleased = Promise.withResolvers<void>();
        let submissions = 0;
        let holdHistory = false;
        await view.route(offline, async (route) => {
            const request = route.request();
            if (request.method() === "GET" && holdHistory) {
                await releaseHistory.promise;
            }
            if (request.method() !== "POST" || ++submissions !== 1) {
                await route.continue();
                return;
            }
            const response = await route.fetch();
            expect(response.status(), await response.text()).toBe(200);
            expect((await response.json()).data.receipt.type).toBe("SAVE_PLAN");
            writeReady.resolve(request.postDataJSON());
            await releaseWrite.promise;
            await route.fulfill({ response });
            writeReleased.resolve();
        });
        await message.fill("confirm plan");
        await send.click();
        const original = await writeReady.promise;
        expect(original.expectedProposalId).toBeTruthy();
        const record = () =>
            view.evaluate(() =>
                Object.entries(sessionStorage)
                    .filter(([key]) => key.startsWith("veriq.agent.retry/"))
                    .map(([, value]) => value),
            );
        const stored = await record();
        expect(stored).toEqual([
            expect.stringMatching(new RegExp(`^[a-f0-9]{64}/${original.requestId}/${original.expectedProposalId}$`)),
        ]);

        // Control parallel reads separately during the same refresh: obtain real details before disabling,
        // release the turn request after disabling, then hand back the old successful response.
        const detailReady = Promise.withResolvers<void>();
        const detailReleased = Promise.withResolvers<void>();
        const detailRoute = (url: URL) => url.pathname === detailPath;
        await view.route(detailRoute, async (route) => {
            const response = await route.fetch();
            expect(response.status(), await response.text()).toBe(200);
            expect((await response.json()).data.title).toBe(title);
            detailReady.resolve();
            await releaseDetail.promise;
            await route.fulfill({ response });
            detailReleased.resolve();
        });
        holdHistory = true;
        await refresh.click();
        await detailReady.promise;
        const activeStream = streamStarts.at(-1);
        expect(activeStream).toBeDefined();
        expect(streamAborts).not.toContain(activeStream);
        // Pause the real report stream the browser is consuming, so this turn is clearly delivered denial by
        // history read; the stream can be ungated only through the view's cancellation signal.
        await view.evaluate(() => window.dispatchEvent(new Event("pauseAgentReportRead")));
        const denied = view.waitForResponse((response) => historyRead(response) && response.status() === 403);
        await membership("EDITOR", "DISABLED");
        releaseHistory.resolve();
        const refusal = await denied;
        expect(refusal.request().method()).toBe("GET");
        expect((await refusal.json()).code).toBe("WORKSPACE_FORBIDDEN");
        test.info().annotations.push({ type: "agent-revocation", description: "GET 403 WORKSPACE_FORBIDDEN" });
        await expect(view.getByRole("alert")).toHaveText("WORKSPACE_FORBIDDEN");
        await expect(sessionEntry(view, title)).toHaveCount(0);
        await expect(sessionEntry(view, title, true)).toHaveCount(0);
        await expect(view.getByText(reply, { exact: true })).toHaveCount(0);
        await expect(proposal).toHaveCount(0);
        await expect(message).toHaveCount(0);
        await expect(send).toHaveCount(0);
        await expect(view.getByRole("button", { name: "Archive conversation" })).toHaveCount(0);
        await expect(view.getByRole("button", { name: "New conversation" })).toHaveCount(0);
        await expect(card).toHaveCount(0);
        await expect.poll(() => streamAborts).toContain(activeStream);

        releaseDetail.resolve();
        releaseWrite.resolve();
        await Promise.all([detailReleased.promise, writeReleased.promise]);
        await expect(sessionEntry(view, title)).toHaveCount(0);
        await expect(view.getByText(reply, { exact: true })).toHaveCount(0);
        expect(await record()).toEqual(stored);

        await membership("EDITOR", "ACTIVE");
        const listReady = Promise.withResolvers<void>();
        const releaseList = Promise.withResolvers<void>();
        const collection = (url: URL) => url.pathname === `${workspace}/agent/sessions`;
        await view.route(collection, async (route) => {
            const response = await route.fetch();
            expect(response.status(), await response.text()).toBe(200);
            listReady.resolve();
            await releaseList.promise;
            await route.fulfill({ response });
        });
        const newList = view.waitForResponse((response) => collection(new URL(response.url())));
        await view.getByRole("button", { name: "Retry", exact: true }).click();
        try {
            await listReady.promise;
            await expect(sessionEntry(view, title)).toHaveCount(0);
            await expect(view.getByText(reply, { exact: true })).toHaveCount(0);
        } finally {
            releaseList.resolve();
        }
        expect((await newList).status()).toBe(200);
        await view.unroute(collection);
        await view.unroute(detailRoute);
        await showAgentSessions(view);
        await expect(sessionEntry(view, title)).toBeVisible();
        await expect(view.getByText(reply, { exact: true })).toHaveCount(0);
        expect(submissions).toBe(1);
        const newDetailReady = Promise.withResolvers<void>();
        const releaseNewDetail = Promise.withResolvers<void>();
        await view.route(detailRoute, async (route) => {
            const response = await route.fetch();
            expect(response.status(), await response.text()).toBe(200);
            newDetailReady.resolve();
            await releaseNewDetail.promise;
            await route.fulfill({ response });
        });
        const newHistory = view.waitForResponse(historyRead);
        await selectAgentSession(view, title);
        try {
            await newDetailReady.promise;
            expect((await newHistory).status()).toBe(200);
            await expect(message).toHaveCount(0);
            await expect(proposal).toHaveCount(0);
            await expect(card).toHaveCount(0);
            await expect(view.getByText(reply, { exact: true })).toHaveCount(0);
        } finally {
            releaseNewDetail.resolve();
        }
        await expect(view.getByText(reply, { exact: true })).toBeVisible();
        await view.unroute(detailRoute);
        expect(submissions).toBe(1);
        expect(await record()).toEqual(stored);

        const replay = view.waitForResponse(
            (response) => new URL(response.url()).pathname === historyPath && response.request().method() === "POST",
        );
        await message.fill("confirm plan");
        await send.click();
        const repeated = await replay;
        expect(repeated.status(), await repeated.text()).toBe(200);
        expect(repeated.request().postDataJSON()).toEqual(original);
        expect((await repeated.json()).data.receipt.type).toBe("SAVE_PLAN");
        await expect.poll(record).toEqual([]);
        const plans = await page.request.get(`${workspace}/execution-plans`);
        expect(
            (await plans.json()).data.items.filter(
                (plan: S["ExecutionPlanDTO"]) => plan.name === "Delayed private plan",
            ),
        ).toHaveLength(1);

        // When the report itself is missing or expired only the card collapses and the conversation remains;
        // only after the report really receives workspace denial is the whole workspace view removed.
        const runs = await page.request.get(`${workspace}/runs`);
        const [run] = (await runs.json()).data.items as S["RunDTO"][];
        const reportPath = `${workspace}/runs/${run.id}/report/header`;
        const reportRoute = (url: URL) => url.pathname === reportPath;
        const refreshRun = card.getByRole("button", { name: "Refresh run status" });
        // A stream authorization frame without a generation only indicates report consumption was interrupted;
        // it cannot be used to infer that the current workspace and private conversation lose read permission
        // together.
        const streamRoute = (url: URL) => url.pathname === `${workspace}/runs/${run.id}/events/stream`;
        await view.route(streamRoute, (route) =>
            route.fulfill({ contentType: "text/event-stream", body: "event: authorization\ndata: {}\n\n" }),
        );
        await refreshRun.click();
        await expect(card.getByRole("alert")).toHaveText("REPORT_ACCESS_CHANGED");
        await expect(view.getByText(reply, { exact: true })).toBeVisible();
        await view.unroute(streamRoute);

        const absentRun = new URL(`${workspace}/runs/${crypto.randomUUID()}/report/header`, memberOrigin).href;
        await view.route(reportRoute, async (route) => {
            const response = await route.fetch({ url: absentRun });
            expect(response.status(), await response.text()).toBe(404);
            expect((await response.json()).code).toBe("RUN_NOT_FOUND");
            await route.fulfill({ response });
        });
        await refreshRun.click();
        await expect(card.getByRole("alert")).toHaveText("RUN_NOT_FOUND");
        await expect(card.getByText("QUEUED", { exact: true })).toHaveCount(0);
        await expect(view.getByText(reply, { exact: true })).toBeVisible();
        await view.unroute(reportRoute);

        // Expiry uses the standard 410 Problem fixture, avoiding rewriting real run evidence in the database or
        // triggering repository maintenance flows.
        await view.route(reportRoute, (route) =>
            route.fulfill({ status: 410, json: { code: "REPORT_EXPIRED", message: "Report metadata expired." } }),
        );
        await refreshRun.click();
        await expect(card.getByRole("alert")).toHaveText("REPORT_EXPIRED");
        await expect(view.getByText(reply, { exact: true })).toBeVisible();
        await view.unroute(reportRoute);

        await membership("EDITOR", "DISABLED");
        const deniedReport = view.waitForResponse(
            (response) => reportRoute(new URL(response.url())) && response.status() === 403,
        );
        await refreshRun.click();
        expect((await (await deniedReport).json()).code).toBe("WORKSPACE_FORBIDDEN");
        await expect(view.getByRole("alert")).toHaveText("WORKSPACE_FORBIDDEN");
        await expect(card).toHaveCount(0);
        await expect(view.getByText(reply, { exact: true })).toHaveCount(0);
        await expect(sessionEntry(view, title)).toHaveCount(0);
    } finally {
        releaseDetail.resolve();
        releaseWrite.resolve();
        releaseHistory.resolve();
        await member.close();
    }
});

/**
 * The server hides unreadable conversations with the same private-ownership error; the page removes only the
 * selected item that received that denial and still allows opening other own threads.
 */
test("R15 fix1 keeps a private session retry within its original filter", async ({ page, browser }) => {
    const member = await browser.newContext({ baseURL: memberOrigin });
    try {
        const { scope, workspace } = await agentMember(page, member, "conversation-privacy-r15");
        const foreign = await page.request.post(`${workspace}/agent/sessions`, {
            headers: scope.headers,
            data: { title: "Owner private session" },
        });
        expect(foreign.status(), await foreign.text()).toBe(201);
        const foreignId = ((await foreign.json()).data as S["AgentSessionDTO"]).id;
        const view = await member.newPage();
        await view.goto(`/tests/agent-strict-fixture.html?workspaceId=${scope.workspaceId}`);
        const retained = "Retained member session";
        const removed = "Rejected member session";
        const archived = "Archived member session";
        await newAgentSession(view, archived);
        await view.getByRole("button", { name: "Archive conversation", exact: true }).click();
        await view
            .getByRole("dialog", { name: "Archive conversation", exact: true })
            .getByRole("button", { name: "Archive conversation", exact: true })
            .click();
        await expect(sessionEntry(view, archived, true)).toHaveCount(0);
        await newAgentSession(view, retained);
        const retainedReply = "The authorized member session remains readable.";
        output = { reply: retainedReply };
        await view.getByRole("textbox", { name: "Message", exact: true }).fill("Assess the retained member session");
        await view.getByRole("button", { name: "Send", exact: true }).click();
        await expect(view.getByText(retainedReply, { exact: true })).toBeVisible();
        const removedId = await newAgentSession(view, removed);
        const target = `${workspace}/agent/sessions/${removedId}`;
        const listEntry = (title: string) => sessionEntry(view, title);
        await showAgentSessions(view);
        await expect(listEntry(retained)).toBeVisible();
        await expect(listEntry(removed)).toBeVisible();
        await agentSessionPicker(view).press("Escape");
        await expect(view.getByText("No messages yet.")).toBeVisible();

        // The read is redirected to the Owner's private conversation to obtain a real service-level denial;
        // the selected item still attributes this error to the original request path.
        await view.route(
            (url) => url.pathname === target,
            async (route) => {
                const response = await route.fetch({
                    url: new URL(`${workspace}/agent/sessions/${foreignId}`, memberOrigin).href,
                });
                expect(response.status(), await response.text()).toBe(404);
                expect((await response.json()).code).toBe("AGENT_SESSION_NOT_FOUND");
                await route.fulfill({ response });
            },
        );
        await view.getByRole("button", { name: "Refresh conversation" }).click();
        await expect(view.getByRole("alert")).toHaveText("AGENT_SESSION_NOT_FOUND");
        await showAgentSessions(view);
        await expect(listEntry(removed)).toHaveCount(0);
        await expect(sessionEntry(view, removed, true)).toHaveCount(0);
        await expect(listEntry(retained)).toBeVisible();
        await listEntry(retained).click();
        await expect(sessionEntry(view, retained, true)).toBeVisible();
        await expect(view.getByText(retainedReply, { exact: true })).toBeVisible();
        await expect(listEntry(removed)).toHaveCount(0);

        // The original restoration updates only the original filter and must not feed unfiltered data into the
        // current result, nor cancel or duplicate the in-flight new filter request.
        const activeList = Promise.withResolvers<void>();
        const archiveList = Promise.withResolvers<void>();
        const activeReleased = Promise.withResolvers<void>();
        const releaseActive = Promise.withResolvers<void>();
        const releaseArchive = Promise.withResolvers<void>();
        let filteredArchiveReads = 0;
        await view.route(
            (url) => url.pathname === `${workspace}/agent/sessions`,
            async (route) => {
                const params = new URL(route.request().url()).searchParams;
                expect(params.get("page")).toBe("1");
                expect(params.get("size")).toBe("100");
                const response = await route.fetch();
                expect(response.status(), await response.text()).toBe(200);
                if (params.get("archived") === "true" && params.get("q") === archived) {
                    expect((await response.json()).data.items.map((item: S["AgentSessionDTO"]) => item.title)).toEqual([
                        archived,
                    ]);
                    filteredArchiveReads++;
                    archiveList.resolve();
                    await releaseArchive.promise;
                } else if (params.get("archived") === "false" && params.get("q") === null) {
                    activeList.resolve();
                    await releaseActive.promise;
                }
                await route.fulfill({ response });
                if (params.get("archived") === "false" && params.get("q") === null) activeReleased.resolve();
            },
        );
        try {
            await showAgentSessions(view);
            await view.getByRole("button", { name: "Retry", exact: true }).click();
            await activeList.promise;
            await view.getByRole("button", { name: "Archived conversations", exact: true }).click();
            await agentSessionPicker(view).fill(archived);
            await archiveList.promise;
            const beforeRecovery = filteredArchiveReads;
            releaseActive.resolve();
            await activeReleased.promise;
            await expect(view.getByRole("alert")).toHaveCount(0);
            expect(beforeRecovery).toBe(1);
            expect(filteredArchiveReads).toBe(beforeRecovery);
            await expect(listEntry(retained)).toHaveCount(0);
            await expect(listEntry(removed)).toHaveCount(0);
            await expect(listEntry(archived)).toHaveCount(0);
            releaseArchive.resolve();
            await expect(listEntry(archived)).toBeVisible();
            await expect(view.getByRole("alert")).toHaveCount(0);
            await expect(agentSessionPicker(view)).toHaveValue(archived);
            expect(filteredArchiveReads).toBe(beforeRecovery);
            await expect(listEntry(retained)).toHaveCount(0);
            await expect(listEntry(removed)).toHaveCount(0);
        } finally {
            releaseActive.resolve();
            releaseArchive.resolve();
        }
    } finally {
        await member.close();
    }
});

for (const status of ["ACTIVE", "DISABLED"] as const) {
    /**
     * Project only the desktop host's ordinary errors at the stream-open boundary, while report re-verification
     * continues with the real employee Cookie, observing admission failure and read-right loss separately.
     */
    test(`R15 fix1 verifies Desktop stream status projection with a real report GET when ${status}`, async ({
        page,
        browser,
    }) => {
        test.info().annotations.push({ type: "browser", description: browser.version() });
        const member = await browser.newContext({ baseURL: memberOrigin });
        const streamStarted = Promise.withResolvers<void>();
        const releaseStream = Promise.withResolvers<void>();
        try {
            const { scope, workspace, userId, membership } = await agentMember(page, member, `r15-stream-${status}`);
            const { savedPlan } = await queueableAgentPlan(page, scope, workspace, userId);
            const view = await member.newPage();
            await view.exposeFunction("holdAgentDesktopOpen", () => {
                streamStarted.resolve();
                return releaseStream.promise;
            });
            await view.addInitScript(() => {
                const holdOpen = (window as Window & { holdAgentDesktopOpen?: () => Promise<void> })
                    .holdAgentDesktopOpen;
                if (!holdOpen) {
                    throw new Error("Missing Desktop open test gate.");
                }
                const fetch = window.fetch.bind(window);
                window.fetch = async (input, options) => {
                    if (typeof input === "string" && input.endsWith("/events/stream")) {
                        await holdOpen();
                        options?.signal?.throwIfAborted();
                        throw new Error("Error invoking remote method 'streamOpen': Error: WORKSPACE_FORBIDDEN");
                    }
                    return fetch(input, options);
                };
            });
            await view.goto(`/tests/agent-strict-fixture.html?workspaceId=${scope.workspaceId}`);
            const title = "Desktop status projection conversation";
            const sessionId = await newAgentSession(view, title);
            const detailPath = `${workspace}/agent/sessions/${sessionId}`;
            const reply = "The member may confirm a report-producing run.";
            output = {
                reply,
                proposal: { type: "TRIGGER_PLAN", planId: savedPlan.id, planRevision: savedPlan.revision },
            };
            await view.getByRole("textbox", { name: "Message", exact: true }).fill("Execute the saved plan once");
            await view.getByRole("button", { name: "Send", exact: true }).click();
            await expect(view.getByText(reply, { exact: true })).toBeVisible();
            const confirmation = view.waitForResponse((response) => response.url().endsWith("/confirm"));
            const detail = view.waitForResponse((response) => response.url().endsWith(detailPath));
            const history = view.waitForResponse(
                (response) =>
                    new URL(response.url()).pathname.endsWith(`${detailPath}/turns`) &&
                    response.request().method() === "GET",
            );
            await view.getByRole("button", { name: "Confirm run saved plan" }).click();
            const confirmed = await confirmation;
            expect(confirmed.status(), await confirmed.text()).toBe(200);
            const runId = (await confirmed.json()).data.receipt.runId;
            expect((await detail).status()).toBe(200);
            expect((await history).status()).toBe(200);
            const card = view.getByRole("region", { name: "Run status" });
            await expect(card).toContainText("QUEUED");
            await streamStarted.promise;

            const checks: BrowserResponse[] = [];
            view.on("response", (response) => {
                if (response.url().endsWith(`${workspace}/runs/${runId}/report/header`)) {
                    checks.push(response);
                }
            });
            if (status === "DISABLED") {
                await membership("EDITOR", status);
            }
            releaseStream.resolve();
            if (status === "ACTIVE") {
                await expect(card.getByRole("alert")).toHaveText("WORKSPACE_FORBIDDEN");
                await expect.poll(() => checks.map((response) => response.status())).toEqual([200]);
                await expect(card.getByText("QUEUED", { exact: true })).toHaveCount(0);
                await expect(view.getByText(reply, { exact: true })).toBeVisible();
                await expect(sessionEntry(view, title)).toBeVisible();
            } else {
                await expect.poll(() => checks.map((response) => response.status())).toEqual([403]);
                expect((await checks[0].json()).code).toBe("WORKSPACE_FORBIDDEN");
                await expect(view.getByRole("alert")).toHaveText("WORKSPACE_FORBIDDEN");
                await expect(card).toHaveCount(0);
                await expect(view.getByText(reply, { exact: true })).toHaveCount(0);
                await expect(sessionEntry(view, title)).toHaveCount(0);
            }
        } finally {
            releaseStream.resolve();
            await member.close();
        }
    });
}

for (const status of ["ACTIVE", "DISABLED"] as const) {
    /**
     * Real saving of settings requires admin permission, while subsequent reading needs only read permission.
     * The mounted administrator control is actually rejected by the server's current permission.
     */
    test(`R15 fix1 settings save verifies VIEW after a real permission denial when ${status}`, async ({
        page,
        browser,
    }) => {
        const member = await browser.newContext({ baseURL: memberOrigin });
        try {
            const { scope, workspace, membership } = await agentMember(page, member, `r15-settings-${status}`, "ADMIN");
            const view = await member.newPage();
            await view.goto(`/tests/agent-strict-fixture.html?workspaceId=${scope.workspaceId}`);
            const title = "Settings permission conversation";
            await newAgentSession(view, title);
            const reply = "The member previously read this private response.";
            output = { reply };
            await view.getByRole("textbox", { name: "Message", exact: true }).fill("Assess settings without writes");
            await view.getByRole("button", { name: "Send", exact: true }).click();
            await expect(view.getByText(reply, { exact: true })).toBeVisible();
            await view.getByRole("button", { name: "Model settings", exact: true }).click();
            await view.getByRole("combobox", { name: "Workspace default provider", exact: true }).click();
            await view.getByRole("option", { name: "No default provider", exact: true }).click();
            const save = view.getByRole("button", { name: "Save model settings", exact: true });
            await expect(save).toBeEnabled();

            await membership(status === "ACTIVE" ? "VIEWER" : "ADMIN", status);
            const settingsPath = `${workspace}/agent/settings`;
            const checks: BrowserResponse[] = [];
            const writes: BrowserResponse[] = [];
            view.on("response", (response) => {
                if (response.url().endsWith(settingsPath)) {
                    (response.request().method() === "GET" ? checks : writes).push(response);
                }
            });
            await save.click();
            await expect.poll(() => writes.map((response) => response.status())).toEqual([403]);
            expect((await writes[0].json()).code).toBe("WORKSPACE_FORBIDDEN");
            await acknowledgeOperation(view, "WORKSPACE_FORBIDDEN", "failed");
            // Revoking permissions on the shared observer reclaims the cache and triggers a header re-read;
            // every time must check the current permission, not replace authorization verification with fixed
            // request counts.
            await expect
                .poll(
                    () =>
                        checks.length > 0 &&
                        checks.every((response) => response.status() === (status === "ACTIVE" ? 200 : 403)),
                )
                .toBe(true);
            if (status === "ACTIVE") {
                const settings = view.getByRole("dialog", { name: "Model settings", exact: true });
                await settings.getByRole("button", { name: "Close", exact: true }).click();
                await expect(settings).toBeHidden();
                await expect(view.getByText(reply)).toBeVisible();
                await expect(sessionEntry(view, title)).toBeVisible();
            } else {
                expect((await checks[0].json()).code).toBe("WORKSPACE_FORBIDDEN");
                await expect(view.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
                await expect(view.getByText(reply)).toHaveCount(0);
                await expect(sessionEntry(view, title)).toHaveCount(0);
                await expect(save).toHaveCount(0);

                // After restoring the administrator, still retry through the original workspace to regain real
                // read permission; the old denial and unsaved draft cannot overwrite the new-generation session
                // and settings.
                await membership("ADMIN", "ACTIVE");
                const recoveredSettings = view.waitForResponse(
                    (response) =>
                        response.url().endsWith(settingsPath) &&
                        response.request().method() === "GET" &&
                        response.status() === 200,
                );
                await view.getByRole("button", { name: "Retry", exact: true }).click();
                const reloadedSettings = (await (await recoveredSettings).json()).data as S["AgentSettingsDTO"];
                expect(reloadedSettings.defaultProviderId).not.toBeNull();
                await showAgentSessions(view);
                await expect(sessionEntry(view, title)).toBeVisible();
                await selectAgentSession(view, title);
                await expect(view.getByText(reply, { exact: true })).toBeVisible();
                const controls = view.getByRole("button", { name: "Model settings", exact: true });
                await expect(controls).toBeEnabled();
                await controls.click();
                const restoredDialog = view.getByRole("dialog", { name: "Model settings", exact: true });
                await expect(
                    restoredDialog.getByRole("combobox", { name: "Workspace default provider", exact: true }),
                ).toHaveValue("Conversation emulator · emulator");
                await expect(
                    restoredDialog.getByRole("button", { name: "Save model settings", exact: true }),
                ).toBeDisabled();
                await restoredDialog.getByRole("button", { name: "Close", exact: true }).click();
            }
            expect(writes).toHaveLength(1);
        } finally {
            await member.close();
        }
    });
}

/**
 * When an already successfully committed old model-settings receipt arrives late, the independent actual
 * read denial governs; the withdrawn private interface must not be republished.
 */
for (const read of ["settings", "sessions"] as const) {
    const name =
        read === "settings"
            ? "R15 ignores a successful settings save delivered after a real read denial"
            : "R15 session read denial also revokes an in-flight model settings form";
    test(name, async ({ page, browser }) => {
        const member = await browser.newContext({ baseURL: memberOrigin });
        const settingsReadStarted = Promise.withResolvers<void>();
        const releaseSettingsRead = Promise.withResolvers<void>();
        const stored = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const writeEnded = Promise.withResolvers<void>();
        let cancelled = false;
        try {
            const key = read === "settings" ? "r15-settings-late-save" : "r15-settings-late-save-sessions";
            const { scope, workspace, membership } = await agentMember(page, member, key, "ADMIN");
            const view = await member.newPage();
            const settingsPath = `${workspace}/agent/settings`;
            const sessionsPath = `${workspace}/agent/sessions`;
            await view.exposeFunction("recordSettingsWriteAbort", () => {
                cancelled = true;
            });
            await view.addInitScript((path) => {
                const observeAbort = (window as Window & { recordSettingsWriteAbort: () => void })
                    .recordSettingsWriteAbort;
                const fetch = window.fetch.bind(window);
                window.fetch = (input, options) => {
                    if (typeof input !== "string" || !input.endsWith(path) || options?.method !== "PUT") {
                        return fetch(input, options);
                    }
                    options.signal?.addEventListener("abort", observeAbort, { once: true });
                    // Record the cancellation signal the application sends while still allowing the committed
                    // settings write to deliver its response, verifying the application discards results from a
                    // stale authorization generation.
                    return fetch(input, { ...options, signal: undefined });
                };
            }, settingsPath);
            await view.goto(`/tests/agent-strict-fixture.html?workspaceId=${scope.workspaceId}`);
            await view.bringToFront();
            const title = "Conversation before revoking settings";
            await newAgentSession(view, title);
            const reply = "Private reply before the delayed settings write.";
            output = { reply };
            await view.getByRole("textbox", { name: "Message", exact: true }).fill("Read before changing the model");
            await view.getByRole("button", { name: "Send", exact: true }).click();
            await expect(view.getByText(reply, { exact: true })).toBeVisible();
            const modelState = view.locator(".vq-agent-model-trigger .vq-agent-status");
            await expect(modelState).toHaveText("Ready");
            await view.getByRole("button", { name: "Model settings", exact: true }).click();
            const settings = view.getByRole("dialog", { name: "Model settings", exact: true });
            await expect(settings.getByText("Inherits workspace default", { exact: true })).toBeVisible();
            const provider = settings.getByRole("combobox", { name: "Workspace default provider", exact: true });
            await provider.click();
            await view.getByRole("option", { name: "No default provider", exact: true }).click();
            const save = settings.getByRole("button", { name: "Save model settings", exact: true });
            if (read === "sessions") {
                await view.route(
                    (url) => url.pathname.startsWith(`${workspace}/agent/`) && url.pathname !== settingsPath,
                    async (route) => {
                        if (route.request().method() === "GET") {
                            const isSessions = new URL(route.request().url()).pathname === sessionsPath;
                            await (isSessions ? settingsReadStarted.promise : releaseSettingsRead.promise);
                        }
                        await route.continue();
                    },
                );
            }
            await view.route(
                (url) => url.pathname === settingsPath,
                async (route) => {
                    if (route.request().method() !== "PUT") {
                        if (read === "sessions") {
                            settingsReadStarted.resolve();
                            await releaseSettingsRead.promise;
                        }
                        return route.continue();
                    }
                    try {
                        const response = await route.fetch();
                        expect(response.status()).toBe(200);
                        expect((await response.json()).data.providerStatus).toBe("UNCONFIGURED");
                        stored.resolve();
                        await release.promise;
                        await route.fulfill({ response });
                    } finally {
                        writeEnded.resolve();
                    }
                },
            );
            await save.click();
            await stored.promise;
            await membership("ADMIN", "DISABLED");
            const denialPath = read === "settings" ? settingsPath : sessionsPath;
            const denied = view.waitForResponse(
                (response) => new URL(response.url()).pathname === denialPath && response.request().method() === "GET",
            );
            const triggerRead =
                read === "settings"
                    ? view.evaluate(() =>
                          (window as Window & { refetchAgentSettings: () => Promise<void> }).refetchAgentSettings(),
                      )
                    : view.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
            const [denial] = await Promise.all([denied, triggerRead]);
            expect(denial.status()).toBe(403);
            expect((await denial.json()).code).toBe("WORKSPACE_FORBIDDEN");
            await expect(settings).toBeHidden();
            await expect(modelState).toHaveCount(0);
            await expect(view.getByRole("button", { name: "Model settings", exact: true })).toBeDisabled();
            await expect(view.getByRole("alert")).toHaveText("WORKSPACE_FORBIDDEN");
            await expect(view.getByText(reply, { exact: true })).toHaveCount(0);
            await expect(sessionEntry(view, title)).toHaveCount(0);
            await expect(save).toHaveCount(0);
            await expect.poll(() => cancelled).toBe(true);
            if (read === "sessions") {
                // The conversation directory denial has already removed the settings state and form; the
                // settings read is still blocked by the latch, used to verify linked revocation within the workspace.
                releaseSettingsRead.resolve();
            }

            const delivered = view.waitForResponse(
                (response) =>
                    new URL(response.url()).pathname === settingsPath && response.request().method() === "PUT",
            );
            release.resolve();
            await writeEnded.promise;
            expect((await delivered).status()).toBe(200);
            await expect.poll(() => cancelled).toBe(true);
            await expect(settings).toBeHidden();
            await expect(modelState).toHaveCount(0);
            await expect(view.getByRole("button", { name: "Model settings", exact: true })).toBeDisabled();
            await expect(view.getByRole("alert")).toHaveText("WORKSPACE_FORBIDDEN");
            await expect(view.getByRole("dialog", { name: "Operation succeeded", exact: true })).toHaveCount(0);
            await expect(view.getByText(reply, { exact: true })).toHaveCount(0);
            await expect(save).toHaveCount(0);

            await membership("ADMIN", "ACTIVE");
            const restored = view.waitForResponse(
                (response) =>
                    new URL(response.url()).pathname === settingsPath && response.request().method() === "GET",
            );
            await view.getByRole("button", { name: "Retry", exact: true }).click();
            const freshSettings = await restored;
            expect(freshSettings.status()).toBe(200);
            expect((await freshSettings.json()).data.providerStatus).toBe("UNCONFIGURED");
            const modelControl = view.getByRole("button", { name: "Model settings", exact: true });
            await expect(modelControl).toBeEnabled();
            await expect(modelState).toHaveText("Unconfigured");
            await selectAgentSession(view, title);
            await expect(view.getByText(reply, { exact: true })).toBeVisible();
            await modelControl.click();
            await expect(provider).toHaveValue("No default provider");
            await expect(save).toBeDisabled();
        } finally {
            settingsReadStarted.resolve();
            releaseSettingsRead.resolve();
            release.resolve();
            await member.close();
        }
    });
}

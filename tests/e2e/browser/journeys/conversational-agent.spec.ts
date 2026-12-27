import { createWorkspace, loginSession, expectFailure } from "../support/control-session";
import { installed } from "../support/install-console";
import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { origin as testOrigin } from "../support/editor-fixture";
/**
 * The browser accesses the current workspace through a real employee session; model responses are produced
 * only at the approved local protocol boundary, and plans, receipts, and reports are all persisted by real
 * services.
 */
import { chooseWorkspace, workspacePicker } from "../support/console-controls";
import { planAssets } from "../support/plan-assets";
import { createServer } from "node:http";
import type { Server } from "node:http";
import {
    test,
    expect,
    type BrowserContext,
    type Page,
    type Response as BrowserResponse,
} from "../../support/interactive-test";
import type { PlatformComponents } from "@veriq/contracts";
import { acknowledgeOperation, editorScope, type EditorScope } from "../support/editor-fixture";
import { captureTextResponse } from "../support/capture-text-response";

type S = PlatformComponents["schemas"];
const modelPort = Number(process.env.VERIQ_TEST_MODEL_PORT ?? "18890");
let model: Server;
type ModelInput = { stream?: boolean; messages: { role: string }[]; tools?: unknown };
let simulate: ((input: ModelInput, res: import("node:http").ServerResponse) => Promise<void>) | undefined;
let output: { reply: string; proposal?: unknown };
let modelCalls = 0;
let hold: { entered: () => void; released: Promise<void> } | undefined;

test.beforeAll(async ({ request }) => {
    await installed({ request });
    model = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        let input: ModelInput;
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
        if (simulate) return simulate(input, response);
        // Some compatible endpoints send a single JSON reply even when streaming is requested.
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
            JSON.stringify({
                ...meta,
                object: "chat.completion",
                choices: [
                    {
                        index: 0,
                        finish_reason: "stop",
                        message: {
                            role: "assistant",
                            content: output.proposal ? JSON.stringify(output) : output.reply,
                        },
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
    return ((await result.json()) as S["ProviderDTO"]).id;
}

/**
 * Reuse the control service's published resources and queued device fixtures, verifying subsequent
 * conversation writes and report authorization through real workspace APIs.
 */
async function agentAssets(page: Page, scope: EditorScope) {
    const { environment, suite, runtimeId } = await planAssets(page, scope);
    return { environmentVersionId: environment.version.id, suiteVersionId: suite.version.id, runtimeId };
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
    const base = "/api/v1/workspaces/" + scope.workspaceId;
    const providerId = await provider(page, scope.workspaceId, scope.headers);
    await page.goto("/workspaces?tab=agent-settings&workspaceId=" + scope.workspaceId);
    await page.getByRole("combobox", { name: "Workspace default provider", exact: true }).click();
    await page.getByRole("option", { name: "Conversation emulator emulator", exact: true }).click();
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
    await page.getByRole("banner").getByRole("button", { name: "Open Agent window", exact: true }).click();
    await expect(page.getByRole("button", { name: "New conversation", exact: true })).toBeVisible();
    const { environmentVersionId, suiteVersionId, runtimeId } = await agentAssets(page, scope);
    const plan = {
        name: "Conversation smoke",
        variables: {},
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
    await expect(page.getByText("Payment is outside this smoke plan.", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Plan preview" })).toContainText("Conversation smoke");
    expect((await (await page.request.get(`${base}/execution-plans`)).json()).items).toHaveLength(0);
    await page.getByRole("button", { name: "Confirm save plan" }).click();
    await expect(page.getByText("Plan saved", { exact: true })).toBeVisible();
    const [saved] = (await (await page.request.get(`${base}/execution-plans`)).json()).items;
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
        lostTurn = (await response.json()) as S["AgentTurnDTO"];
        expect(lostTurn.receipt).toMatchObject({ decision: "ENQUEUED" });
        await route.abort();
    });
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("confirm run");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await acknowledgeOperation(page, "Unable to complete the request. Try again", "failed");
    const sessionList = await page.request.get(`${base}/agent/sessions`);
    const sessionId = (await sessionList.json()).items[0].id;
    output = {
        reply: "A second client proposes another run.",
        proposal: { type: "TRIGGER_PLAN", planId: saved.id, planRevision: saved.revision },
    };
    const newer = await page.request.post(`${base}/agent/sessions/${sessionId}/turns`, {
        headers: scope.headers,
        data: { requestId: crypto.randomUUID(), text: "Queue a second run from the other client" },
    });
    expect(newer.status(), await newer.text()).toBe(200);
    const replacement = (await newer.json()).id;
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
    await expect(page.getByText(/Model unavailable/)).toHaveCount(0);
    await expect(page.getByText("No AI Provider configured", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "New conversation", exact: true })).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveCount(0);
    const configuredAgain = await page.request.put(`${base}/agent/settings`, {
        headers: scope.headers,
        data: { defaultProviderId: providerId, agentProviderId: null },
    });
    expect(configuredAgain.status()).toBe(200);
    // The latest session and its Run subscription are restored during startup.
    const stream = page.waitForRequest((request) => request.url().endsWith("/events/stream"));
    await page.reload();
    await expect(page.getByRole("button", { name: "New conversation", exact: true })).toBeVisible();
    await expectSelectedSession(page, "Smoke history");
    await expect(page.getByText("A second client proposes another run.", { exact: true })).toBeVisible();
    const replay = page.waitForResponse(
        (response) => response.url().endsWith("/turns") && response.request().method() === "POST",
    );
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("confirm run");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const repeated = await replay;
    expect(repeated.status(), await repeated.text()).toBe(200);
    expect(repeated.request().postDataJSON()).toEqual(lost);
    expect(await repeated.json()).toEqual(lostTurn);
    expect((await (await page.request.get(`${base}/runs`)).json()).items).toHaveLength(1);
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
    expect((await authorized.json()).run.id).toBe(runId);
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
    await expect(page.getByText("Payment is outside this smoke plan.", { exact: true })).toBeVisible();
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
    await detail.getByRole("cell", { name: plan.name, exact: true }).getByText(plan.name, { exact: true }).hover();
    await expect(page.getByRole("tooltip")).toHaveText(saved.id);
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
    const second = await createWorkspace(page.request, first.headers, {
        key: `conversation-second-${crypto.randomUUID()}`,
        name: "Second conversation Workspace",
    });
    const secondId = second.workspaceId;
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
        const sessions = (await (await page.request.get(`${base}/sessions`)).json()).items;
        const history = `${base}/sessions/${sessions[0].id}/turns`;
        await expect
            .poll(async () => (await (await page.request.get(history)).json()).items[0]?.reply)
            .toBe("Private delayed reply.");
        await showAgentSessions(page);
        const directory = page.getByRole("searchbox", { name: "Search conversations", exact: true });
        await directory.fill("Private conversation");
        await expect(page.getByText("No conversations found", { exact: true })).toBeVisible();
        await expect(sessionEntry(page, "Private conversation")).toHaveCount(0);
        await directory.press("Escape");
        // The account-wide inbox can alert about the first workspace while the second is open.
        // Verify both absence and restoration inside the conversation, independent of alert timing.
        const agent = page.getByRole("dialog", { name: "Agent", exact: true });
        await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", secondId);
        await expect(agent.getByText("Choose or create a conversation.", { exact: true })).toBeVisible();
        await expect(agent).not.toContainText("Private delayed reply.");
        await chooseWorkspace(page, first.workspaceId);
        await selectAgentSession(page, "Private conversation");
        await expect(agent.getByText("Private delayed reply.", { exact: true })).toBeVisible();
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
    await expectSelectedSession(page, "Replay safe");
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
    const turns = (await persisted.json()).items as S["AgentTurnDTO"][];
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
    const data = (await listed.json()) as S["AgentTurnDTOPageEnvelope"]["data"];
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
    key += "-" + crypto.randomUUID().slice(0, 8);
    const scope = await editorScope(owner, key);
    const workspace = `/api/v1/workspaces/${scope.workspaceId}`;
    const email = `${key}@example.com`;
    const password = "Authorization member 123!";
    const user = await owner.request.post("/api/v1/admin/users", {
        headers: scope.headers,
        data: { email, displayName: "Authorization member", password, systemAdmin: false },
    });
    expect(user.status(), await user.text()).toBe(201);
    const userId: string = (await user.json()).id;
    const { headers } = await loginSession(member.request, memberOrigin, { email, password });
    const invite = await owner.request.post(`${workspace}/invitations`, {
        headers: scope.headers,
        data: { email, role },
    });
    expect(invite.status(), await invite.text()).toBe(201);
    const fragment = new URL((await invite.json()).invitationUrl).hash;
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
        const directory = await owner.request.get(`${workspace}/members`, { params: { userId } });
        expect(directory.status()).toBe(200);
        const { items } = await directory.json();
        expect(items).toEqual([expect.objectContaining({ userId, revision: expect.any(Number) })]);
        const expectedRevision: number = items[0].revision;
        const response = await owner.request.put(`${workspace}/members/${userId}`, {
            headers: scope.headers,
            data: { role, status, expectedRevision },
        });
        expect(response.status(), await response.text()).toBe(200);
        expect(await response.json()).toMatchObject({ userId, role, status, revision: expectedRevision + 1 });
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
        const picker = agentSessionPicker(page);
        await picker.click();
        await picker.fill(title);
        const option = page.getByRole("listbox").getByRole("option", { name: title, exact: true });
        // Restoring the latest authorized session can close the popup during the search.
        await expect(option.or(sessionEntry(page, title, true))).toBeVisible();
        if (await option.isVisible()) await option.click();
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
    const session = (await created.json()) as S["AgentSessionDTO"];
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
async function queueableAgentPlan(owner: Page, scope: EditorScope, workspace: string) {
    // The enrolled service device is already shared with this isolated workspace.
    // Only its real owner may change sharing and such a change would clear trust.
    const assets = await agentAssets(owner, scope);
    const plan = {
        name: "Private Agent plan",
        variables: {},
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
    const savedPlan = (await saved.json()) as S["ExecutionPlanDTO"];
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
    const { plan, savedPlan } = await queueableAgentPlan(page, scope, workspace);
    const replacement = await page.request.post(`${workspace}/execution-plans`, {
        headers: scope.headers,
        data: { ...plan, name: "Replacement Agent plan", variables: {} },
    });
    expect(replacement.status(), await replacement.text()).toBe(201);
    const nextPlan = (await replacement.json()) as S["ExecutionPlanDTO"];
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
        // A superseded refetch may be aborted after the headers arrive.
        // Only a completed history read containing this intent satisfies the wait.
        if (await response.finished()) return false;
        const body = await response.body().catch(() => undefined);
        if (!body) return false;
        const data = JSON.parse(body.toString()) as S["AgentTurnDTOPageEnvelope"]["data"];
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
                const data = (await response.json()) as S["AgentTurnDTOPageEnvelope"]["data"];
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
        const beforeTurns = (await before.json()).items as S["AgentTurnDTO"][];
        expect(beforeTurns.map((turn) => turn.id)).toEqual([first.id, newer.id]);
        expect(beforeTurns.filter((turn) => turn.receipt)).toHaveLength(0);
        const beforeRuns = await page.request.get(`${workspace}/runs`);
        expect(beforeRuns.status(), await beforeRuns.text()).toBe(200);
        expect((await beforeRuns.json()).items).toHaveLength(0);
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
        const confirmed = (await accepted.json()) as S["AgentTurnDTO"];
        expect(confirmed.receipt).toMatchObject({ type: "TRIGGER_PLAN", planId: nextPlan.id, decision: "ENQUEUED" });
        await expect(page.getByRole("region", { name: "Run status" })).toContainText("ENQUEUED");
        const history = await page.request.get(endpoint);
        expect(history.status(), await history.text()).toBe(200);
        const recorded = (await history.json()).items as S["AgentTurnDTO"][];
        // Confirmations settle the reviewed turn in place. The receipt must
        // not be attached to either the stale proposal or a synthetic third turn.
        expect(confirmed.id).toBe(newer.id);
        expect(recorded.map((turn) => turn.id)).toEqual([first.id, newer.id]);
        expect(recorded.map((turn) => turn.receipt)).toEqual([undefined, confirmed.receipt]);
        const runs = await page.request.get(`${workspace}/runs`);
        expect(runs.status(), await runs.text()).toBe(200);
        expect((await runs.json()).items).toEqual([expect.objectContaining({ id: confirmed.relatedRunId })]);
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
        const { scope, workspace, membership } = await agentMember(page, member, "conversation-auth-r15");
        const { plan, savedPlan } = await queueableAgentPlan(page, scope, workspace);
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
                    if (response.ok && (await response.clone().json()).items.length === 0) {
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
        const priorTurns = (await readableHistory.json()).items.map((turn: S["AgentTurnDTO"]) => turn.id);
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
        expect(refused.status).toBe(403);
        expect(refused.contentType).toContain("application/json");
        expect(JSON.parse(refused.body)).toMatchObject({ code: "FORBIDDEN" });
        expect((await afterWriteDetail).status()).toBe(200);
        const stillReadable = await afterWriteHistory;
        expect(stillReadable.status()).toBe(200);
        expect((await stillReadable.json()).items.map((turn: S["AgentTurnDTO"]) => turn.id)).toEqual(priorTurns);
        await acknowledgeOperation(view, "You do not have permission", "failed");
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
            expect((await response.json()).receipt.type).toBe("SAVE_PLAN");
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
            expect((await response.json()).title).toBe(title);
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
        await expectFailure(refusal, 403, "FORBIDDEN");
        test.info().annotations.push({ type: "agent-revocation", description: "GET 403 FORBIDDEN" });
        await expect(view.getByRole("alert").first()).toContainText("You do not have permission");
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
        // Reauthorization automatically selects the latest session. Hold its fresh detail
        // before releasing the directory so a fast response cannot bypass the privacy check.
        await view.unroute(detailRoute);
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
        const newList = view.waitForResponse((response) => collection(new URL(response.url())));
        await view.getByRole("button", { name: "Retry", exact: true }).first().click();
        try {
            await listReady.promise;
            await expect(sessionEntry(view, title)).toHaveCount(0);
            await expect(view.getByText(reply, { exact: true })).toHaveCount(0);
        } finally {
            releaseList.resolve();
        }
        expect((await newList).status()).toBe(200);
        await view.unroute(collection);
        await showAgentSessions(view);
        await expect(sessionEntry(view, title)).toBeVisible();
        await expect(view.getByText(reply, { exact: true })).toHaveCount(0);
        expect(submissions).toBe(1);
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
        expect((await repeated.json()).receipt.type).toBe("SAVE_PLAN");
        await expect.poll(record).toEqual([]);
        const plans = await page.request.get(`${workspace}/execution-plans`);
        expect(
            (await plans.json()).items.filter((plan: S["ExecutionPlanDTO"]) => plan.name === "Delayed private plan"),
        ).toHaveLength(1);

        // When the report itself is missing or expired only the card collapses and the conversation remains;
        // only after the report really receives workspace denial is the whole workspace view removed.
        const runs = await page.request.get(`${workspace}/runs`);
        const [run] = (await runs.json()).items as S["RunDTO"][];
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
            expect((await response.json()).code).toBe("NOT_FOUND");
            await route.fulfill({ response });
        });
        await refreshRun.click();
        await expect(card.getByRole("alert")).toHaveText("NOT_FOUND");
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
        await expectFailure(await deniedReport, 403, "FORBIDDEN");
        await expect(view.getByRole("alert").first()).toContainText("You do not have permission");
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
        const foreignId = ((await foreign.json()) as S["AgentSessionDTO"]).id;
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
                expect((await response.json()).code).toBe("NOT_FOUND");
                await route.fulfill({ response });
            },
        );
        await view.getByRole("button", { name: "Refresh conversation" }).click();
        await expect(view.getByRole("alert")).toHaveText("NOT_FOUND");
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
                    expect((await response.json()).items.map((item: S["AgentSessionDTO"]) => item.title)).toEqual([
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
            await view.getByRole("button", { name: "Retry", exact: true }).first().click();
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
        // Two employee sessions prepare a plan, confirm it and re-read the
        // report after the stream fails. Keep individual action deadlines.
        test.setTimeout(90_000);
        test.info().annotations.push({ type: "browser", description: browser.version() });
        const member = await browser.newContext({ baseURL: memberOrigin });
        let streamStarted = false;
        const releaseStream = Promise.withResolvers<void>();
        try {
            const { scope, workspace, membership } = await agentMember(page, member, `r15-stream-${status}`);
            const { savedPlan } = await queueableAgentPlan(page, scope, workspace);
            const view = await member.newPage();
            await view.exposeFunction("holdAgentDesktopOpen", () => {
                streamStarted = true;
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
                        throw new Error("Error invoking remote method 'streamOpen': Error: FORBIDDEN");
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
            const runId = (await confirmed.json()).receipt.runId;
            expect((await detail).status()).toBe(200);
            expect((await history).status()).toBe(200);
            const card = view.getByRole("region", { name: "Run status" });
            await expect(card).toContainText("QUEUED");
            await expect.poll(() => streamStarted, { message: "The queued run must open its event stream" }).toBe(true);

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
                await expect(card.getByRole("alert")).toContainText("You do not have permission");
                await expect.poll(() => checks.map((response) => response.status())).toEqual([200]);
                await expect(card.getByText("QUEUED", { exact: true })).toHaveCount(0);
                await expect(view.getByText(reply, { exact: true })).toBeVisible();
                await expect(sessionEntry(view, title)).toBeVisible();
            } else {
                await expect.poll(() => checks.map((response) => response.status())).toEqual([403]);
                expect((await checks[0].json()).code).toBe("FORBIDDEN");
                await expect(view.getByRole("alert").first()).toContainText("You do not have permission");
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
            expect((await writes[0].json()).code).toBe("FORBIDDEN");
            await acknowledgeOperation(view, "You do not have permission", "failed");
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
                const settings = view.locator(".vq-agent-dialog-body");
                await expect(settings).toBeVisible();
                await expect(view.getByText(reply)).toBeVisible();
                await expect(sessionEntry(view, title)).toBeVisible();
            } else {
                expect((await checks[0].json()).code).toBe("FORBIDDEN");
                await expect(view.getByRole("button", { name: "Retry", exact: true }).first()).toBeVisible();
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
                await view.getByRole("button", { name: "Retry", exact: true }).first().click();
                const reloadedSettings = (await (await recoveredSettings).json()) as S["AgentSettingsDTO"];
                expect(reloadedSettings.defaultProviderId).not.toBeNull();
                await showAgentSessions(view);
                await expect(sessionEntry(view, title)).toBeVisible();
                await selectAgentSession(view, title);
                await expect(view.getByText(reply, { exact: true })).toBeVisible();
                const restoredDialog = view.locator(".vq-agent-dialog-body");
                await expect(
                    restoredDialog.getByRole("combobox", { name: "Workspace default provider", exact: true }),
                ).toHaveValue("Conversation emulator emulator");
                await expect(
                    restoredDialog.getByRole("button", { name: "Save model settings", exact: true }),
                ).toBeDisabled();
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
                const observeAbort = () => {
                    if (
                        !("recordSettingsWriteAbort" in window) ||
                        typeof window.recordSettingsWriteAbort !== "function"
                    )
                        throw new Error("Missing settings cancellation observer");
                    return window.recordSettingsWriteAbort();
                };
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
            const modelState = view.locator(".vq-agent-dialog-body");
            await expect(modelState).toContainText("Inherits workspace default");
            const settings = view.locator(".vq-agent-dialog-body");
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
                        expect((await response.json()).providerStatus).toBe("UNCONFIGURED");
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
                    ? view.evaluate(() => {
                          if (!("refetchAgentSettings" in window) || typeof window.refetchAgentSettings !== "function")
                              throw new Error("Missing settings refresh fixture");
                          return window.refetchAgentSettings();
                      })
                    : view.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
            const [denial] = await Promise.all([denied, triggerRead]);
            expect(denial.status()).toBe(403);
            await expectFailure(denial, 403, "FORBIDDEN");
            await expect(settings).toBeHidden();
            await expect(modelState).toHaveCount(0);
            await expect(view.getByRole("alert").first()).toContainText("You do not have permission");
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
            await expect(view.getByRole("alert").first()).toContainText("You do not have permission");
            await expect(view.getByRole("dialog", { name: "Operation succeeded", exact: true })).toHaveCount(0);
            await expect(view.getByText(reply, { exact: true })).toHaveCount(0);
            await expect(save).toHaveCount(0);

            await membership("ADMIN", "ACTIVE");
            const restored = view.waitForResponse(
                (response) =>
                    new URL(response.url()).pathname === settingsPath && response.request().method() === "GET",
            );
            await view.getByRole("button", { name: "Retry", exact: true }).first().click();
            const freshSettings = await restored;
            expect(freshSettings.status()).toBe(200);
            expect((await freshSettings.json()).providerStatus).toBe("UNCONFIGURED");
            await expect(modelState).toContainText("Inherits workspace default");
            await selectAgentSession(view, title);
            await expect(view.getByText(reply, { exact: true })).toBeVisible();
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

test("Agent billing history covers chat, connection failures and private receipts", async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 900 });
    const scope = await editorScope(page, `stream-${crypto.randomUUID()}`);
    const workspace = `/api/v1/workspaces/${scope.workspaceId}`;
    const providerId = await provider(page, scope.workspaceId, scope.headers);
    const settings = await page.request.put(`${workspace}/agent/settings`, {
        headers: scope.headers,
        data: { defaultProviderId: providerId, agentProviderId: null },
    });
    expect(settings.status()).toBe(200);
    await page.goto(`/execution-plans?workspaceId=${scope.workspaceId}`);
    const open = page.getByRole("button", { name: "Open Agent window", exact: true });
    await open.click();
    const title = "Billing test";
    const sid = await newAgentSession(page, title);
    const turns = workspace + "/agent/sessions/" + sid + "/turns";
    const headers = scope.headers;
    const history = workspace + "/ai/generations";
    const send = async (text: string) => {
        const res = await page.request.post(turns + "/stream", {
            headers,
            data: { requestId: crypto.randomUUID(), text },
        });
        expect(res.status()).toBe(200);
        return res.text();
    };
    const list = async (suffix: string) => {
        const res = await page.request.get(history + suffix, { headers });
        expect(res.status(), await res.text()).toBe(200);
        const raw = await res.text();
        for (const secret of ["private question", "private answer", "contextSha256", sid])
            expect(raw).not.toContain(secret);
        return res.json();
    };
    output = { reply: "private answer" };
    expect(await send("private question")).toContain("private answer");
    const begin = await list("?purpose=AGENT_CHAT");
    expect(begin.total).toBe(1);
    const first = begin.items[0];
    expect(first).toMatchObject({ status: "SUCCEEDED", inputTokens: 40, outputTokens: 20, costUsd: 0.00008 });
    expect(await list("/" + first.id)).toEqual(first);
    const rejected = await page.request.get(history + "?purpose=AGENT_CHAT,AGENT_CHAT", { headers });
    expect(rejected.status()).toBe(422);
    const requestId = crypto.randomUUID();
    await new Promise<void>((resolve, reject) => model.close((e) => (e ? reject(e) : resolve())));
    try {
        expect(await send("private question again")).toContain("AI_PROVIDER_REFUSED");
        const testCall = await page.request.post(workspace + "/ai/providers/" + providerId + "/connection-tests", {
            headers,
            data: { requestId },
        });
        expect(await testCall.json()).toMatchObject({ status: "FAILED", costUsd: 0, inputTokens: 0, outputTokens: 0 });
    } finally {
        await new Promise<void>((resolve) => model.listen(modelPort, "127.0.0.1", resolve));
    }
    const all = await list("?size=1&page=1");
    expect(all.total).toBe(3);
    expect(all.items[0]).toMatchObject({ purpose: "CONNECTION_TEST", requestId });
    const second = await list("?page=2&size=1");
    expect(second.items[0]).toMatchObject({
        purpose: "AGENT_CHAT",
        status: "FAILED",
        errorCode: "AI_PROVIDER_REFUSED",
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
    });
    expect((await list("?purpose=AGENT_CHAT&statuses=FAILED&costMax=0")).items).toEqual(second.items);
    expect((await list("?purpose=AGENT_TASK")).total).toBe(0);
    const usage = await list("/usage?period=ALL&purpose=AGENT_CHAT");
    expect(usage.points.at(-1)).toMatchObject({ costUsd: 0.00008, inputTokens: 40, outputTokens: 20 });
    await page.goto("/ai/history");
    await chooseWorkspace(page, scope.workspaceId);
    const section = page.getByRole("region", { name: "Call history", exact: true });
    await section.getByRole("button", { name: "Filter", exact: true }).click();
    const filter = page.getByRole("dialog", { name: "Filter model calls", exact: true });
    await filter.getByRole("combobox", { name: "Purpose", exact: true }).click();
    await filter.getByRole("option", { name: "Agent chat", exact: true }).click();
    await filter.getByRole("button", { name: "Apply filters", exact: true }).click();
    await expect(section.getByRole("row")).toHaveCount(3);
    await expect(section.getByText("Private conversation", { exact: true })).toHaveCount(2);
    await section
        .getByRole("row")
        .filter({ hasText: "Failed" })
        .getByRole("button", { name: "View", exact: true })
        .click();
    await expect(page.getByRole("alert").filter({ hasText: "AI_PROVIDER_REFUSED" })).toContainText("port");

    // The provider has already received the first request. A gateway timeout must
    // not be billed like a refused connection, even when both fail quickly.
    try {
        simulate = async (_, res) => {
            res.writeHead(504).end();
        };
        expect(await send("wait for provider")).toContain("AI_PROVIDER_TIMEOUT");
        const uncertain = (await list("?size=1")).items[0];
        expect(uncertain.costState).toBe("UNKNOWN");
        expect(uncertain.costUsd).toBeUndefined();
        simulate = async (_, res) => {
            model.close();
            res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
            res.end(
                JSON.stringify({
                    choices: [
                        {
                            message: {
                                tool_calls: [
                                    {
                                        id: "lookup",
                                        type: "function",
                                        function: {
                                            name: "find_configuration_v1",
                                            arguments: JSON.stringify({ kind: "CASE" }),
                                        },
                                    },
                                ],
                            },
                        },
                    ],
                    usage: { prompt_tokens: 20, completion_tokens: 10 },
                }),
            );
        };
        expect(await send("look up cases")).toContain("AI_PROVIDER_REFUSED");
        expect((await list("?size=1")).items[0]).toMatchObject({
            status: "FAILED",
            errorCode: "AI_PROVIDER_REFUSED",
            inputTokens: 20,
            outputTokens: 10,
            costUsd: 0.00004,
        });
    } finally {
        simulate = undefined;
        if (!model.listening) await new Promise<void>((resolve) => model.listen(modelPort, "127.0.0.1", resolve));
    }
    try {
        expect(
            (await page.request.patch("/api/v1/account/preferences", { headers, data: { language: "zh" } })).ok(),
        ).toBeTruthy();
        await page.reload();
        const chatRow = page.getByRole("row").filter({ hasText: "Agent 对话" }).filter({ hasText: "失败" }).first();
        await chatRow.getByRole("button", { name: "查看", exact: true }).click();
        await expect(page.getByRole("alert").filter({ hasText: "AI_PROVIDER_REFUSED" })).toContainText("端口");
    } finally {
        await page.request.patch("/api/v1/account/preferences", { headers, data: { language: "en" } });
    }
});

test("Agent output safeguards distinguish examples from protected replies", async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 900 });
    const scope = await editorScope(page, `stream-${crypto.randomUUID()}`);
    const workspace = `/api/v1/workspaces/${scope.workspaceId}`;
    const providerId = await provider(page, scope.workspaceId, scope.headers);
    const settings = await page.request.put(`${workspace}/agent/settings`, {
        headers: scope.headers,
        data: { defaultProviderId: providerId, agentProviderId: null },
    });
    expect(settings.status()).toBe(200);
    await page.goto(`/execution-plans?workspaceId=${scope.workspaceId}`);
    const open = page.getByRole("button", { name: "Open Agent window", exact: true });
    await open.click();
    const title = "Output validation";
    const sid = await newAgentSession(page, title);
    const turns = workspace + "/agent/sessions/" + sid + "/turns";
    let pieces: string[] = [];
    simulate = async (_, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const content of pieces) {
            res.write("data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n");
        }
        res.end('data: {"choices":[],"usage":{"prompt_tokens":30,"completion_tokens":10}}\n\ndata: [DONE]\n\n');
    };
    const submit = async (text: string, parts: string[]) => {
        pieces = parts;
        const response = await page.request.post(turns + "/stream", {
            headers: scope.headers,
            data: { requestId: crypto.randomUUID(), text },
        });
        expect(response.status()).toBe(200);
        return response.text();
    };
    try {
        const example = await submit("Describe authentication", [
            "Basic auth",
            "entication and Bearer token. ",
            "Authorization: Bearer <token>",
        ]);
        expect(example).toContain("Basic authentication and Bearer token. Authorization: Bearer <token>");
        expect(await submit("No body", ["<summary>Ready</summary>"])).toContain("AI_OUTPUT_EMPTY");
        expect(await submit("Long answer", ["文".repeat(12001)])).toContain("AI_OUTPUT_TOO_LONG");
        expect(await submit("Invalid proposal", ['{"proposal":null}'])).toContain("AI_OUTPUT_FORMAT");
        const wire = await submit("Describe the next step", [
            "<summary>Reviewed</summary>Bea",
            "rer token",
            "-private-fixture",
        ]);
        expect(wire).toContain("AI_OUTPUT_PROTECTED");
        expect(wire).not.toContain("private-fixture");
        await page.reload();
        await expect(page.getByRole("dialog", { name: "Agent", exact: true })).toBeVisible();
        await expect(page.getByRole("alert").filter({ hasText: "AI_OUTPUT_EMPTY" })).toContainText("no visible answer");
        await expect(page.getByRole("alert").filter({ hasText: "AI_OUTPUT_PROTECTED" })).toContainText(
            "use placeholders",
        );
        const history = await page.request.get(turns, { headers: scope.headers });
        expect(await history.text()).not.toContain("private-fixture");
        expect((await history.json()).items).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ status: "FAILED", errorCode: "AI_OUTPUT_PROTECTED" }),
                expect.objectContaining({
                    status: "COMPLETED",
                    reply: "Basic authentication and Bearer token. Authorization: Bearer <token>",
                }),
            ]),
        );
        const setLanguage = async (language: "zh" | "en") => {
            const saved = await page.request.patch("/api/v1/account/preferences", {
                headers: scope.headers,
                data: { language },
            });
            expect(saved.status()).toBe(200);
        };
        try {
            await setLanguage("zh");
            await page.reload();
            const alerts = page.getByRole("alert");
            await expect(alerts.filter({ hasText: "AI_OUTPUT_EMPTY" })).toContainText("没有返回可显示的正文");
            await expect(alerts.filter({ hasText: "AI_OUTPUT_TOO_LONG" })).toContainText("12,000 个字符");
            await expect(alerts.filter({ hasText: "AI_OUTPUT_FORMAT" })).toContainText("模型回复格式不符合要求");
            await expect(alerts.filter({ hasText: "AI_OUTPUT_PROTECTED" })).toContainText("请让模型用占位符");
        } finally {
            await setLanguage("en");
        }
    } finally {
        simulate = undefined;
    }
});

test("streams authorized Agent activity before completion and restores it from history", async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 900 });
    const scope = await editorScope(page, `stream-${crypto.randomUUID()}`);
    const workspace = `/api/v1/workspaces/${scope.workspaceId}`;
    const providerId = await provider(page, scope.workspaceId, scope.headers);
    const settings = await page.request.put(`${workspace}/agent/settings`, {
        headers: scope.headers,
        data: { defaultProviderId: providerId, agentProviderId: null },
    });
    expect(settings.status()).toBe(200);
    await page.goto(`/execution-plans?workspaceId=${scope.workspaceId}`);
    const open = page.getByRole("button", { name: "Open Agent window", exact: true });
    await open.click();
    const title = "Public progress";
    const sid = await newAgentSession(page, title);
    const turns = workspace + "/agent/sessions/" + sid + "/turns";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const before = modelCalls;
    let continuation = false;
    let offered = false;
    simulate = async (input, res) => {
        if (!input.stream) {
            res.writeHead(400).end();
            return;
        }
        if (modelCalls > before + 4) {
            res.writeHead(429).end(JSON.stringify({ error: { message: "private diagnostic" } }));
            return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        const delta = (data: unknown) =>
            res.write("data: " + JSON.stringify({ choices: [{ delta: data }] }) + "\r\n\r\n");
        if (modelCalls === before + 1 || modelCalls === before + 3) {
            offered = JSON.stringify(input.tools).includes("find_configuration_v1");
            delta({ reasoning_content: "private thought", content: "<sum" });
            delta({ content: "mary>Check the test catalog</summary>" });
            delta({
                tool_calls: [
                    {
                        index: 0,
                        id: "lookup",
                        type: "function",
                        function: { name: "find_configuration_v1", arguments: '{"ki' },
                    },
                ],
            });
            delta({
                tool_calls: [
                    { index: 0, function: { arguments: 'nd":"CASE"}' } },
                    {
                        index: 1,
                        id: "rejected",
                        type: "function",
                        function: { name: "find_configuration_v1", arguments: '{"workspaceId":"other"}' },
                    },
                ],
            });
        } else {
            const messages = JSON.stringify(input.messages);
            continuation =
                messages.includes("private thought") &&
                messages.includes("matchCount") &&
                messages.includes("AGENT_TOOL_INPUT");
            delta({ content: "Visible before release!" });
            await gate;
            delta({ content: " Now complete." });
        }
        res.end('data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":12}}\n\ndata: [DONE]\n\n');
    };
    const ask = async (text: string) => {
        await page.getByRole("textbox", { name: "Message", exact: true }).fill(text);
        await page.getByRole("button", { name: "Send", exact: true }).click();
    };
    try {
        const stream = page.waitForResponse((response) => response.url().endsWith(turns + "/stream"));
        await ask("Look up cases");
        try {
            await expect(page.getByText("Visible before release!", { exact: true })).toBeVisible();
            await expect(page.getByText("Check the test catalog", { exact: true }).first()).toBeVisible();
            await expect(page.locator('.vq-agent-step[data-status="SUCCEEDED"]')).toHaveCount(1);
            await expect(page.locator('.vq-agent-step[data-status="FAILED"]')).toHaveCount(1);
            for (const [header, body] of [
                [".vq-agent-thinking-summary", ".vq-agent-thinking-body"],
                ["summary.vq-agent-step-heading", ".vq-agent-step-details"],
            ] as const) {
                const controls = page.locator(header);
                expect(await controls.count()).toBe(header.startsWith("summary") ? 2 : 1);
                for (const [index, control] of (await controls.all()).entries()) {
                    const arrow = control.locator(".vq-agent-activity-chevron");
                    const details = page.locator(body).nth(index);
                    const left = await details.evaluate((el) => el.getBoundingClientRect().left);
                    await expect
                        .poll(() => arrow.evaluate((el) => el.getBoundingClientRect().left))
                        .toBeCloseTo(left, 1);
                    await control.press("Enter");
                    await expect(details).toBeHidden();
                    await control.press("Enter");
                    await expect(details).toBeVisible();
                    await expect
                        .poll(() => arrow.evaluate((el) => el.getBoundingClientRect().left))
                        .toBeCloseTo(left, 1);
                }
            }
            expect(offered && continuation).toBe(true);
        } finally {
            release();
        }
        await expect(page.getByText("Visible before release! Now complete.", { exact: true })).toBeVisible();
        const summary = page.locator(".vq-agent-thinking-summary");
        await expect(summary).not.toHaveAttribute("aria-busy", "true");
        await expect
            .poll(() => summary.locator(".vq-agent-activity-chevron").evaluate((el) => el.getBoundingClientRect().left))
            .toBeCloseTo(
                await page.locator(".vq-agent-thinking-body").evaluate((el) => el.getBoundingClientRect().left),
                1,
            );
        const response = await stream;
        const live = await page.request.post(turns + "/stream", {
            headers: scope.headers,
            data: { requestId: crypto.randomUUID(), text: "Inspect event sequence" },
        });
        const wire = await live.text();
        expect(wire).not.toContain("private thought");
        expect(wire.match(/event: step/g)).toHaveLength(4);
        expect(wire.match(/Visible before release!/g)).toHaveLength(2);
        const replay = await page.request.post(turns + "/stream", {
            headers: scope.headers,
            data: response.request().postDataJSON(),
        });
        expect(await replay.text()).toContain("event: done");
        expect(modelCalls).toBe(before + 4);
        const history = await page.request.get(turns, { headers: scope.headers });
        expect(await history.text()).not.toContain("private thought");
        const [saved] = (await history.json()).items;
        expect(saved.thinking).toBe("Check the test catalog");
        expect(saved.steps).toEqual([
            {
                name: "find_configuration_v1",
                status: "SUCCEEDED",
                configurationSearch: expect.objectContaining({ kind: "CASE" }),
            },
            { name: "find_configuration_v1", status: "FAILED", errorCode: "AGENT_TOOL_INPUT" },
        ]);
        await page.reload();
        await expect(page.getByRole("dialog", { name: "Agent", exact: true })).toBeVisible();
        await selectAgentSession(page, title);
        await page.getByRole("button", { name: "Reasoning summary" }).first().click();
        await expect(page.getByText("Check the test catalog", { exact: true }).first()).toBeVisible();
        await expect(page.locator(".vq-agent-step")).toHaveCount(4);
        await ask("Check rate limit");
        await expect(page.getByRole("alert").filter({ hasText: "AI_PROVIDER_RATE_LIMIT" })).toContainText("429");
        await expect(page.locator("body")).not.toContainText("private diagnostic");
        const submitStream = async (text: string) => {
            const reply = await page.request.post(turns + "/stream", {
                headers: scope.headers,
                data: { requestId: crypto.randomUUID(), text },
            });
            expect(reply.status()).toBe(200);
            return reply.text();
        };
        simulate = async (_, res) => {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.end('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        };
        expect(await submitStream("Cut short")).toContain("AI_INCOMPLETE_OUTPUT");
        simulate = async (_, res) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
                JSON.stringify({
                    choices: [{ message: { content: "Single JSON answer" } }],
                    usage: { prompt_tokens: 14, completion_tokens: 4 },
                }),
            );
        };
        expect(await submitStream("JSON fallback")).toContain('"reply":"Single JSON answer"');
        simulate = async (_, res) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            const content = "| 层级 | 说明 |\n| --- | ---: |\n| 单元 | **优先** |\n| 集成 | API |";
            res.end(
                JSON.stringify({
                    choices: [{ message: { content } }],
                    usage: { prompt_tokens: 12, completion_tokens: 20 },
                }),
            );
        };
        await ask("Show a compact Markdown table");
        const docTable = page.locator(".vq-agent-assistant-text .vq-agent-md-table table");
        await expect(docTable.getByRole("columnheader")).toHaveText(["层级", "说明"]);
        await expect(docTable.getByRole("cell")).toHaveText(["单元", "优先", "集成", "API"]);
        await expect(docTable.locator("strong")).toHaveText("优先");
        const aligned = docTable.getByRole("cell", { name: "优先" });
        await aligned.hover();
        await expect(aligned).toHaveCSS("text-align", "right");
        await expect(aligned).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        expect(await aligned.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(48);
        await expect(page.locator(".vq-agent-md :is(.vq-data-table, button, input, nav)")).toHaveCount(0);
        const started = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        simulate = async (_, res) => {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write('data: {"choices":[{"delta":{"content":"Public first part."}}]}\n\n');
            started.resolve();
            await resume.promise;
            res.end(
                'data: {"choices":[{"delta":{"content":"Withheld second part."}}],' +
                    '"usage":{"prompt_tokens":14,"completion_tokens":4}}\n\ndata: [DONE]\n\n',
            );
        };
        const pending = submitStream("Replace settings during stream");
        try {
            await started.promise;
            const disabled = await page.request.put(workspace + "/agent/settings", {
                headers: scope.headers,
                data: { defaultProviderId: null, agentProviderId: null },
            });
            expect(disabled.status()).toBe(200);
        } finally {
            resume.resolve();
        }
        const interrupted = await pending;
        expect(interrupted).not.toContain("Withheld second part.");
        expect(interrupted).toContain("event: error");
        const latest = await page.request.get(turns, { headers: scope.headers });
        const last = (await latest.json()).items.at(-1);
        expect(last.errorCode).toBe("AI_OUTPUT_WITHHELD");
        expect(last.reply).toBeUndefined();
    } finally {
        release();
        simulate = undefined;
    }
});

test("Agent opens the latest private conversation and keeps wide tables inside the message", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const scope = await editorScope(page, `recent-${crypto.randomUUID()}`);
    const headers = scope.headers;
    const base = `/api/v1/workspaces/${scope.workspaceId}/agent`;
    const providerId = await provider(page, scope.workspaceId, headers);
    const settings = await page.request.put(base + "/settings", {
        headers,
        data: { defaultProviderId: providerId, agentProviderId: null },
    });
    expect(settings.status()).toBe(200);
    const create = async (title: string) => {
        const session = await page.request.post(base + "/sessions", { headers, data: { title } });
        expect(session.status()).toBe(201);
        return (await session.json()).id as string;
    };
    const post = async (id: string, question: string, reply: string) => {
        output = { reply };
        const result = await page.request.post(base + "/sessions/" + id + "/turns", {
            headers,
            data: { requestId: crypto.randomUUID(), text: question },
        });
        expect((await result.json()).status).toBe("COMPLETED");
    };
    const first = await create("Earlier thread");
    const second = await create("Second thread");
    await post(second, "First question", "Previous answer");
    const wide = [
        "| 层级 | 说明 | 编号 |",
        "| --- | --- | --- |",
        "| 单元 | 描述 | " + "1234567890".repeat(24) + " |",
    ].join("\n");
    await post(first, "Review this table", wide);
    const hidden = await create("Archived thread");
    await post(hidden, "Archived", "Archived answer");
    expect((await page.request.delete(base + "/sessions/" + hidden, { headers })).ok()).toBeTruthy();
    await create("Newer empty thread");
    const firstPage = await page.request.get(base + "/sessions?page=1&size=1", { headers });
    expect((await firstPage.json()).items[0].id).toBe(first);
    await page.goto(`/execution-plans?workspaceId=${scope.workspaceId}`);
    const open = page.getByRole("button", { name: "Open Agent window", exact: true });
    const dialog = page.getByRole("dialog", { name: "Agent", exact: true });
    await open.click();
    await expectSelectedSession(page, "Earlier thread");
    const icons = dialog.locator(".vq-agent-composer-footer .vq-icon-button");
    await expect(icons).toHaveCount(4);
    for (const control of await icons.all()) {
        await expect(control).toHaveCSS("width", "36px");
        await expect(control).toHaveCSS("height", "36px");
        await expect(control.locator("svg path").first()).toHaveCSS("stroke-width", "1.4px");
    }
    const table = dialog.locator(".vq-agent-md-table");
    await expect(table).toBeVisible();
    const panel = dialog.locator(".vq-agent-message-scroll");
    await expect(panel).toHaveCSS("overflow-x", "hidden");
    expect(
        await table.evaluate((el) => {
            el.scrollLeft = 150;
            return el.scrollLeft;
        }),
    ).toBeGreaterThan(0);
    for (const box of [dialog, panel, dialog.locator(".vq-agent-reply-body").first()]) {
        expect(
            await box.evaluate((el) => {
                el.scrollLeft = 100;
                return [el.scrollLeft, el.scrollWidth - el.clientWidth];
            }),
        ).toEqual([0, 0]);
    }
    await newAgentSession(page, "Explicit creation");
    await expectSelectedSession(page, "Explicit creation");
    await dialog.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await expect(dialog).toBeHidden();
    await post(second, "New question", "New answer");
    await open.click();
    await expectSelectedSession(page, "Second thread");
    await expect(dialog.getByText("New answer", { exact: true })).toBeVisible();
    await selectAgentSession(page, "Earlier thread");
    await expect(table).toBeVisible();
    await page.reload();
    await expect(dialog).toBeVisible();
    await expectSelectedSession(page, "Second thread");
});

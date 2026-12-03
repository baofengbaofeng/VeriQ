import { origin as testOrigin } from "./editor-fixture";
/**
 * 浏览器通过真实员工会话访问当前工作区，模型响应只在批准的本地协议边界产生，计划、回执和报告均由真实服务持久化。
 */
import { chooseWorkspace, workspacePicker } from "./support/console-controls";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { test, expect, type BrowserContext, type Page, type Response as BrowserResponse } from "@playwright/test";
import type { PlatformComponents } from "@veriq/contracts";
import { acknowledgeOperation, editorScope, type EditorScope } from "./editor-fixture";
import { captureTextResponse } from "./support/capture-text-response";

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
        // 非流式标题请求仍返回完整响应，带提议的流式轮次先发工具调用，收到该轮工具回执后再发正文。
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
 * 通过现有设置页候选来源创建有效模型，测试密钥仅用于本机协议模拟器，服务端仍执行真实出口与预算限制。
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
 * 复用控制服务的已发布资源和排队设备夹具，通过真实工作区接口验证后续对话写入与报告授权。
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
            cwd: fileURLToPath(new URL("../../", import.meta.url)),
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
 * 第一条路径经过用户可见设置、提议、真实计划保存和运行报告，回到归档历史时可再次读取已确认内容。
 */
test("inherits a model and persists plan and Run receipts through authorized UI", async ({ page }) => {
    test.setTimeout(180_000);
    const scope = await editorScope(page, "conversation-run");
    await chooseWorkspace(page, scope.workspaceId);
    await page.getByRole("banner").getByRole("button", { name: "Test Agent", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Test Agent", exact: true })
        .getByRole("button", { name: "Full width", exact: true })
        .click();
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
    await expect(page.getByText("Inherits workspace default")).toBeVisible();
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
    // 第一次确认已经到达真实服务，浏览器却没有收到回执。另一个客户端随后在同一会话提出不同运行。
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
    await acknowledgeOperation(page, "Unable to complete the request. Try again.", "failed");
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
    await page.getByRole("banner").getByRole("button", { name: "Test Agent", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Test Agent", exact: true })
        .getByRole("button", { name: "Full width", exact: true })
        .click();
    await expect(page.getByText("No model configured yet", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "New conversation", exact: true })).toHaveCount(0);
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
    const link = await report.getAttribute("href");
    const reportHref = new URL(link!, testOrigin);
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
    await page.getByRole("banner").getByRole("button", { name: "Test Agent", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Test Agent", exact: true })
        .getByRole("button", { name: "Full width", exact: true })
        .click();
    await selectAgentSession(page, "Smoke history");
    await expect(page.getByText("Payment is outside this smoke plan.")).toBeVisible();
    await expect(page.getByRole("region", { name: "Run status" })).toContainText("CANCELLED");
    const historyRow = page.getByRole("listitem").filter({ has: sessionEntry(page, "Smoke history") });
    await historyRow.getByRole("button", { name: "More options", exact: true }).click();
    await page.getByRole("menuitem", { name: "Archive conversation", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Archive conversation", exact: true })
        .getByRole("button", { name: "Archive conversation", exact: true })
        .click();
    await expect(page.getByRole("region", { name: "Active", exact: true }).getByText("Smoke history")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Archived", exact: true }).getByText("Smoke history")).toBeVisible();
    await selectAgentSession(page, "Smoke history");
    await expect(page.getByRole("link", { name: "Open full report" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: "Open full report" }).click();
    await expect(page.getByRole("region", { name: "Run report" })).toContainText("CANCELLED");

    const configuredAgain = await page.request.put(`${base}/agent/settings`, {
        headers: scope.headers,
        data: { defaultProviderId: providerId, agentProviderId: null },
    });
    expect(configuredAgain.status()).toBe(200);
    await page.goto(`/execution-plans?workspaceId=${scope.workspaceId}&planId=${saved.id}`);
    const planRow = page
        .getByRole("row")
        .filter({ has: page.getByRole("rowheader", { name: plan.name, exact: true }) });
    const entry = planRow.getByRole("link", { name: "Discuss with Test Agent", exact: true });
    await expect(entry).toHaveAttribute("href", `/agent?workspaceId=${scope.workspaceId}&planId=${saved.id}`);
    await entry.click();
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(new RegExp(saved.id));
    expect(modelCalls).toBe(previousCalls);
});

/**
 * 更换工作区时请求可以在旧端完成，只有当前工作区的私有会话能够出现在新视图，旧轮次仍可通过授权历史恢复。
 */
test("a delayed model reply cannot repopulate another Workspace", async ({ page }) => {
    const first = await editorScope(page, "conversation-first");
    const second = await page.request.post("/api/v1/workspaces", {
        headers: first.headers,
        data: { key: "conversation-second", name: "Second conversation Workspace" },
    });
    expect(second.status()).toBe(201);
    const secondId = (await second.json()).data.id;
    const id = await provider(page, first.workspaceId, first.headers);
    const base = `/api/v1/workspaces/${first.workspaceId}/agent`;
    expect(
        (
            await page.request.put(`${base}/settings`, {
                headers: first.headers,
                data: { defaultProviderId: id, agentProviderId: null },
            })
        ).status(),
    ).toBe(200);
    await page.goto(`/agent?workspaceId=${first.workspaceId}`);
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
        const directory = page.getByRole("combobox", { name: "Choose a conversation", exact: true });
        await directory.fill("Private conversation");
        const options = page.getByRole("listbox");
        await expect(options).toHaveAttribute("aria-busy", "false");
        await expect(options.getByRole("option", { name: "Private conversation", exact: true })).toHaveCount(0);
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
 * 桌面采用的 React 严格模式可重放挂载效果。第一次服务器响应即使已持久化却丢失，重载仍须续用原来的发送身份。
 */
test("StrictMode preserves conversation requests and reload retries reuse the same intent", async ({ page }) => {
    const scope = await editorScope(page, "conversation-strict");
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
    // 第一次 POST 已送达真实服务，浏览器只丢失响应；随后交给默认网络，避免用拦截器伪造业务重放。
    await page.route(boundary, async (route) => {
        if (route.request().method() !== "POST" || originalId) return route.continue();
        originalId = route.request().postDataJSON().requestId;
        const response = await route.fetch();
        expect(response.status(), await response.text()).toBe(200);
        await route.abort();
    });
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await acknowledgeOperation(page, "Unable to complete the request. Try again.", "failed");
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
    // 提案已进入界面后由同一员工读取该新会话的权威历史。DTO 不暴露内部请求标识，该用例中的完整提交文字唯一对应本轮。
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
 * 两个浏览器上下文分别保有 Owner 和普通员工会话，禁用成员时继续使用同一个员工 Cookie 观察读取拒绝。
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

/**
 * 会话标题和相对时间在当前侧栏中共同组成按钮名称，按标题子元素定位仍精确区分线程，并独立核对选中权限状态。
 */
function sessionEntry(page: Page, title: string, pressed?: boolean) {
    return page.getByRole("button", { pressed }).filter({ has: page.getByText(title, { exact: true }) });
}

/**
 * 紧凑入口从组合框查询并选中历史线程，完整侧栏通过会话按钮选择；两种布局都核对实际选中标题。
 */
async function selectAgentSession(page: Page, title: string) {
    const trigger = page.getByRole("combobox", { name: "Choose a conversation", exact: true });
    await expect(trigger.or(sessionEntry(page, title))).toBeVisible();
    if (await trigger.count()) {
        await trigger.fill(title);
        await page.getByRole("listbox").getByRole("option", { name: title, exact: true }).click();
    } else {
        await sessionEntry(page, title).click();
    }
    await expectSelectedSession(page, title);
}

/**
 * 当前会话在紧凑布局由触发器显示标题，在完整侧栏由受压按钮标记，核验各自可见状态保证操作落在正确线程。
 */
async function expectSelectedSession(page: Page, title: string) {
    const trigger = page.getByRole("combobox", { name: "Choose a conversation", exact: true });
    if (await trigger.count()) await expect(trigger).toHaveValue(title);
    else await expect(sessionEntry(page, title, true)).toBeVisible();
}

/**
 * 等待所选真实会话写入请求返回，再用用户可见标题验证已进入相应线程，返回服务器分配的私有会话标识。
 */
async function newAgentSession(page: Page, title: string) {
    const creating = page.waitForResponse(
        (response) => response.url().endsWith("/agent/sessions") && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    const created = await creating;
    expect(created.status(), await created.text()).toBe(201);
    const session = (await created.json()).data as S["AgentSessionDTO"];
    const selected = page.locator(".vq-agent-session-row[data-selected=true]");
    const picker = page.getByRole("combobox", { name: "Choose a conversation", exact: true });
    await expect(picker.or(selected)).toBeVisible();
    await expectSelectedSession(page, session.title);
    if (await picker.count()) {
        await page.getByRole("button", { name: "Rename conversation", exact: true }).click();
    } else {
        await selected.getByRole("button", { name: "More options", exact: true }).click();
        await page.getByRole("menuitem", { name: "Rename conversation", exact: true }).click();
    }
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
 * 由 Owner 预置已发布计划与设备共享，成员仍使用实际聊天提议确认运行，由控制服务生成真实排队回执。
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
 * 两个独立浏览器上下文以同一所有者打开私有会话，旧确认被明确拒绝后才能从界面审阅新提议并再次发送。
 */
test("R12 settles a superseded confirmation before the same phrase can confirm the new proposal", async ({
    page,
    browser,
}) => {
    test.setTimeout(120_000);
    test.info().annotations.push({ type: "browser", description: browser.version() });
    const scope = await editorScope(page, "conversation-retry-r12");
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
    await page.goto(`/agent?workspaceId=${scope.workspaceId}`);
    const away = "Other private conversation";
    await newAgentSession(page, away);
    const title = "Review before retry";
    const sessionId = await newAgentSession(page, title);
    const endpoint = `${workspace}/agent/sessions/${sessionId}/turns`;
    const phrase = "confirm run";

    // 真实轮次响应同时提供新提议标识和提交正文，对旧窗口只观察网络请求，所有确认都经过人工点击入口。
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
    });
    try {
        const second = await other.newPage();
        await second.goto(`/agent?workspaceId=${scope.workspaceId}`);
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
        // 真实历史已含新提议，仅暂缓送达旧窗口。两次读取各自到达服务后再检查重挂时的缓存与确认入口。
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
 * 屏幕中的报告流与私有提议先通过现有接口建立，再切换真实成员权限检查读取拒绝、迟到结果和显式恢复。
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
        // 先取得真实空列表响应并扣住它，提交成功后应能重新查询会话目录，即使旧查询仍未交付。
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

        // 模拟轮次读取的普通传输错误，仍可读取本会话旧正文，之后显式恢复历史以验证权限判断不依赖该故障。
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
            // 拒绝回包触发两条并行读取，等它们交付响应后再卸载观察路由，以免拦截切换干扰同一批请求。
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

        // 延迟真实确认回执，确认已经提交至控制服务，客户端仍保留原始摘要、请求编号与被确认轮次。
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

        // 同一次刷新分别控制并行读取，禁用前取得真实详情，禁用后再放行轮次请求，随后交回旧的成功响应。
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
        // 暂停浏览器正在消费的真实报告流，使本轮明确由历史读取交付拒绝，流只能经视图取消信号解除门控。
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

        // 报告自身找不到或到期时只收拢卡片，保留对话；报告真实收到工作区拒绝后才撤下整个工作区视图。
        const runs = await page.request.get(`${workspace}/runs`);
        const [run] = (await runs.json()).data.items as S["RunDTO"][];
        const reportPath = `${workspace}/runs/${run.id}/report/header`;
        const reportRoute = (url: URL) => url.pathname === reportPath;
        const refreshRun = card.getByRole("button", { name: "Refresh run status" });
        // 无代号的流授权帧只说明报告消费中断，不能据此推断当前工作区与私有会话一起失去读取权限。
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

        // 到期使用标准 410 Problem 夹具，避免改写数据库中的真实运行证据或触发仓库维护流程。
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
 * 服务端用同一私有归属错误隐藏不可读会话，页面只移除收到该拒绝的选中项，仍允许打开其他本人线程。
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
        await expect(listEntry(retained)).toBeVisible();
        await expect(listEntry(removed)).toBeVisible();
        await expect(view.getByText("No messages yet.")).toBeVisible();

        // 读取改指 Owner 私有会话，取得真实服务的会话级拒绝，所选项仍用原始请求路径归属这个错误。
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
        await expect(listEntry(removed)).toHaveCount(0);
        await expect(sessionEntry(view, removed, true)).toHaveCount(0);
        await expect(listEntry(retained)).toBeVisible();
        await listEntry(retained).click();
        await expect(sessionEntry(view, retained, true)).toBeVisible();
        await expect(view.getByText(retainedReply, { exact: true })).toBeVisible();
        await expect(listEntry(removed)).toHaveCount(0);

        // 原恢复只更新原筛选，不能将未筛选数据送入当前结果，也不能取消或重复请求已在途的新筛选。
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
            await view.getByRole("button", { name: "Retry", exact: true }).click();
            await activeList.promise;
            await view.getByRole("searchbox", { name: "Search conversations" }).fill(archived);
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
            await expect(view.getByRole("searchbox", { name: "Search conversations" })).toHaveValue(archived);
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
     * 只在开流边界投影桌面宿主的普通错误，报告复核继续走真实员工 Cookie，分别观察准入失败和读取失权。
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
     * 设置真实保存需要管理权，随后读取只需要可读权限。保持挂载的管理员控件由服务端当前权限实际拒绝。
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
            // 共享观察者撤权会回收缓存并触发头部重读，每一次都必须核对当前权限，不能用固定请求次数代替授权验证。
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

                // 恢复管理员后仍由原工作区重试重新取得真实读取许可，旧拒绝和未保存草稿不能覆盖新代会话及设置。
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
 * 已提交成功的旧模型设置回执迟到时，以独立的实际读取拒绝为准，不能重新发布已撤下的私密界面。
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
                    // 记录应用发出的取消信号，同时让已提交的设置写入仍可交付响应，验证应用会丢弃失效授权代次的结果。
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
            const modelState = view.locator(".vq-agent-model-state");
            await expect(modelState.getByText("Ready", { exact: true })).toBeVisible();
            await expect(modelState).toHaveText(/^Ready\s*Inherits workspace default$/);
            await view.getByRole("button", { name: "Model settings", exact: true }).click();
            const settings = view.getByRole("dialog", { name: "Model settings", exact: true });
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
                // 会话目录的拒绝已使设置状态与表单撤下，此时设置读取仍被门闩阻挡，用来验证工作区内的联动撤销。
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
            await expect(modelState.getByText("Unconfigured", { exact: true })).toBeVisible();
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

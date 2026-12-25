/**
 * Start a local model on a controlled port and prepare a real employee workspace, shared by cross-layer
 * browser regressions for cards from generation through reauthorization to user form operations.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { expect, type Page } from "@playwright/test";
import { editorScope } from "./editor-fixture";
import { chooseWorkspace } from "./console-controls";
import { installed } from "./install-console";

/**
 * Each real session runs its own local model endpoint; it returns a fixed-capability navigation response, while forms,
 * access checks, and write operations all use the production implementation.
 */
export async function conversationForm(
    page: Page,
    baseURL: string | undefined,
    capability: string,
    run: (scope: Awaited<ReturnType<typeof editorScope>>, calls: () => number) => Promise<void>,
) {
    const port = Number(process.env.VERIQ_TEST_MODEL_PORT ?? "18890");
    let calls = 0;
    const model = createServer(async (request, response) => {
        const buffers: Buffer[] = [];
        for await (const chunk of request) buffers.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(buffers).toString()) as {
            stream?: boolean;
            stream_options?: { include_usage?: boolean };
            messages: { role: string }[];
        };
        calls++;
        if (
            body.stream !== true ||
            body.stream_options?.include_usage !== true ||
            !JSON.stringify(body.messages).includes("workspaceForm")
        ) {
            response.writeHead(400).end();
            return;
        }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
            JSON.stringify({
                model: "form-model",
                choices: [
                    {
                        index: 0,
                        message: {
                            role: "assistant",
                            content: JSON.stringify({
                                reply: "Review the workspace form.",
                                workspaceForm: capability,
                            }),
                        },
                        finish_reason: "stop",
                    },
                ],
                usage: { prompt_tokens: 50, completion_tokens: 25, total_tokens: 75 },
            }),
        );
    });
    await new Promise<void>((resolve, reject) => {
        model.once("error", reject);
        model.listen(port, "127.0.0.1", resolve);
    });
    try {
        await installed(page, baseURL);
        const scope = await editorScope(
            page,
            `form-${capability.split("_")[0].toLowerCase()}-${randomUUID().slice(0, 8)}`,
            null,
        );
        const { workspaceId, headers } = scope;
        await configureConversationProvider(page, workspaceId, headers);
        await page.goto("/account");
        await chooseWorkspace(page, workspaceId);
        await page.getByRole("button", { name: "Open Agent window", exact: true }).click();
        await page.getByRole("button", { name: "New conversation", exact: true }).click();
        await page.getByRole("textbox", { name: "Message", exact: true }).fill("Open my workspace configuration form.");
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await run(scope, () => calls);
    } finally {
        await new Promise<void>((resolve, reject) => model.close((error) => (error ? reject(error) : resolve())));
    }
}

/**
 * Enable the workspace Agent for browser interaction without contacting an external model.
 */
export async function configureConversationProvider(
    page: Page,
    workspaceId: string,
    headers: Awaited<ReturnType<typeof editorScope>>["headers"],
) {
    const port = Number(process.env.VERIQ_TEST_MODEL_PORT ?? "18890");
    const base = `/api/v1/workspaces/${workspaceId}`;
    const created = await page.request.post(`${base}/ai/providers`, {
        headers,
        data: {
            name: "Form test",
            adapter: "OPENAI_COMPATIBLE",
            model: "form-model",
            baseURL: `http://127.0.0.1:${port}/v1`,
            apiKey: "local-form-test-key",
            enabled: true,
            monthlyBudgetUsd: 1,
            inputUsdPerMillion: 1,
            outputUsdPerMillion: 2,
            maxOutputTokens: 1024,
            maxRequestUsd: 1,
        },
    });
    expect(created.status(), await created.text()).toBe(201);
    const settings = await page.request.put(`${base}/agent/settings`, {
        headers,
        data: { defaultProviderId: (await created.json()).id, agentProviderId: null },
    });
    expect(settings.status(), await settings.text()).toBe(200);
}

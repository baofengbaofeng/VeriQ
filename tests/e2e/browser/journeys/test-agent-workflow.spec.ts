/**
 * Use attachments, titles, and resource confirmations from a real browser; only the provider is replaced
 * with a local protocol service, and all business state is saved by the control service.
 */
import { createServer } from "node:http";
import { expect, test } from "../../support/interactive-test";
import { editorScope } from "../support/editor-fixture";
import { chooseWorkspace } from "../support/console-controls";
import { installed } from "../support/install-console";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4t3YfAAS2Ako5Hvp4AAAAAElFTkSuQmCC";
const notes = "Checkout configuration input: coverage-only-example";

type ModelRequest = {
    stream?: boolean;
    stream_options?: { include_usage?: boolean };
    tools?: { function: { name: string } }[];
    messages: { role: string; content: unknown }[];
};

/**
 * The provider returns a reviewable draft. Only the authorized confirmation can write it.
 */
async function startModel(port: number) {
    const requests: ModelRequest[] = [];
    const dataset = {
        kind: "DATASET",
        key: "AGENT-CHECKOUT",
        name: "Checkout data",
        content: {
            kind: "DATASET",
            document: {
                schemaVersion: "2.0",
                shape: "TABLE",
                fields: { tier: { type: "string", required: true, nullable: false } },
                source: { kind: "STATIC", rows: [{ key: "standard", values: { tier: "standard" } }] },
            },
        },
    };
    const replies = [
        { content: "I received the requirements and image." },
        {
            content: JSON.stringify({
                reply: "The checkout dataset is ready to review.",
                proposal: { type: "SAVE_RESOURCE_DRAFT", resource: dataset },
            }),
        },
        { content: "Billing is a separate test topic." },
    ];
    const server = createServer(async (request, response) => {
        const buffers: Buffer[] = [];
        for await (const chunk of request) buffers.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(buffers).toString()) as ModelRequest;
        const delta = replies[requests.length];
        requests.push(body);
        if (body.stream !== true || body.stream_options?.include_usage !== true || !delta) {
            response.writeHead(500).end();
            return;
        }
        response.writeHead(200, { "Content-Type": "application/json" });
        const output = {
            id: "agent_workflow_fixture",
            object: "chat.completion",
            created: 0,
            model: "workflow-emulator",
            choices: [{ index: 0, message: { role: "assistant", ...delta }, finish_reason: "stop" }],
            usage: { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 },
        };
        response.end(JSON.stringify(output));
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
    });
    return { server, requests };
}

test("Agent sends files, keeps manual titles, and applies a draft only after review", async ({ page, baseURL }) => {
    test.setTimeout(180_000);
    const port = Number(process.env.VERIQ_TEST_MODEL_PORT ?? "18890");
    const { server, requests } = await startModel(port);
    try {
        await installed(page, baseURL);
        const { workspaceId, headers } = await editorScope(page, "agent-workflow-" + crypto.randomUUID());
        const base = `/api/v1/workspaces/${workspaceId}`;
        const provider = await page.request.post(`${base}/ai/providers`, {
            headers,
            data: {
                name: "Workflow emulator",
                adapter: "OPENAI_COMPATIBLE",
                baseURL: `http://127.0.0.1:${port}/v1`,
                model: "workflow-emulator",
                apiKey: "synthetic-workflow-model-key",
                enabled: true,
                supportsImages: true,
                monthlyBudgetUsd: 1,
                inputUsdPerMillion: 1,
                outputUsdPerMillion: 2,
                maxOutputTokens: 1024,
                maxRequestUsd: 1,
            },
        });
        expect(provider.status(), await provider.text()).toBe(201);
        const providerId = (await provider.json()).id;
        const settings = await page.request.put(`${base}/agent/settings`, {
            headers,
            data: { defaultProviderId: providerId, agentProviderId: null },
        });
        expect(settings.status(), await settings.text()).toBe(200);
        await page.goto("/account");
        await chooseWorkspace(page, workspaceId);
        await page.getByRole("button", { name: "Open Agent window", exact: true }).click();
        await page.getByRole("button", { name: "New conversation", exact: true }).click();

        const choose = page.waitForEvent("filechooser");
        await page.getByRole("button", { name: "Add attachments", exact: true }).click();
        await (
            await choose
        ).setFiles([
            { name: "requirements.md", mimeType: "text/markdown", buffer: Buffer.from(notes) },
            { name: "diagram.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") },
        ]);
        await expect(page.getByRole("list", { name: "Selected attachments", exact: true })).toContainText(
            "requirements.md",
        );
        const send = page.getByRole("button", { name: "Send", exact: true });
        const turnResponse = page.waitForResponse(
            (response) => response.request().method() === "POST" && response.url().endsWith("/turns/stream"),
        );
        await send.click();
        const acceptedTurn = await turnResponse;
        expect(acceptedTurn.status()).toBe(200);
        await expect(page.getByText("I received the requirements and image.")).toBeVisible();
        const uploaded = requests[0].messages[0].content;
        expect(uploaded).toEqual([
            { type: "text", text: expect.stringContaining(notes) },
            { type: "image_url", image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } },
        ]);
        // Images are re-encoded to strip metadata. Compare the actual pixels.
        const urls = [
            "data:image/png;base64," + png,
            (uploaded as [unknown, { image_url: { url: string } }])[1].image_url.url,
        ];
        const pixels = await page.evaluate(
            async (urls) =>
                Promise.all(
                    urls.map(async (src) => {
                        const image = new Image();
                        image.src = src;
                        await image.decode();
                        const canvas = document.createElement("canvas");
                        canvas.width = image.naturalWidth;
                        canvas.height = image.naturalHeight;
                        const context = canvas.getContext("2d")!;
                        context.drawImage(image, 0, 0);
                        return [
                            canvas.width,
                            canvas.height,
                            ...context.getImageData(0, 0, canvas.width, canvas.height).data,
                        ];
                    }),
                ),
            urls,
        );
        expect(pixels[1]).toEqual(pixels[0]);
        await expect(page.getByRole("list", { name: "Attachments", exact: true })).toContainText("diagram.png");

        const message = page.getByLabel("Message", { exact: true });
        await message.fill("Configure checkout dataset");
        await send.click();
        await expect(page.getByText("The checkout dataset is ready to review.", { exact: true })).toBeVisible();
        expect(requests[1].messages[0].content).toContain("SAVE_RESOURCE_DRAFT");
        expect(requests[1].messages[0].content).toContain("Configure checkout dataset");
        const sessions = (await (await page.request.get(`${base}/agent/sessions`)).json()).items;
        const session = `${base}/agent/sessions/${sessions[0].id}`;
        const conversation = page.getByRole("button", { name: "Session history", exact: true });
        await expect(page.locator(".vq-agent-thread-title")).toHaveText(/^Configure checkout dataset/);

        const preview = page.getByRole("region", { name: "Resource draft preview" });
        await expect(preview).toContainText("Checkout data");
        const resources = `${base}/resources?kind=DATASET`;
        expect((await (await page.request.get(resources)).json()).items).toHaveLength(0);
        await page.getByRole("button", { name: "Confirm save resource draft", exact: true }).click();
        await expect(page.getByRole("region", { name: "Resource draft saved", exact: true })).toBeVisible();
        const drafts = (await (await page.request.get(resources)).json()).items;
        expect(drafts).toHaveLength(1);
        expect(drafts[0]).toMatchObject({ key: "AGENT-CHECKOUT", kind: "DATASET" });
        expect(drafts[0].latestVersionId ?? null).toBeNull();

        await page.getByRole("button", { name: "More conversation actions", exact: true }).click();
        await page.getByRole("menuitem", { name: "Rename conversation", exact: true }).click();
        const rename = page.getByRole("dialog", { name: "Rename conversation", exact: true });
        await rename.getByLabel("Conversation title").fill("Reviewed checkout");
        await rename.getByRole("button", { name: "Save", exact: true }).click();
        await page
            .getByRole("dialog", { name: "Operation succeeded", exact: true })
            .getByRole("button", { name: "OK", exact: true })
            .click();
        await expect(rename).toBeHidden();
        await message.fill("Design billing retry tests");
        await send.click();
        await expect(page.getByText("Billing is a separate test topic.")).toBeVisible();
        // Settlement may still be underway when the delta is shown; use the persisted terminal state of the
        // corresponding turn to verify the title, avoiding reliance on the browser ending the long connection.
        await expect
            .poll(async () => {
                const response = await page.request.get(`${session}/turns`);
                const data = (await response.json()).items as { text: string; status: string }[];
                return data.find(({ text }) => text === "Design billing retry tests")?.status;
            })
            .toBe("COMPLETED");
        const saved = await (await page.request.get(session)).json();
        expect(saved.title).toBe("Reviewed checkout");
        const history = await page.request.get(`${session}/turns`);
        expect(await history.text()).not.toContain(notes);
        expect(await history.text()).not.toContain(png);

        await page.reload();
        await chooseWorkspace(page, workspaceId);
        await page.getByRole("button", { name: "Open Agent window", exact: true }).click();
        await conversation.click();
        await page.getByRole("button", { name: "Reviewed checkout", exact: true }).click();
        await expect(page.getByRole("list", { name: "Attachments", exact: true })).toContainText("requirements.md");
        await expect(page.getByRole("region", { name: "Resource draft saved", exact: true })).toBeVisible();
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
});

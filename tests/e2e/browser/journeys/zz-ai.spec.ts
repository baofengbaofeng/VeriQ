import { currentSession, installation } from "../support/control-session";
import { test } from "../support/editor-fixture";
import {
    chooseLanguage,
    chooseWorkspace,
    openAiSection,
    editSource,
    searchAiReference,
    openWorkspaceMenu,
    selectedWorkspaceId,
    workspaceOption,
    workspacePicker,
} from "../support/console-controls";
import { expect, type Page, type Response } from "@playwright/test";
import { randomUUID } from "node:crypto";
import type { PlatformComponents } from "@veriq/contracts";
import { acknowledgeOperation, editorScope, selectResourceOption } from "../support/editor-fixture";

const modelPort = Number(process.env.VERIQ_TEST_MODEL_PORT ?? 18890);
const modelBaseUrl = `http://127.0.0.1:${modelPort}/v1`;

test.beforeAll(async ({ request }) => {
    const setup = await request.get("/api/v1/setup");
    const state = await installation(setup);
    const headers = {
        Origin: new URL(setup.url()).origin,
        "X-CSRF-Token": state.csrfToken,
    };
    if (!state.initialized) {
        const r = await request.post("/api/v1/setup", {
            headers,
            data: {
                installationSecret: "browser-operator-secret",
                email: "browser-admin@example.com",
                displayName: "AI administrator",
                password: "Browser password 123!",
            },
        });
        expect(r.status()).toBe(201);
    }
});

/**
 * The provider trigger shows the real name and enabled state; the review test verifies the current option
 * against the backend-returned configuration, and the corresponding request body still verifies the provider ID.
 */
function providerLabel(provider: Pick<PlatformComponents["schemas"]["ProviderDTO"], "name" | "enabled">) {
    return `${provider.name} · ${provider.enabled ? "Enabled" : "Disabled"}`;
}

/**
 * After closing the generation drawer, access history or switch workspaces; this operation only releases the UI
 * focus trap and should not cancel the background request sent to the model.
 */
async function dismissGenerationWait(page: Page) {
    const dialog = page.getByRole("dialog", { name: "Proposed output · Running" });
    await expect(dialog.getByRole("status", { name: "Running" })).toBeVisible();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();
}

test("AI configuration keeps generation unavailable in a workspace without a provider", async ({ page }) => {
    await editorScope(page, `ai-browser-${randomUUID()}`);
    await openAiSection(page, "generation-analysis");
    await expect(page.getByText("No providers configured", { exact: false })).toHaveCount(0);
    await expect(page.getByText("Deterministic execution works without a model", { exact: false })).toHaveCount(0);
    const provider = page.getByRole("combobox", { name: "Provider", exact: true });
    const purpose = page.getByRole("combobox", { name: "Purpose", exact: true });
    const prompt = page.getByRole("textbox", { name: "Requirement / expected-result basis", exact: true });
    const runId = page.getByRole("combobox", { name: "Run report", exact: true });
    await expect(provider).toBeDisabled();
    await expect(provider).toHaveAttribute("aria-required", "true");
    await expect(purpose).toHaveAttribute("data-appearance", "default-dropdown");
    await expect(purpose).toHaveAttribute("aria-required", "true");
    await expect(prompt).toHaveJSProperty("required", true);
    await expect(prompt).toHaveAccessibleDescription(
        "Describe the request and the expected outcome to use as the review basis.",
    );
    await expect(runId).not.toHaveAttribute("aria-required", "true");
    await selectResourceOption(purpose, "Failure analysis");
    await expect(runId).toHaveAttribute("aria-required", "true");
    await openAiSection(page, "history");
    const history = page.getByRole("region", { name: "Call history" });
    await expect(history.getByRole("columnheader")).toHaveCount(10);
    await expect(history.getByRole("cell", { name: "No model calls in this Workspace" })).toBeVisible();
});

import { createServer, type Server } from "node:http";
import { closeResourceEditor, createResource, managedCompiler } from "../support/editor-fixture";
let model: Server,
    calls = 0;
let catalogId = "";
let release: (() => void) | undefined;
let hold = false;
const modelContexts: unknown[] = [];
test.beforeAll(async () => {
    model = createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        calls++;
        const body = JSON.parse(raw);
        const context = JSON.parse(body.messages[1].content).context;
        modelContexts.push(context);
        if (hold)
            await new Promise<void>((resolve) => {
                release = () => {
                    release = undefined;
                    resolve();
                };
            });
        const output =
            context.purpose === "CASE_DRAFT"
                ? {
                      kind: "CASE",
                      document: {
                          schemaVersion: "1.0",
                          caseKey: "ai-case",
                          title: "Requirement-backed draft",
                          kind: "READ",
                          roleKey: "reader",
                          catalogVersionId: catalogId,
                          steps: [{ id: "open", action: "goto", path: "/" }],
                      },
                  }
                : {
                      suggestions: ["An empty password should be rejected."],
                      basis: "REQ-LOGIN",
                  };
        res.setHeader("Content-Type", "application/json");
        res.end(
            JSON.stringify({
                id: "chatcmpl_local",
                object: "chat.completion",
                created: 0,
                model: "emulator",
                choices: [
                    {
                        index: 0,
                        finish_reason: "stop",
                        message: { role: "assistant", content: JSON.stringify(output) },
                    },
                ],
                usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
            }),
        );
    });
    await new Promise<void>((resolve) => model.listen(modelPort, "127.0.0.1", resolve));
});
test.afterAll(async () => {
    release?.();
    await new Promise<void>((resolve, reject) => model.close((e) => (e ? reject(e) : resolve())));
});

test("workspace AI provider connection results are acknowledged and retained in history", async ({ page }) => {
    await editorScope(page, `settings-model-${randomUUID()}`);
    await page.getByRole("link", { name: "Workspace settings", exact: true }).click();
    await page.getByRole("tab", { name: "AI providers", exact: true }).click();
    const directory = page.getByRole("tabpanel", { name: "AI providers" });
    await directory.getByRole("button", { name: "New provider", exact: true }).click();
    const panel = page.locator(".vq-ai-form");
    await panel.getByRole("textbox", { name: "Name", exact: true }).fill("Local HTTP protocol emulator");
    await panel.getByLabel("Base URL").fill(modelBaseUrl);
    await panel.getByRole("textbox", { name: "Model", exact: true }).fill("emulator");
    await panel.getByLabel("Write-only API key").fill("synthetic-settings-key");
    await panel.getByLabel("Enabled").check();
    await panel.getByRole("button", { name: "Save provider" }).click();
    await acknowledgeOperation(page, "Provider saved");
    await panel.getByRole("button", { name: "Test connection", exact: true }).click();
    await acknowledgeOperation(page, "Connection test succeeded");
    await panel.getByRole("textbox", { name: "Model", exact: true }).fill("updated-emulator");
    const save = panel.getByRole("button", { name: "Save provider", exact: true });
    await save.click();
    await acknowledgeOperation(page, "Provider saved");
    // Wait for Radix to return focus to the underlying provider form's save button, then press Escape to
    // verify the form being closed is that one.
    await expect(save).toBeFocused();
    await save.press("Escape");
    await expect(panel).toBeHidden();
    await openAiSection(page, "history");
    await expect(
        page
            .getByRole("region", { name: "Call history" })
            .getByRole("table")
            .getByRole("row")
            .filter({ hasText: "Connection test" }),
    ).toContainText("Completed");
});

test("real UI config, paid-call preview, review, genuine compiler, cancel and scoped history", async ({ page }) => {
    test.setTimeout(180000);
    const scope = await editorScope(page, `ai-full-${randomUUID()}`);
    const compiler = await managedCompiler(page, scope);
    try {
        await createResource(page, "ELEMENT_CATALOG", "catalog");
        catalogId = (await compiler.publish()).id;
        await closeResourceEditor(page);
        const providerResponse = await page.request.post("/api/v1/workspaces/" + scope.workspaceId + "/ai/providers", {
            headers: scope.headers,
            data: {
                name: "Local HTTP protocol emulator",
                adapter: "OPENAI_COMPATIBLE",
                baseURL: modelBaseUrl,
                model: "emulator",
                apiKey: "synthetic-browser-provider-key",
                enabled: true,
                monthlyBudgetUsd: 1,
                inputUsdPerMillion: 1,
                outputUsdPerMillion: 2,
                maxOutputTokens: 1024,
                maxRequestUsd: 0.5,
            },
        });
        expect(providerResponse.status()).toBe(201);
        const providerId = (await providerResponse.json()).data.id;
        await openAiSection(page, "generation-analysis");
        await chooseWorkspace(page, scope.workspaceId);
        await chooseLanguage(page, "en");
        const prior = calls;
        await page
            .getByLabel("Requirement / expected-result basis")
            .fill("REQ-LOGIN: open the login page. Expected results must cite this requirement.");
        await searchAiReference(
            page.getByRole("combobox", { name: "Reference versions" }),
            catalogId,
            /element catalog v1/i,
        );
        await editSource(
            page.getByRole("textbox", { name: "Supplied nonsecret test data JSON" }),
            '{"password":"do-not-send","username":"test-user"}',
        );
        await page.getByRole("button", { name: "Review selected context and estimate" }).click();
        await acknowledgeOperation(page, "Context preview is ready for review");
        await expect(page.getByRole("heading", { name: "Exact sanitized context" }).locator("..")).toContainText(
            "[REDACTED]",
        );
        await expect(page.getByRole("heading", { name: "Exact sanitized context" }).locator("..")).not.toContainText(
            "do-not-send",
        );
        expect(calls).toBe(prior);
        await page.getByRole("button", { name: "Generate with reviewed context" }).click();
        await expect(page.getByRole("dialog", { name: "Proposed output · Completed" })).toBeVisible();
        await expect(
            page.getByRole("heading", { name: "Proposed output", level: 4 }).locator("..").locator(".view-lines"),
        ).toContainText("Requirement-backed draft");
        const cases = `/api/v1/workspaces/${scope.workspaceId}/resources?kind=CASE`;
        const caseList = await page.request.get(cases);
        expect((await caseList.json()).data.items).toHaveLength(0);
        const accept = page.getByRole("button", { name: "Accept as DRAFT" });
        const key = page.getByLabel("New resource key");
        await accept.click();
        await expect(key).toHaveAttribute("aria-invalid", "true");
        await page.getByLabel("New resource name").fill("Reviewed AI case");
        await key.fill("invalid/key");
        await accept.click();
        await expect(key).toHaveAttribute("aria-invalid", "true");
        expect((await (await page.request.get(cases)).json()).data.items).toHaveLength(0);
        await key.fill("reviewed-ai-case");
        const acceptance = page.waitForResponse((r) => r.url().endsWith("/review") && r.request().method() === "POST");
        await page.getByRole("button", { name: "Accept as DRAFT" }).click();
        const accepted = await acceptance;
        expect(accepted.status(), await accepted.text()).toBe(200);
        const { resourceId } = (await accepted.json()).data;
        await expect(page).toHaveURL(`/resources/cases/${resourceId}?workspaceId=${scope.workspaceId}`);
        await acknowledgeOperation(page, "Generation review saved");
        await expect(page.getByRole("heading", { name: "Reviewed AI case", level: 1 })).toBeVisible();
        await page.screenshot({
            path: test.info().outputPath("ai-reviewed.png"),
            fullPage: true,
        });
        await expect(page.getByRole("article")).toBeVisible();
        const beforeCompile = calls;
        await compiler.publish();
        expect(calls).toBe(beforeCompile);
        await openAiSection(page, "generation-analysis");
        await page
            .getByLabel("Requirement / expected-result basis")
            .fill("REQ-LOGIN: suggest boundary coverage for the reviewed login use case.");
        await selectResourceOption(page.getByRole("combobox", { name: "Purpose" }), "Boundary suggestions");
        await page.getByRole("button", { name: "Review selected context and estimate" }).click();
        await acknowledgeOperation(page, "Context preview is ready for review");
        await expect(page.getByRole("button", { name: "Generate with reviewed context" })).toBeEnabled();
        hold = true;
        await page.getByRole("button", { name: "Generate with reviewed context" }).click();
        await expect.poll(() => !!release).toBe(true);
        await dismissGenerationWait(page);
        await openAiSection(page, "history");
        await page.locator(".vq-data-table").getByRole("button", { name: "All", exact: true }).click();
        await expect(page.getByRole("button", { name: "Cancel local result" })).toBeVisible();
        await page.getByRole("button", { name: "Cancel local result" }).click();
        await acknowledgeOperation(page, "Cancelled");
        await expect(
            page
                .getByRole("region", { name: "Call history" })
                .getByRole("table")
                .getByRole("row")
                .filter({ hasText: "Boundary suggestions" }),
        ).toContainText("Cancelled");
        release?.();
        hold = false;
        await openAiSection(page, "generation-analysis");
        await page.getByRole("button", { name: "View generation result" }).click();
        const cancelled = page.getByRole("dialog", { name: "Proposed output · Cancelled" });
        await expect(cancelled).toBeVisible();
        await cancelled.getByRole("button", { name: "Close", exact: true }).click();
        const disableResponse = await page.request.put(
            "/api/v1/workspaces/" + scope.workspaceId + "/ai/providers/" + providerId,
            {
                headers: scope.headers,
                data: {
                    name: "Local HTTP protocol emulator",
                    adapter: "OPENAI_COMPATIBLE",
                    baseURL: modelBaseUrl,
                    model: "emulator",
                    enabled: false,
                    monthlyBudgetUsd: 1,
                    inputUsdPerMillion: 1,
                    outputUsdPerMillion: 2,
                    maxOutputTokens: 1024,
                    maxRequestUsd: 0.5,
                },
            },
        );
        expect(disableResponse.status()).toBe(200);
        await page.reload();
        await chooseWorkspace(page, scope.workspaceId);
        await page
            .getByLabel("Requirement / expected-result basis")
            .fill("REQ-LOGIN: disabled provider blocks generation.");
        await expect(page.getByRole("button", { name: "Review selected context and estimate" })).toBeDisabled();
        const other = await page.request.post("/api/v1/workspaces", {
            headers: scope.headers,
            data: { key: `ai-other-${randomUUID()}`, name: "Other AI Workspace" },
        });
        expect(other.status()).toBe(201);
        await page.reload();
        await chooseWorkspace(page, (await other.json()).data.id);
        await expect(page.getByRole("combobox", { name: "Provider", exact: true })).toBeDisabled();
        await expect(page.getByRole("combobox", { name: "Provider", exact: true })).toContainText("—");
        await expect(page.getByRole("button", { name: "View generation result" })).toHaveCount(0);
    } finally {
        release?.();
        hold = false;
        await compiler.close();
    }
});

test("fix1 existing CASE review increments only its draft and rejects a stale revision", async ({ page }) => {
    test.setTimeout(120000);
    const scope = await editorScope(page, `ai-existing-fix1-${randomUUID()}`);
    const compiler = await managedCompiler(page, scope);
    const base = "/api/v1/workspaces/" + scope.workspaceId;
    try {
        await createResource(page, "ELEMENT_CATALOG", "existing-catalog");
        catalogId = (await compiler.publish()).id;
        await closeResourceEditor(page);
        const original = {
            kind: "CASE",
            document: {
                schemaVersion: "1.0",
                caseKey: "existing-case",
                title: "Original human draft",
                kind: "READ",
                roleKey: "reader",
                catalogVersionId: catalogId,
                steps: [{ id: "open", action: "goto", path: "/" }],
            },
        };
        const created = await page.request.post(base + "/resources", {
            headers: scope.headers,
            data: {
                kind: "CASE",
                key: "existing-case",
                name: "Existing CASE",
                content: original,
            },
        });
        expect(created.status(), await created.text()).toBe(201);
        const resourceId = (await created.json()).data.id;
        const configured = await page.request.post(base + "/ai/providers", {
            headers: scope.headers,
            data: {
                name: "Existing draft emulator",
                adapter: "OPENAI_COMPATIBLE",
                baseURL: modelBaseUrl,
                model: "emulator",
                apiKey: "synthetic-existing-key",
                enabled: true,
                monthlyBudgetUsd: 1,
                inputUsdPerMillion: 1,
                outputUsdPerMillion: 2,
                maxOutputTokens: 1024,
                maxRequestUsd: 0.5,
            },
        });
        expect(configured.status(), await configured.text()).toBe(201);
        await openAiSection(page, "generation-analysis");
        await chooseWorkspace(page, scope.workspaceId);
        await chooseLanguage(page, "en");
        await searchAiReference(page.getByRole("combobox", { name: "Existing case" }), resourceId, /Existing CASE/);
        await page
            .getByLabel("Requirement / expected-result basis")
            .fill("REQ-1: revise the existing CASE title based on this reviewed requirement.");
        const generate = async () => {
            await page.getByRole("button", { name: "Review selected context and estimate" }).click();
            await acknowledgeOperation(page, "Context preview is ready for review");
            await expect(page.getByRole("button", { name: "Generate with reviewed context" })).toBeEnabled();
            const response = page.waitForResponse(
                (r) => r.url().endsWith("/ai/generations") && r.request().method() === "POST",
            );
            await page.getByRole("button", { name: "Generate with reviewed context" }).click();
            expect((await response).status()).toBe(201);
            await expect(page.getByRole("dialog", { name: "Proposed output · Completed" })).toBeVisible();
        };
        await generate();
        // The existing CASE manual acceptance depends only on the current draft revision; keep the new resource
        // name and key fields empty here to genuinely verify the branch updating an existing draft, without
        // accidentally creating a second resource or bypassing concurrent revision checks.
        const acceptance = page.waitForResponse((r) => r.url().endsWith("/review") && r.request().method() === "POST");
        await page.getByRole("button", { name: "Accept as DRAFT" }).click();
        await acknowledgeOperation(page, "Generation review saved");
        const accepted = await acceptance;
        expect(accepted.status(), await accepted.text()).toBe(200);
        expect(accepted.request().postDataJSON()).toEqual({
            decision: "ACCEPT_DRAFT",
            revision: 1,
        });
        await expect(page).toHaveURL(`/resources/cases/${resourceId}?workspaceId=${scope.workspaceId}`);
        let draft = (await (await page.request.get(base + "/resources/" + resourceId + "/draft")).json()).data;
        expect(draft.revision).toBe(2);
        expect(draft.content.document.title).toBe("Requirement-backed draft");
        expect(
            (await (await page.request.get(base + "/resources?kind=CASE")).json()).data.items.map(
                (r: { id: string }) => r.id,
            ),
        ).toEqual([resourceId]);
        await page.goBack();
        await searchAiReference(page.getByRole("combobox", { name: "Existing case" }), resourceId, /Existing CASE/);
        await page
            .getByLabel("Requirement / expected-result basis")
            .fill("REQ-1: revise the existing CASE title based on this reviewed requirement.");
        await generate();
        await expect(page.getByLabel("New resource key")).toHaveCount(0);
        await expect(page.getByLabel("New resource name")).toHaveCount(0);
        const concurrent = {
            ...draft.content,
            document: {
                ...draft.content.document,
                title: "Concurrent human revision",
            },
        };
        const updated = await page.request.put(base + "/resources/" + resourceId + "/draft", {
            headers: scope.headers,
            data: { revision: 2, content: concurrent },
        });
        expect(updated.status(), await updated.text()).toBe(200);
        const stale = page.waitForResponse((r) => r.url().endsWith("/review") && r.request().method() === "POST");
        await page.getByRole("button", { name: "Accept as DRAFT" }).click();
        const rejected = await stale;
        expect(rejected.status(), await rejected.text()).toBe(409);
        expect((await rejected.json()).code).toBe("STALE_REVISION");
        await acknowledgeOperation(page, "Draft revision changed", "failed");
        expect(rejected.request().postDataJSON()).toEqual({
            decision: "ACCEPT_DRAFT",
            revision: 2,
        });
        draft = (await (await page.request.get(base + "/resources/" + resourceId + "/draft")).json()).data;
        expect(draft.revision).toBe(3);
        expect(draft.content.document.title).toBe("Concurrent human revision");
        expect(
            (await (await page.request.get(base + "/resources?kind=CASE")).json()).data.items.map(
                (r: { id: string }) => r.id,
            ),
        ).toEqual([resourceId]);
    } finally {
        await compiler.close();
    }
});

/**
 * Essential records in the real list must pass an existence check before participating in default-selection
 * and budget assertions; a missing record fails the test immediately, avoiding non-null assertions that hide
 * preparation failures or introducing static diagnostics into new regressions.
 */
function aiEffectItem<T>(items: readonly T[] | undefined, index = 0): T {
    const item = items?.[index];
    if (item === undefined) throw new Error("Missing required real AI fixture record");
    return item;
}

/**
 * The VeriQ AI hook regression starts from the real signed-in empty selection scope, creating an independent
 * space and an enabled loopback Provider through the server, avoiding editor fixtures selecting a space early
 * and masking a default-selection error.
 */
async function aiEffectScope(page: Page) {
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toBeVisible();
    const session = await currentSession(page.request);
    const headers = { Origin: new URL(page.url()).origin, "X-CSRF-Token": session.csrfToken };
    const workspaces: string[] = [];
    for (const name of ["Alpha", "Beta"]) {
        const response = await page.request.post("/api/v1/workspaces", {
            headers,
            data: { key: `ai-effects-${randomUUID()}`, name: `AI effects ${name}` },
        });
        expect(response.status()).toBe(201);
        workspaces.push((await response.json()).data.id);
    }
    return { headers, alpha: aiEffectItem(workspaces), beta: aiEffectItem(workspaces, 1) };
}

/**
 * Each test Provider goes through real permission, key encryption, and budget validation, and the only allowed
 * model target is the file-level HTTP fixture; different budgets let assertions identify the actually selected
 * Provider state rather than the browser's default option.
 */
async function aiEffectProvider(page: Page, headers: Record<string, string>, workspaceId: string, budget: number) {
    const response = await page.request.post(`/api/v1/workspaces/${workspaceId}/ai/providers`, {
        headers,
        data: {
            name: `Effect emulator ${budget}`,
            adapter: "OPENAI_COMPATIBLE",
            baseURL: modelBaseUrl,
            model: "emulator",
            apiKey: "synthetic-ai-effects-key",
            enabled: true,
            monthlyBudgetUsd: budget,
            inputUsdPerMillion: 1,
            outputUsdPerMillion: 2,
            maxOutputTokens: 1024,
            maxRequestUsd: 0.5,
        },
    });
    expect(response.status()).toBe(201);
    const provider = (await response.json()).data as PlatformComponents["schemas"]["ProviderDTO"];
    expect(provider.monthlyBudgetUsd).toBe(budget);
    return provider;
}

test("AI call history filters across real numbered pages", async ({ page }) => {
    test.setTimeout(90_000);
    const { workspaceId, headers } = await editorScope(page, `ai-call-table-${randomUUID()}`);
    const provider = await aiEffectProvider(page, headers, workspaceId, 11);
    const base = `/api/v1/workspaces/${workspaceId}/ai`;
    for (let index = 0; index < 21; index++) {
        const response = await page.request.post(`${base}/providers/${provider.id}/connection-tests`, {
            headers,
            data: { requestId: randomUUID() },
        });
        expect(response.status(), await response.text()).toBe(200);
        expect((await response.json()).data.status).toBe("SUCCEEDED");
    }
    await page.goto("/ai/history");
    await chooseWorkspace(page, workspaceId);
    const section = page.getByRole("region", { name: "Call history", exact: true });
    const search = section.getByRole("searchbox", { name: "Search calls", exact: true });
    await expect(search).toBeVisible();
    const table = section.getByRole("table");
    const pagination = section.getByRole("navigation", { name: "Call history pagination", exact: true });
    await expect(table.getByRole("row")).toHaveCount(11);
    await pagination.getByRole("button", { name: "2", exact: true }).click();
    await expect(pagination.getByRole("button", { name: "2", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(table.getByRole("row")).toHaveCount(11);
    await pagination.getByRole("button", { name: "3", exact: true }).click();
    await expect(table.getByRole("row")).toHaveCount(2);
    await search.fill("connection_test");
    await expect(pagination.getByRole("button", { name: "1", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(table.getByRole("row")).toHaveCount(11);
    await addAiCallStatus(page, "Failed");
    await expect(section.getByText("No matching calls", { exact: true })).toBeVisible();
    const combined = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === `${base}/generations` && url.searchParams.get("statuses") === "FAILED,SUCCEEDED";
    });
    await addAiCallStatus(page, "Completed", ["Failed"]);
    const response = await combined;
    expect(response.ok(), await response.text()).toBe(true);
    await expect(table.getByRole("row")).toHaveCount(11);
});

/**
 * Scope completion is based on three real list responses, with all waits installed before navigation or
 * selection events; return server data for empty-space assertions without intercepting or forging business
 * responses, and without waiting a fixed duration.
 */
function aiEffectLists(page: Page, workspaceId: string) {
    const wait = async <T>(path: string) => {
        const response = await page
            .waitForResponse(
                (r) =>
                    new URL(r.url()).pathname === `/api/v1/workspaces/${workspaceId}/${path}` &&
                    r.request().method() === "GET",
            )
            .catch((cause) => {
                throw new Error(`Missing real scoped response: ${path}`, { cause });
            });
        expect(response.status()).toBe(200);
        return (await response.json()).data.items as T[];
    };
    return Promise.all([
        wait<PlatformComponents["schemas"]["ProviderDTO"]>("ai/providers"),
        wait<{ id: string }>("ai/generations"),
    ]);
}

/**
 * Check new options from the real space paging response, then find its own fixture through paging operations
 * in the workspace menu, avoiding clicking a same-named provider or a history paging button. Empty pages,
 * duplicate records or cursors, list exhaustion, and more than one hundred pages all fail explicitly without
 * changing the default selection or requested page size.
 */
async function aiEffectWorkspaces(page: Page, firstPage: Response, workspaceIds: readonly string[]) {
    await openWorkspaceMenu(page);
    const seenIds = new Set<string>();

    let response = firstPage;
    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
        expect(response.status()).toBe(200);
        const body: PlatformComponents["schemas"]["WorkspaceDTOPageEnvelope"] = await response.json();
        const { items, page: currentPage, totalPages } = body.data;
        const last = items.at(-1);
        if (!last) throw new Error("Workspace pages must contain new options");
        for (const item of items) {
            expect(seenIds.has(item.id), "Workspace pages must not repeat IDs").toBe(false);
            seenIds.add(item.id);
        }
        await expect(workspaceOption(page, last.id)).toBeVisible();
        if (workspaceIds.every((id) => seenIds.has(id))) {
            await page.keyboard.press("Escape");
            return;
        }
        if (currentPage >= totalPages) throw new Error("Known AI Workspaces were absent from the complete list");
        if (pageNumber === 99) break;
        const more = page.getByRole("button", { name: "Load more", exact: true });
        await expect(more).toBeEnabled();
        const nextPage = page.waitForResponse((candidate) => {
            const url = new URL(candidate.url());
            return (
                candidate.request().method() === "GET" &&
                url.pathname === "/api/v1/workspaces" &&
                url.searchParams.get("page") === String(currentPage + 1)
            );
        });
        await more.click();
        response = await nextPage;
    }
    throw new Error("Known AI Workspaces were not loaded within 100 pages");
}

test("AI request inputs invalidate reviewed context and preserve manual scope", async ({ page }) => {
    test.setTimeout(120000);
    const scope = await aiEffectScope(page);
    const ownProviders = new Map<string, PlatformComponents["schemas"]["ProviderDTO"][]>();
    for (const id of [scope.alpha, scope.beta])
        ownProviders.set(
            id,
            [
                await aiEffectProvider(page, scope.headers, id, 11),
                await aiEffectProvider(page, scope.headers, id, 23),
            ].reverse(),
        );
    const listed = (await (await page.request.get("/api/v1/workspaces", { params: { size: 100 } })).json()).data
        .items as {
        id: string;
    }[];
    const firstWorkspaceId = aiEffectItem(listed).id;
    const initial = aiEffectLists(page, firstWorkspaceId);
    const firstPage = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
            response.request().method() === "GET" &&
            url.pathname === "/api/v1/workspaces" &&
            url.searchParams.get("page") === "1" &&
            url.searchParams.get("size") === "100"
        );
    });
    await page.goto("/ai/generation-analysis");
    const [firstProviders] = await initial;
    await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", firstWorkspaceId);
    if (firstProviders?.length) {
        await expect(page.getByRole("combobox", { name: "Provider" })).toContainText(
            providerLabel(aiEffectItem(firstProviders)),
        );
    } else {
        expect(firstProviders).toEqual([]);
        await expect(page.getByRole("combobox", { name: "Provider" })).toBeDisabled();
        await expect(page.getByRole("combobox", { name: "Provider" })).toContainText("—");
        await expect(
            page.getByText("No providers configured. Add your own provider to generate drafts.", { exact: true }),
        ).toBeVisible();
    }
    await aiEffectWorkspaces(page, await firstPage, [scope.alpha, scope.beta]);
    // The default first item may have no provider; positive budget assertions switch to its own space and
    // verify the real list and default provider by identifiers returned by creation and independently sorted.
    let alphaProviders = firstProviders;
    if (firstWorkspaceId !== scope.alpha) {
        const alphaLists = aiEffectLists(page, scope.alpha);
        await chooseWorkspace(page, scope.alpha);
        [alphaProviders] = await alphaLists;
    }
    const knownAlpha = ownProviders.get(scope.alpha);
    expect(alphaProviders?.map((p) => p.id)).toEqual(knownAlpha?.map((p) => p.id));
    const firstProvider = aiEffectItem(knownAlpha);
    await expect(page.getByRole("combobox", { name: "Provider" })).toContainText(providerLabel(firstProvider));
    const manualWorkspace = scope.beta;
    const switched = aiEffectLists(page, manualWorkspace);
    await chooseWorkspace(page, manualWorkspace);
    const [providers] = await switched;
    const providerRows = (await (await page.request.get(`/api/v1/workspaces/${manualWorkspace}/ai/providers`)).json())
        .data.items as PlatformComponents["schemas"]["ProviderDTO"][];
    expect(providers?.map((p) => p.id)).toEqual(providerRows.map((p) => p.id));
    const knownBeta = ownProviders.get(scope.beta);
    expect(providerRows.map((p) => p.id)).toEqual(knownBeta?.map((p) => p.id));
    expect(providerRows.map((p) => p.monthlyBudgetUsd)).toEqual(knownBeta?.map((p) => p.monthlyBudgetUsd));
    const selected = aiEffectItem(knownBeta, 1);
    await selectResourceOption(page.getByRole("combobox", { name: "Provider" }), providerLabel(selected));
    await chooseLanguage(page, "en");
    await openAiSection(page, "history");
    const refreshed = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
            response.request().method() === "GET" &&
            url.pathname === `/api/v1/workspaces/${manualWorkspace}/ai/generations` &&
            url.searchParams.get("page") === "1" &&
            url.searchParams.get("size") === "10"
        );
    });
    await page.locator(".vq-data-table").getByRole("button", { name: "All", exact: true }).click();
    expect((await refreshed).status()).toBe(200);
    await openAiSection(page, "generation-analysis");
    await expect(page.getByRole("combobox", { name: "Provider" })).toContainText(providerLabel(selected));
    await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", manualWorkspace);
    await page.getByRole("link", { name: "Cases", exact: true }).click();
    await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", manualWorkspace);
    const returned = aiEffectLists(page, manualWorkspace);
    await openAiSection(page, "generation-analysis");
    await returned;
    await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", manualWorkspace);
    await selectResourceOption(page.getByRole("combobox", { name: "Provider" }), providerLabel(selected));
    await page.getByLabel("Requirement / expected-result basis").fill("REQ-EFFECTS: reject empty passwords.");
    const priorCalls = calls;
    let generationPosts = 0;
    page.on("request", (request) => {
        if (request.method() === "POST" && request.url().endsWith("/ai/generations")) generationPosts++;
    });
    const preview = async () => {
        const response = page.waitForResponse(
            (r) => r.url().endsWith("/ai/context") && r.request().method() === "POST",
        );
        await page.getByRole("button", { name: "Review selected context and estimate" }).click();
        await acknowledgeOperation(page, "Context preview is ready for review");
        const context = await response;
        expect(context.status()).toBe(200);
        const dto = (await context.json()).data as PlatformComponents["schemas"]["AiContextDTO"];
        expect(dto.contextHash).toMatch(/^[a-f0-9]{64}$/);
        expect(dto.provenance).toEqual([]);
        await expect(page.getByRole("heading", { name: "Exact sanitized context" }).locator("..")).toContainText(
            "REQ-EFFECTS",
        );
        await expect(page.getByRole("heading", { name: "Exact sanitized context" }).locator("..")).toContainText("[]");
        await expect(page.getByRole("button", { name: "Generate with reviewed context" })).toBeEnabled();
        return { dto, request: context.request().postDataJSON() };
    };
    const invalidated = async () => {
        await expect(page.getByRole("heading", { name: "Exact sanitized context" }).locator("..")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Generate with reviewed context" })).toHaveCount(0);
        expect(generationPosts).toBe(0);
        expect(calls).toBe(priorCalls);
    };
    await preview();
    await selectResourceOption(
        page.getByRole("combobox", { name: "Provider" }),
        providerLabel(aiEffectItem(providerRows)),
    );
    await invalidated();
    await selectResourceOption(page.getByRole("combobox", { name: "Provider" }), providerLabel(selected));
    await preview();
    await selectResourceOption(page.getByRole("combobox", { name: "Purpose" }), "Boundary suggestions");
    await invalidated();
    await selectResourceOption(page.getByRole("combobox", { name: "Purpose" }), "Case draft");
    await preview();
    // A change followed by a restore still requires fresh review. Typing a search alone leaves the model input intact.
    const requirement = page.getByRole("textbox", { name: "Requirement / expected-result basis" });
    await requirement.fill("REQ-EFFECTS: changed requirement");
    await invalidated();
    await requirement.fill("REQ-EFFECTS: reject empty passwords.");
    await invalidated();
    await preview();
    for (const [label, changed] of [
        ["Supplied OpenAPI JSON", '{"info":{"title":"effects"}}'],
        ["Supplied nonsecret test data JSON", '{"scenario":"effects"}'],
    ]) {
        const field = page.getByRole("textbox", { name: label });
        await editSource(field, changed);
        await invalidated();
        await editSource(field, "{}");
        await invalidated();
        await preview();
    }
    for (const label of ["Reference versions", "Existing case", "Run report"]) {
        const picker = page.getByRole("combobox", { name: label, exact: true });
        await picker.click();
        await picker.fill("unsubmitted-reference-search");
        await picker.press("Escape");
        await expect(page.getByRole("button", { name: "Generate with reviewed context" })).toBeEnabled();
    }
    await selectResourceOption(page.getByRole("combobox", { name: "Purpose" }), "Boundary suggestions");
    await page
        .getByLabel("Requirement / expected-result basis")
        .fill("REQ-EFFECTS: current reviewed boundary requirement.");
    await editSource(
        page.getByRole("textbox", { name: "Supplied nonsecret test data JSON" }),
        '{"scenario":"current-reviewed"}',
    );
    const reviewed = await preview();
    const response = page.waitForResponse(
        (r) => r.url().endsWith("/ai/generations") && r.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Generate with reviewed context" }).click();
    const generated = await response;
    expect(generated.status()).toBe(201);
    const completed = page.getByRole("dialog", { name: "Proposed output · Completed" });
    await expect(completed).toBeVisible();
    expect(generated.request().postDataJSON()).toEqual({
        ...reviewed.request,
        contextHash: reviewed.dto.contextHash,
    });
    expect(generated.request().postDataJSON()).toMatchObject({
        providerId: selected.id,
        purpose: "BOUNDARY_SUGGESTION",
        prompt: "REQ-EFFECTS: current reviewed boundary requirement.",
        data: { scenario: "current-reviewed" },
    });
    expect(generationPosts).toBe(1);
    expect(calls).toBe(priorCalls + 1);
    expect(modelContexts.at(-1)).toEqual(reviewed.dto.context);
    await expect(
        page.getByRole("heading", { name: "Proposed output", level: 4 }).locator("..").locator(".view-lines"),
    ).toContainText("An empty password should be rejected.");
    await completed.getByRole("button", { name: "Close", exact: true }).click();
    await openAiSection(page, "history");
    await expect(
        page
            .getByRole("region", { name: "Call history" })
            .getByRole("table")
            .getByRole("row")
            .filter({ hasText: "Boundary suggestions" }),
    ).toContainText("Completed");
    await openAiSection(page, "generation-analysis");
    await expect(page.getByRole("heading", { name: "Exact sanitized context" }).locator("..")).toBeVisible();
    await expect(page.getByRole("button", { name: "Generate with reviewed context" })).toHaveCount(0);
    await page.getByRole("button", { name: "View generation result" }).click();
    await expect(completed).toBeVisible();
    await completed.getByRole("button", { name: "Close", exact: true }).click();
    await page
        .getByLabel("Requirement / expected-result basis")
        .fill("REQ-EFFECTS: later invalidation hides the result from the changed form.");
    await expect(page.getByRole("heading", { name: "Exact sanitized context" }).locator("..")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "View generation result" })).toHaveCount(0);
    await openAiSection(page, "history");
    await expect(
        page
            .getByRole("region", { name: "Call history" })
            .getByRole("table")
            .getByRole("row")
            .filter({ hasText: "Boundary suggestions" }),
    ).toContainText("Completed");
    expect(calls).toBe(priorCalls + 1);
    expect(generationPosts).toBe(1);
});

test("AI generation completion stays in its owning workspace", async ({ page }) => {
    test.setTimeout(90000);
    const scope = await aiEffectScope(page);
    const provider = await aiEffectProvider(page, scope.headers, scope.alpha, 11);
    const firstPage = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
            response.request().method() === "GET" &&
            url.pathname === "/api/v1/workspaces" &&
            url.searchParams.get("page") === "1"
        );
    });
    await openAiSection(page, "generation-analysis");
    await aiEffectWorkspaces(page, await firstPage, [scope.alpha, scope.beta]);
    if ((await selectedWorkspaceId(page)) !== scope.alpha) {
        const alphaLists = aiEffectLists(page, scope.alpha);
        await chooseWorkspace(page, scope.alpha);
        await alphaLists;
    }
    await expect(page.getByRole("combobox", { name: "Provider" })).toContainText(providerLabel(provider));
    await chooseLanguage(page, "en");
    await selectResourceOption(page.getByRole("combobox", { name: "Purpose" }), "Boundary suggestions");
    await page.getByLabel("Requirement / expected-result basis").fill("REQ-ALPHA: delayed Alpha requirement.");
    await page.getByRole("button", { name: "Review selected context and estimate" }).click();
    await acknowledgeOperation(page, "Context preview is ready for review");
    await expect(page.getByRole("button", { name: "Generate with reviewed context" })).toBeEnabled();
    const priorCalls = calls;
    try {
        hold = true;
        await page.getByRole("button", { name: "Generate with reviewed context" }).click();
        await expect.poll(() => calls).toBe(priorCalls + 1);
        await expect.poll(() => typeof release).toBe("function");
        await dismissGenerationWait(page);
        const betaLists = aiEffectLists(page, scope.beta);
        await chooseWorkspace(page, scope.beta);
        expect(await betaLists).toEqual([[], []]);
        await expect(page.getByRole("combobox", { name: "Provider", exact: true })).toBeDisabled();
        await expect(page.getByRole("combobox", { name: "Provider", exact: true })).toContainText("—");
        release?.();
        hold = false;
        const alphaHistory = async () => {
            const response = await page.request.get(`/api/v1/workspaces/${scope.alpha}/ai/generations`);
            expect(response.status()).toBe(200);
            return (await response.json()).data.items as PlatformComponents["schemas"]["GenerationDTO"][];
        };
        await expect.poll(async () => (await alphaHistory()).map((g) => g.status)).toEqual(["SUCCEEDED"]);
        const [completed] = await alphaHistory();
        const detail = await page.request.get(
            `/api/v1/workspaces/${scope.alpha}/ai/generations/${aiEffectItem([completed]).id}`,
        );
        expect(detail.status()).toBe(200);
        expect((await detail.json()).data).toMatchObject({
            status: "SUCCEEDED",
            purpose: "BOUNDARY_SUGGESTION",
        });
        await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", scope.beta);
        await expect(page.getByRole("combobox", { name: "Provider" })).toBeDisabled();
        await expect(page.getByLabel("Requirement / expected-result basis")).toHaveValue("");
        await expect(page.getByRole("heading", { name: "Exact sanitized context" }).locator("..")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Generate with reviewed context" })).toHaveCount(0);
        await expect(page.getByRole("button", { name: "View generation result" })).toHaveCount(0);
        await openAiSection(page, "history");
        const emptyTable = page.getByRole("region", { name: "Call history" }).getByRole("table");
        await expect(emptyTable.getByRole("columnheader")).toHaveCount(10);
        await expect(emptyTable.getByRole("cell", { name: "No model calls in this Workspace" })).toBeVisible();
        await expect(page.getByRole("alert").filter({ hasText: /\S/ })).toHaveCount(0);
        await expect(page.getByRole("dialog", { name: "Proposed output · Completed" })).toBeHidden();
        expect(calls).toBe(priorCalls + 1);
    } finally {
        release?.();
        hold = false;
    }
});

/**
 * Add a status in the call-history filter and check that the previously applied selections are still present.
 */
async function addAiCallStatus(page: Page, status: string, selected: readonly string[] = []) {
    const section = page.getByRole("region", { name: "Call history", exact: true });
    await section.getByRole("button", { name: "Filter", exact: true }).click();
    const filter = page.getByRole("dialog", { name: "Filter model calls", exact: true });
    await filter.getByRole("combobox", { name: "Status", exact: true }).click();
    for (const name of selected) {
        await expect(filter.getByRole("option", { name, exact: true })).toHaveAttribute("aria-selected", "true");
    }
    const option = filter.getByRole("option", { name: status, exact: true });
    await option.click();
    await expect(option).toHaveAttribute("aria-selected", "true");
    await filter.getByRole("button", { name: "Apply filters", exact: true }).click();
}

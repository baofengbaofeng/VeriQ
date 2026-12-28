import { StrictMode, useState, useRef } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PlatformComponents } from "@veriq/contracts";
import { AppLocaleProvider, setAppLanguage } from "@veriq/web/desktop";
import { CloudResourceAdapter, installHostTransport } from "@veriq/web/adapters";
import type { TableCommand } from "../src/shared/local-query";
import type { RecordingDraft } from "../src/shared/recording-draft";
import { saveIdentityWorkbook } from "../src/renderer/ipc/identity-workbook";
import { RetentionPanel } from "../src/renderer/features/settings/RetentionPanel";
import "../../web/src/styles/style.css";
import "../../web/src/styles/admin.css";
import "../src/renderer/style.css";
const workspaceId = "11111111-1111-4111-8111-111111111111";
let resolveWork: (value?: unknown) => void, rejectWork: (error: Error) => void;
const control = {
    calls: 0,
    finish: () =>
        resolveWork({
            examinedRuns: 3,
            rawRetiredRuns: 1,
            metadataRetiredRuns: 0,
            bundlesRetired: 1,
            retained: 2,
            hasMore: true,
        }),
    finishDevice: () => resolveWork({ name: "Test device", status: "ONLINE", trustStatus: "MANAGED" }),
    fail: () => rejectWork(new Error("AGENT_BUSY")),
    unmount: () => {},
};
const deferred = () => {
    control.calls++;
    return new Promise((resolve, reject) => {
        resolveWork = resolve;
        rejectWork = reject;
    });
};
Object.assign(window, {
    rendererControl: control,
    veriq: {
        state: async () => ({ origin: "https://veriq.example", sourceWorkbench: false, version: "test" }),
        configure: deferred,
        local: deferred,
    },
});
const options = new URLSearchParams(location.search);
const empty = { items: [], page: 1, size: 10, total: 0, totalPages: 0 };
const captureHeaders = ["City", "Region", ...Array.from({ length: 9 }, (_, i) => "Area" + i), "Count"];
const recording = {
    actions: [] as string[],
    expired: "",
    writes: [] as RecordingDraft[],
    selections: 0,
    sources: 0,
    failed: options.has("capture"),
};
const version = {
    id: workspaceId,
    resourceId: workspaceId,
    versionNo: 1,
    resourceName: "sample",
    kind: "DATASET",
    content: { kind: "DATASET", document: { schemaVersion: "1.0", columns: { city: { type: "string" } }, rows: [] } },
};
if (options.has("tools")) {
    const user = {
        id: "22222222-2222-4222-8222-222222222222",
        email: "owner@example.com",
        displayName: "Owner",
        systemAdmin: false,
        disabled: false,
    };
    const workspace = {
        id: workspaceId,
        name: "Demo",
        role: options.has("ai-viewer") ? "VIEWER" : "OWNER",
        ...(options.has("design-editor") && { role: "ADMIN", permissions: ["view", "edit", "download", "execute"] }),
        ...(options.has("identity-access") && {
            role: "ADMIN",
            permissions: [
                "view",
                "manage_environment",
                ...(options.has("identity-view") ? [] : ["edit"]),
                ...(options.has("identity-export") ? ["download"] : []),
            ],
        }),
        key: "demo",
        archived: options.has("ai-archived"),
        revision: 1,
        createdAt: "2026-01-01T00:00:00Z",
    };
    const origin = "https://veriq.example";
    const identityWorkbook = {
        calls: [] as { name: string; args: Record<string, unknown> }[],
        reads: [] as number[],
        hold: false,
        reject: false,
    };
    if (options.has("identity-access")) {
        Object.assign(window.veriq, { saveIdentityWorkbook });
        Object.assign(window, {
            identityWorkbook,
            __TAURI_INTERNALS__: {
                async invoke(name: string, args: Record<string, unknown>) {
                    identityWorkbook.calls.push({ name, args });
                    if (name === "cancel_identity_workbook") {
                        resolveWork();
                        return;
                    }
                    if (name !== "save_identity_workbook") throw new Error("Unexpected command");
                    if (identityWorkbook.reject) throw new Error("ARTIFACT_CHANGED");
                    if (identityWorkbook.hold) await deferred();
                },
            },
        });
    }
    const data = { ...empty, totalPages: 1, total: 1, items: [workspace] };
    const resources = "/workspaces/" + workspaceId + "/resources";
    const source = { ...workspace, id: "77777777-7777-4777-8777-777777777777", name: "Library" };
    const writes: unknown[] = [];
    let created: { id: string; content: unknown } | undefined;
    let draftRevision = 1;
    const ai = "/workspaces/" + workspaceId + "/ai";
    const reviewed = {
        id: "44444444-4444-4444-8444-444444444444",
        resourceId: "55555555-5555-4555-8555-555555555555",
        purpose: "CASE_DRAFT",
        status: "REVIEWED",
        actorName: user.displayName,
        createdAt: workspace.createdAt,
        context: { requirement: "Check the basket" },
    };
    const model = {
        id: "66666666-6666-4666-8666-666666666666",
        name: "Demo model",
        enabled: true,
        adapter: "OPENAI_COMPATIBLE",
        baseURL: "https://model.example/v1",
        model: "demo",
        revision: 1,
        keyConfigured: true,
        monthlyBudgetUsd: 10,
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
        maxOutputTokens: 1024,
        maxRequestUsd: 0.5,
        budget: {
            month: "2026-01",
            estimatedUsedUsd: 2,
            heldUsd: 0,
            availableUsd: 8,
            pricingBasis: "CONFIGURED_ESTIMATE",
        },
    } satisfies PlatformComponents["schemas"]["ProviderDTO"];
    const offlineModel = { ...model, id: source.id, name: "Offline", enabled: false };
    const aiControl = { requests: writes, draftAvailable: false, holdResource: false, reviewReady: false };
    let aiResource = {
        id: reviewed.resourceId,
        workspaceId,
        name: "Basket",
        key: "BASKET",
        kind: "CASE",
        status: "DRAFT",
    };
    if (options.has("ai")) Object.assign(window, { aiControl });
    if (options.has("resources")) Object.assign(window, { resourceWrites: writes });
    const session = {
        id: "99999999-9999-4999-8999-999999999999",
        title: "Checkout " + "notes ".repeat(20).trim(),
        archived: false,
        createdAt: workspace.createdAt,
    };
    const sessions = "/workspaces/" + workspaceId + "/agent/sessions";
    const workspaceForm = options.has("retention-form")
        ? { type: "OPEN_WORKSPACE_FORM", capability: "LOCAL_RETENTION", workspaceId }
        : undefined;
    const conversationCalls: string[] = [];
    if (options.has("conversation")) {
        Object.assign(window, { conversationCalls });
        localStorage.setItem(`veriq.mode.${origin}/${user.id}`, "agent");
    } else if (!localStorage.getItem(`veriq.mode.${origin}/${user.id}`))
        localStorage.setItem(`veriq.mode.${origin}/${user.id}`, "web");
    let differentEmployee = options.has("account-mismatch");
    if (differentEmployee) {
        window.addEventListener(
            "restore-account",
            () => {
                differentEmployee = false;
            },
            { once: true },
        );
    }
    let signedOut = false;
    let rejectPreference = options.has("preference-outage");
    installHostTransport({
        json: async (path, method, body) => {
            if (path === "/account") {
                if (!differentEmployee) return user;
                return { ...user, id: "33333333-3333-4333-8333-333333333333" };
            }
            if (path === "/account/preferences") {
                if (method === "PATCH" && rejectPreference) {
                    rejectPreference = false;
                    throw new Error("UNAVAILABLE");
                }
                return { sorts: {} };
            }
            if (options.has("conversation") && path.startsWith("/workspaces/" + workspaceId + "/agent/")) {
                conversationCalls.push(`${method} ${path}`);
                if (path.endsWith("/settings")) return { providerStatus: "READY", supportsImages: true };
                if (path.startsWith(sessions + "?")) {
                    const params = new URL(path, origin).searchParams;
                    const q = params.get("q");
                    if (params.get("archived") === "true" || (q && q !== "Checkout")) return empty;
                    const page = Number(params.get("page"));
                    const items = Array.from({ length: page === 1 ? 100 : 1 }, (_, i) =>
                        page === 1 && !i
                            ? session
                            : {
                                  ...session,
                                  id: "88888888-8888-4888-8888-" + String(page * 100 + i).padStart(12, "0"),
                                  title: page === 1 ? "Checkout " + i : "Earlier",
                              },
                    );
                    return { items, page, size: 100, total: 101, totalPages: 2 };
                }
                if (path === sessions + "/" + session.id) return session;
                if (workspaceForm && path === `${sessions}/${session.id}/turns/${workspaceId}/workspace-form`) {
                    await deferred();
                    return workspaceForm;
                }
                if (path.startsWith(sessions + "/" + session.id + "/turns?"))
                    return {
                        ...data,
                        items: [
                            {
                                id: workspaceId,
                                createdAt: session.createdAt,
                                text: "Check the workspace",
                                status: "COMPLETED",
                                thinking: "Reviewed the last run",
                                workspaceForm,
                                reply: "[Review profile](/account)",
                                steps: [{ name: "Lookup", status: "SUCCEEDED", summary: "One matching item" }],
                            },
                        ],
                    };
            }
            if (options.has("ai")) {
                if (path.startsWith(ai + "/providers?")) return { ...data, total: 2, items: [model, offlineModel] };
                if (options.has("ai-running")) {
                    const running = { ...reviewed, status: "RUNNING" };
                    const chat = { ...running, id: session.id, purpose: "AGENT_CHAT", context: {} };
                    const cancelled = { ...running, id: model.id, status: "CANCELLED", purpose: "BOUNDARY_SUGGESTION" };
                    const items = [running, chat, cancelled];
                    if (path.startsWith(ai + "/generations?")) return { ...data, total: items.length, items };
                    const detail = items.find((item) => path === ai + "/generations/" + item.id);
                    if (detail) return detail;
                }
                if (path.startsWith(ai + "/generations?")) return { ...data, items: [reviewed] };
                if (path === ai + "/generations/" + reviewed.id)
                    return aiControl.reviewReady ? { ...reviewed, status: "SUCCEEDED", revision: 1 } : reviewed;
                if (path === ai + "/generations/" + reviewed.id + "/review" && method === "POST") {
                    writes.push(body);
                    aiControl.reviewReady = false;
                    return (body as { decision: string }).decision === "REJECT"
                        ? { ...reviewed, status: "REJECTED" }
                        : reviewed;
                }
                if (path === ai + "/context" && method === "POST") {
                    writes.push(body);
                    return { contextHash: "sample", context: {}, provenance: {}, inputTokenBound: 10, reservedUsd: 0 };
                }
                if (path === resources + "/" + reviewed.resourceId) {
                    if (method === "PATCH") {
                        const update = body as { name: string; archived?: boolean };
                        writes.push(update);
                        await deferred();
                        const status =
                            update.archived === undefined ? aiResource.status : update.archived ? "ARCHIVED" : "DRAFT";
                        aiResource = { ...aiResource, name: update.name, status };
                    } else if (aiControl.holdResource) await deferred();
                    return aiResource;
                }
                if (path === resources + "/" + reviewed.resourceId + "/draft") {
                    if (!aiControl.draftAvailable) throw new Error("Draft unavailable");
                    return {
                        revision: 1,
                        resourceId: reviewed.resourceId,
                        content: {
                            kind: "CASE",
                            document: {
                                schemaVersion: "1.0",
                                caseKey: "BASKET",
                                title: "Basket",
                                kind: "READ",
                                roleKey: "reader",
                                catalogVersionId: version.id,
                                steps: [{ id: "open", action: "goto", path: "/" }],
                            },
                        },
                    };
                }
            }
            if (options.has("resources")) {
                if (created && path.startsWith(resources + "?")) return { ...data, items: [created] };
                if (created && path === resources + "/" + created.id + "/validation-preview") {
                    draftRevision = 2;
                    return { revision: draftRevision, resourceId: created.id };
                }
                if (created && path === resources + "/" + created.id + "/draft")
                    return { revision: draftRevision, resourceId: created.id, content: created.content };
                if (path.startsWith("/workspaces?") && path.includes("excludeId=")) return { ...data, items: [source] };
                if (path === "/workspaces/" + source.id) return source;
                if (path.startsWith(resources + "/dataset-copies?"))
                    return { ...data, items: [{ versionId: version.id, key: "CITY", name: "Cities", versionNo: 1 }] };
                if (method === "POST" && [resources, resources + "/dataset-copies"].includes(path)) {
                    writes.push(body);
                    if (
                        body &&
                        typeof body === "object" &&
                        "kind" in body &&
                        body.kind === "ENVIRONMENT" &&
                        "content" in body
                    ) {
                        const result = {
                            ...body,
                            workspaceId,
                            id: "88888888-8888-4888-8888-888888888888",
                            status: "DRAFT",
                        };
                        created = result;
                        return result;
                    }
                    return deferred();
                }
            }
            if (options.has("workspace-pages") && path.startsWith("/workspaces?")) {
                const query = new URL(path, origin).searchParams;
                const page = Number(query.get("page"));
                const size = Number(query.get("size"));
                if (![1, 2].includes(page) || size !== 100) throw new Error("Unexpected workspace page");
                const items =
                    page === 2
                        ? [source]
                        : [
                              workspace,
                              ...Array.from({ length: 99 }, (_, i) => ({
                                  ...workspace,
                                  id: `aaaaaaaa-bbbb-4ccc-8ddd-${String(i + 1).padStart(12, "0")}`,
                                  name: `Demo ${i + 2}`,
                              })),
                          ];
                return { items, page, size, total: 101, totalPages: 2 };
            }
            if (path.startsWith("/workspaces?"))
                return options.has("bind-retry") ? { ...data, total: 2, items: [workspace, source] } : data;
            if (path === "/workspaces/" + workspaceId) return workspace;
            const scope = `/workspaces/${workspaceId}/`;
            const credentials = path.startsWith(scope + "credentials?");
            if (options.has("identity-access") && (credentials || path.startsWith(scope + "auth-adapters?"))) {
                const params = new URL(path, origin).searchParams;
                const page = Number(params.get("page"));
                const size = Number(params.get("size"));
                if (size === 100) identityWorkbook.reads.push(page);
                const offset = (page - 1) * size;
                const items = Array.from({ length: Math.min(size, 101 - offset) }, (_, index) => {
                    const versionId = "44444444-4444-4444-8444-" + String(offset + index).padStart(12, "0");
                    const summary = { versionId, revoked: offset + index === 100 };
                    const configuration = { kind: "HTTP_BEARER", identityPath: "/me", identityPointer: "/id" };
                    return credentials
                        ? { ...summary, secretRef: "demo", allowedIdentityIds: ["reader"] }
                        : { ...summary, configuration };
                });
                return { items, page, size, total: 101, totalPages: Math.ceil(101 / size) };
            }
            if (options.has("reply-notice") && path.startsWith("/notifications?")) {
                const delivered = sessionStorage.getItem("reply-delivered") === "true";
                const reply = {
                    id: reviewed.id,
                    workspaceId,
                    workspaceName: workspace.name,
                    kind: "AGENT_REPLY",
                    sessionId: session.id,
                    turnId: workspaceId,
                    sessionTitle: session.title,
                    preview: "Review complete",
                    occurredAt: session.createdAt,
                    readAt: null,
                    deliverySequence: "1",
                };
                return {
                    ...(delivered ? data : empty),
                    items: delivered ? [reply] : [],
                    unreadCount: delivered ? 1 : 0,
                    deliveryThrough: delivered ? "1" : "0",
                    readThrough: workspace.createdAt,
                };
            }
            if (path.startsWith("/notifications"))
                return { ...empty, unreadCount: 0, readThrough: workspace.createdAt };
            return empty;
        },
        binary: async () => {
            throw new Error("unexpected download");
        },
        stream: async () => {
            throw new Error("no stream in fixture");
        },
    });
    let reportReads = 0;
    Object.assign(window.veriq, {
        logout: async () => {
            signedOut = true;
        },
    });
    let rejectSelection = options.has("bind-retry");
    const agent = options.has("slots")
        ? {
              workspaceId,
              node: "demo",
              pid: 1,
              online: true,
              active: null,
              historyCount: 0,
              bundleCount: 0,
              headedAvailable: false,
              device: { id: "33333333-3333-4333-8333-333333333333", workspaceId },
              browser: { available: true, source: "fixture", version: "158" },
          }
        : undefined;
    let sequence = 0;
    let paused = false;
    let settings = { revision: 1, limit: 2, dynamic: false, memoryMiB: 256, diskMiB: 256, transfers: 1 };
    Object.assign(window.veriq, {
        state: async () => ({
            origin,
            workspace,
            user: signedOut ? undefined : { user },
            tray: true,
            sourceWorkbench: false,
            version: "test",
            agent,
        }),
        attemptReport: async (_scope: unknown, attempt: string, generation: number) => {
            if (generation !== 2 || attempt !== "44444444-4444-4444-8444-444444444444")
                throw new Error("wrong attempt");
            return {
                attemptId: ++reportReads === 1 ? "unrelated" : attempt,
                jobId: "33333333-3333-4333-8333-333333333333",
                runId: workspaceId,
                phase: "RUNNING",
                evidence: "PENDING",
                capacity: "ACTIVE",
                eventCount: 12,
            };
        },
        concurrency: async (
            scope: import("../src/shared/concurrency").Scope,
            command: import("../src/shared/concurrency").AgentRequest,
        ) => {
            if (command.op === "cancel") throw new Error("Unexpected cancellation");
            if (command.op === "configure") settings = { ...command.settings, revision: settings.revision + 1 };
            if (command.op === "pause" || command.op === "resume") paused = command.op === "pause";
            return {
                ...scope,
                snapshotVersion: (++sequence).toString(16).padStart(32, "0"),
                updatedAt: new Date().toISOString(),
                online: true,
                paused,
                settings,
                effective: settings.limit,
                quota: 4,
                running: 1,
                available: 1,
                quarantined: 0,
                uploadBacklog: 0,
                slots: [
                    {
                        slot: 1,
                        state: "running",
                        name: "Checkout",
                        generation: 2,
                        attempt: "44444444-4444-4444-8444-444444444444",
                        ...(options.has("original") ? {} : { reportId: "report" }),
                    },
                    { slot: 2, state: "idle" },
                ],
            };
        },
        workspaces: async ({ q }: { q?: string }) => (q && q !== "Demo" ? empty : data),
        select: async (id: string) => {
            if (rejectSelection && id === source.id) {
                rejectSelection = false;
                throw new Error("host unavailable");
            }
            return options.has("bind-retry") && id === source.id ? source : workspace;
        },
        cloud: async () => empty,
        local: async () => empty,
    });
}
if (options.has("recording") || options.has("columns") || options.has("tools") || options.has("capture")) {
    const restored = options.has("resume");
    const tableRows = new Map<string, unknown[]>();
    const savedIds = options.get("saved-ids");
    const runtime = {
        id: savedIds ? "33333333-3333-4333-8333-333333333333" : workspaceId,
        name: "Test runtime",
        status: "ONLINE",
    };
    if (!options.has("tools"))
        installHostTransport({
            json: async (path) => {
                const url = new URL(path, "https://veriq.example");
                if (savedIds === "missing" && url.pathname.endsWith("/resource-version-options/" + workspaceId))
                    throw new Error("NOT_FOUND");
                if (options.has("versions") && url.pathname.endsWith("/resource-version-options")) {
                    const page = Number(url.searchParams.get("page"));
                    const term = url.searchParams.get("q");
                    if (url.searchParams.get("kind") !== "FIXTURE" || (term && term !== "Demo")) return empty;
                    const size = Number(url.searchParams.get("size"));
                    const items = Array.from({ length: page === 1 ? size : 1 }, (_, i) => ({
                        ...version,
                        kind: "FIXTURE",
                        id: page === 2 ? workspaceId : "22222222-2222-4222-8222-" + String(i + 1).padStart(12, "0"),
                        resourceName: page === 2 ? "Demo final" : "Demo " + (i + 1),
                    }));
                    return { items, size, page, total: size + 1, totalPages: 2 };
                }
                return path.endsWith(workspaceId)
                    ? options.has("versions")
                        ? { ...version, resourceName: "Demo final", kind: "FIXTURE" }
                        : version
                    : empty;
            },
            binary: async () => {
                throw new Error("unexpected download");
            },
            stream: async () => {
                throw new Error("unexpected stream");
            },
        });
    Object.assign(window, { recording });
    Object.assign(window.veriq, {
        cloud: async ({ operation }: { operation: string }) => {
            if (restored && operation === "listRuntimes")
                return { ...empty, total: 1, totalPages: 1, items: [runtime] };
            if (restored && operation === "getRuntime") {
                if (savedIds === "missing") throw new Error("NOT_FOUND");
                return runtime;
            }
            return empty;
        },
        recordingEvents: () => () => {},
        recordingPreview: async (session: string, capture: string, query: { q?: string }) => {
            if (session !== "s" || capture !== "a") throw new Error("INVALID_REQUEST");
            if (query.q) return empty;
            if (recording.failed) throw new Error("AGENT_BUSY");
            const items = [{ key: "row", cells: ["Oslo", "North".repeat(32), ...Array(9).fill(""), "12"] }];
            return { ...empty, total: 1, totalPages: 1, items };
        },
        recordingDraft: async ({
            action,
            draft,
            id,
            query,
        }: {
            action: string;
            draft: RecordingDraft;
            id?: string;
            query?: { q?: string };
        }) => {
            recording.actions.push(action);
            if (restored && action === "page" && query?.q === "Checkout") {
                return { ...empty, total: 1, totalPages: 1, items: [{ id: workspaceId, label: "Checkout" }] };
            }
            if (restored && action === "get" && id === workspaceId) {
                const { newRecordingDraft } = await import("../src/renderer/features/recording/draft-model");
                return {
                    ...newRecordingDraft(),
                    id,
                    title: "Checkout",
                    ...(savedIds && { fixtureVersionId: workspaceId, runtimeId: runtime.id }),
                    steps: [{ step: { id: "city", action: "fill", target: "city", value: "Paris" } }],
                } satisfies RecordingDraft;
            }
            if (action === "page") return empty;
            if (action !== "put") return { version: 1 };
            recording.writes.push(draft);
            if (restored) return;
            if (options.has("delay")) return deferred();
            if (recording.writes.length === 2) throw new Error("DRAFT_CONFLICT");
            if (recording.writes.length === 3) throw new Error("IO_FAILED");
        },
        localTable: async (request: TableCommand) => {
            if (restored && (request.action === "create" || request.action === "replace")) {
                const id = request.action === "create" ? crypto.randomUUID() : request.id;
                const rows =
                    request.rows instanceof Uint8Array
                        ? JSON.parse(new TextDecoder().decode(request.rows))
                        : request.rows;
                tableRows.set(id, rows);
                return {
                    id,
                    revision: request.action === "create" ? 1 : request.revision + 1,
                    expiresAt: new Date(Date.now() + 60000).toISOString(),
                };
            }
            if (restored && request.action === "query") {
                const items = tableRows.get(request.id) ?? [];
                return {
                    ...empty,
                    items,
                    revision: request.revision,
                    total: items.length,
                    totalPages: Number(items.length > 0),
                };
            }
            if (request.action === "source") {
                if (recording.failed) {
                    recording.failed = false;
                    throw new Error("IO_FAILED");
                }
                return { id: String(++recording.sources), revision: 1 };
            }
            if (request.action === "choices" && options.has("pages")) {
                if (request.query.page === 2 && !recording.expired) recording.expired = request.id;
                if (request.id === recording.expired) throw new Error("TABLE_QUERY_NOT_FOUND");
                const id = String(request.query.q) + "-" + request.query.page;
                return { ...empty, page: request.query.page, total: 11, totalPages: 2, items: [{ id, label: id }] };
            }
            if (request.action === "choices")
                return { ...empty, total: 1, totalPages: 1, items: [{ id: "city", label: "city" }] };
            if (request.action === "choice" && ++recording.selections === 1) {
                recording.failed = true;
                throw new Error("TABLE_QUERY_NOT_FOUND");
            }
            return { id: "fixture", revision: 1, ...empty };
        },
    });
}
const historyControl = { selected: "", cancelled: [] as string[], reads: [] as unknown[], fail: options.has("fail") };
if (options.has("history") || options.has("history-host")) {
    Object.assign(window, { historyControl });
    const items = [{}, { phaseAllowsCancel: true }, { phaseAllowsCancel: false }, { state: "FINISHED" }].map(
        (row, index) => ({
            id: options.has("uuid") ? "f4f3f960-670e-46fa-883b-279792796c9" + index : "run-" + index,
            createdAt: "2026-11-24T13:00:00Z",
            state: "RUNNING",
            uploadState: "PENDING",
            uploadError: options.has("errors") && index === 3 ? "AGENT_BUSY" : null,
            ...row,
        }),
    );
    Object.assign(window.veriq, {
        local: async (command: { operation: string; runId?: string; query: { q?: string; page: number } }) => {
            if (command.operation === "cancel" && command.runId) {
                historyControl.cancelled.push(command.runId);
                return deferred();
            }
            if (command.operation === "reportHeader") {
                historyControl.selected = command.runId ?? "";
                throw new Error("AGENT_BUSY");
            }
            if (command.operation === "operationAuditPage" && options.has("audit")) {
                historyControl.reads.push(command);
                if (historyControl.fail) throw new Error("AGENT_BUSY");
                const needle = command.query.q?.toLowerCase() ?? "";
                const audits = ["success", "failure", "denied", "aborted"].map((outcome, index) => ({
                    id: items[index]?.id,
                    occurredAt: "2026-11-24T13:00:00Z",
                    action: index % 2 ? "localAgentRead" : "localAgentWrite",
                    outcome,
                    delivery: index % 2 ? "delivered" : "pending",
                }));
                const matches = audits.filter(({ action }) => action.toLowerCase().includes(needle));
                return { ...empty, total: matches.length, totalPages: matches.length ? 1 : 0, items: matches };
            }
            if (command.operation !== "historyPage") return empty;
            historyControl.reads.push(command);
            if (historyControl.fail) throw new Error("AGENT_BUSY");
            if (command.query.q === "missing") return empty;
            if (options.has("paged")) return { ...empty, items, page: command.query.page, total: 14, totalPages: 2 };
            return { ...empty, total: items.length, totalPages: 1, items };
        },
    });
}
const { RecordingWorkspace } = await import("../src/renderer/features/recording/RecordingWorkspace");
const { AnnotationDataPanel } = await import("../src/renderer/features/recording/AnnotationDataPanel");
const { LocalHistory } = await import("../src/renderer/features/reports/LocalHistory");
function Recording() {
    const exit = useRef<import("../src/renderer/features/recording/RecordingWorkspace").RecordingExit>(null);
    const [left, setLeft] = useState(false);
    return left ? (
        <p>Exited</p>
    ) : (
        <>
            <button
                type="button"
                onClick={async () => {
                    if (await exit.current?.finish()) setLeft(true);
                }}
            >
                Leave
            </button>
            <RecordingWorkspace
                access={{
                    role: options.has("viewer") ? "VIEWER" : "EDITOR",
                    permissions: options.has("no-edit") ? ["view"] : ["view", "edit"],
                    archived: options.has("archived"),
                }}
                workspaceId={workspaceId}
                owner="fixture"
                language={options.get("lang") === "zh" ? "zh" : "en"}
                openReport={() => {}}
                exit={exit}
            />
        </>
    );
}
const { App } = await import("../src/renderer/app/App");
await setAppLanguage(new URLSearchParams(location.search).get("lang") ?? "en");
function Fixture() {
    const [mounted, setMounted] = useState(true);
    const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    control.unmount = () => setMounted(false);
    return (
        <QueryClientProvider client={client}>
            <AppLocaleProvider>
                {mounted &&
                    (options.has("recording") ? (
                        <Recording />
                    ) : options.has("capture") ? (
                        <section className="recording-workspace">
                            <div className="recording-tool-content">
                                <AnnotationDataPanel
                                    workspaceId={workspaceId}
                                    event={{
                                        type: "annotation-action",
                                        targetId: "table",
                                        sessionId: "s",
                                        navigation: 1,
                                        id: "a",
                                        action: "extractData",
                                        candidates: [],
                                        preview: { count: 1, columns: captureHeaders },
                                    }}
                                    adapter={new CloudResourceAdapter(workspaceId)}
                                    matrixId=""
                                    busy={false}
                                    saveOptions={() => control.calls++}
                                    cancel={() => {}}
                                    bindColumn={() => {}}
                                />
                            </div>
                        </section>
                    ) : options.has("columns") ? (
                        <AnnotationDataPanel
                            workspaceId={workspaceId}
                            event={{
                                type: "annotation-action",
                                targetId: "select",
                                sessionId: "s",
                                navigation: 1,
                                id: "a",
                                action: "bindColumn",
                                candidates: [],
                            }}
                            adapter={new CloudResourceAdapter(workspaceId)}
                            matrixId={workspaceId}
                            busy={false}
                            saveOptions={() => {}}
                            cancel={() => {}}
                            bindColumn={() => control.calls++}
                        />
                    ) : options.has("history") ? (
                        <LocalHistory
                            workspace={workspaceId}
                            active
                            label="Runs"
                            cancelLabel={options.get("lang") === "zh" ? "取消执行" : "Cancel run"}
                            emptyLabel="Empty"
                            language={options.get("lang") === "zh" ? "zh" : "en"}
                            selectRun={(id) => {
                                historyControl.selected = id;
                            }}
                            cancelRun={(id) => historyControl.cancelled.push(id)}
                        />
                    ) : options.has("retention") ? (
                        <RetentionPanel
                            workspaceId={workspaceId}
                            unavailable={false}
                            onCompleted={async () => {
                                if (new URLSearchParams(location.search).has("refresh-failure"))
                                    throw new Error("REFRESH_FAILED");
                            }}
                        />
                    ) : (
                        <App />
                    ))}
            </AppLocaleProvider>
        </QueryClientProvider>
    );
}
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
    <StrictMode>
        <Fixture />
    </StrictMode>,
);

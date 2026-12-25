import { StrictMode, useState, useRef } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppLocaleProvider, setAppLanguage } from "@veriq/web/desktop";
import { CloudResourceAdapter, installHostTransport } from "@veriq/web/adapters";
import type { TableCommand } from "../src/shared/local-query";
import type { RecordingDraft } from "../src/shared/recording-draft";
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
const recording = { expired: "", writes: [] as RecordingDraft[], selections: 0, sources: 0, failed: false };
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
        role: "OWNER",
        key: "demo",
        archived: false,
        revision: 1,
        createdAt: "2026-01-01T00:00:00Z",
    };
    const origin = "https://veriq.example";
    const data = { ...empty, totalPages: 1, total: 1, items: [workspace] };
    if (!localStorage.getItem(`veriq.mode.${origin}/${user.id}`))
        localStorage.setItem(`veriq.mode.${origin}/${user.id}`, "web");
    installHostTransport({
        json: async (path) => {
            if (path === "/account") return user;
            if (path === "/account/preferences") return { sorts: {} };
            if (path.startsWith("/workspaces?")) return data;
            if (path === "/workspaces/" + workspaceId) return workspace;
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
            user: { user },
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
        select: async () => workspace,
        cloud: async () => empty,
        local: async () => empty,
    });
}
if (options.has("recording") || options.has("columns") || options.has("tools")) {
    const restored = options.has("resume");
    const tableRows = new Map<string, unknown[]>();
    const runtime = { id: workspaceId, name: "Test runtime", status: "ONLINE" };
    if (!options.has("tools"))
        installHostTransport({
            json: async (path) => {
                const url = new URL(path, "https://veriq.example");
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
            if (restored && operation === "getRuntime") return runtime;
            return empty;
        },
        recordingEvents: () => () => {},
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
            if (restored && action === "page" && query?.q === "Checkout") {
                return { ...empty, total: 1, totalPages: 1, items: [{ id: workspaceId, label: "Checkout" }] };
            }
            if (restored && action === "get" && id === workspaceId) {
                const { newRecordingDraft } = await import("../src/renderer/features/recording/draft-model");
                return {
                    ...newRecordingDraft(),
                    id,
                    title: "Checkout",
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
if (options.has("history")) {
    const items = [{}, { phaseAllowsCancel: true }, { phaseAllowsCancel: false }, { state: "FINISHED" }].map(
        (row, index) => ({
            id: "run-" + index,
            state: "RUNNING",
            uploadState: "PENDING",
            ...row,
        }),
    );
    Object.assign(window.veriq, { local: async () => ({ ...empty, total: items.length, totalPages: 1, items }) });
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
                            cancelLabel="Cancel run"
                            emptyLabel="Empty"
                            language="en"
                            selectRun={() => {}}
                            cancelRun={() => {}}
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

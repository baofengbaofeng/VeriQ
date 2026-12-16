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
if (options.has("recording") || options.has("columns")) {
    installHostTransport({
        json: async (path) => (path.endsWith(workspaceId) ? version : empty),
        binary: async () => {
            throw new Error("unexpected download");
        },
        stream: async () => {
            throw new Error("unexpected stream");
        },
    });
    Object.assign(window, { recording });
    Object.assign(window.veriq, {
        cloud: async () => empty,
        recordingEvents: () => () => {},
        recordingDraft: async ({ action, draft }: { action: string; draft: RecordingDraft }) => {
            if (action === "page") return empty;
            if (action !== "put") return { version: 1 };
            recording.writes.push(draft);
            if (options.has("delay")) return deferred();
            if (recording.writes.length === 2) throw new Error("DRAFT_CONFLICT");
            if (recording.writes.length === 3) throw new Error("IO_FAILED");
        },
        localTable: async (request: TableCommand) => {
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
                language="en"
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

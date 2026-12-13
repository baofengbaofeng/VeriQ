import { requirePresent } from "@veriq/contracts/required";
import type { RecordingChoiceSource, TableCommand } from "../../src/shared/local-query";
import { flushSync } from "react-dom";
import { localTables } from "../../src/renderer/ipc/local-query";
import { storeRecordingDraft } from "../legacy-recording";
import { RecordingVersionScope } from "../../src/renderer/features/recording/RecordingVersionScope";
import { RecordingChoiceContext, useChoiceSource } from "../../src/renderer/features/recording/source-choices";
import { StrictMode, useEffect, useState } from "react";
import {
    CloudResourceAdapter,
    VersionSelection,
    useTemporaryTable,
    VersionSelectionScope,
    TemporaryTableScope,
    validateRecordingCase,
} from "@veriq/web/desktop";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import type { RecordingEvent } from "../../src/shared/recording.ts";
import { RecordingStepList } from "../../src/renderer/features/recording/RecordingStepList.tsx";
import {
    applyRecordingEvent,
    buildCaseDraft,
    newRecordingDraft,
    type CatalogVersion,
} from "../../src/renderer/features/recording/draft-model.ts";

const versionId = "6091645d-c261-4042-bad0-2229628e9078";
const keys = ["ordinary", "unmarked", "typo", "toggle", "written", "suggest"] as const;
const catalog: CatalogVersion = {
    versionId,
    document: {
        schemaVersion: "1.0" as const,
        elements: [
            { key: keys[0], locator: { by: "veriqId", value: keys[0] } },
            ...keys.slice(1).map((key) => ({ key, locator: { by: "veriqId" as const, value: key } })),
        ],
    },
};

function Editor({ events }: { events: RecordingEvent[] }) {
    const [draft, setDraft] = useState(() =>
        events.reduce(applyRecordingEvent, {
            ...newRecordingDraft(),
            title: "Capture",
            roleKey: "operator",
            catalogVersionId: versionId,
            datasetVersionId: "7297ef3b-b010-442c-8aab-6aef90f50e16",
        }),
    );
    useEffect(() => storeRecordingDraft(localStorage, "fixture", draft), [draft]);
    const result = buildCaseDraft(draft, catalog, validateRecordingCase);
    return (
        <>
            <RecordingStepList
                phase="steps"
                steps={draft.steps}
                visibleIds={draft.steps.map((entry) => entry.step.id)}
                catalog={catalog}
                versions={[]}
                propose={() => {}}
                update={(steps) => setDraft({ ...draft, steps })}
            />
            <output>{result.content ? JSON.stringify(result.content.document.steps) : "pending"}</output>
        </>
    );
}

export function openEditor(events: RecordingEvent[]) {
    const unavailable = async (): Promise<never> => {
        throw new Error("LOCAL_QUERY_UNAVAILABLE");
    };
    const transport = {
        create: unavailable,
        replace: unavailable,
        query: unavailable,
        close: unavailable,
        preflight: unavailable,
    };
    createRoot(document.body.appendChild(document.createElement("main"))).render(
        <QueryClientProvider client={new QueryClient()}>
            <VersionSelectionScope
                workspaceId="fixture"
                adapter={new CloudResourceAdapter("fixture")}
                signal={new AbortController().signal}
            >
                <TemporaryTableScope workspaceId="fixture" transport={transport}>
                    <RecordingChoiceContext.Provider
                        value={{
                            key: "fixture",
                            page: async (selector) => {
                                const items =
                                    selector?.field === "bindings"
                                        ? [{ id: "{{data.city}}", label: "{{data.city}}" }]
                                        : [];
                                return {
                                    page: 1,
                                    size: 25,
                                    total: items.length,
                                    totalPages: items.length ? 1 : 0,
                                    items,
                                };
                            },
                            select: unavailable,
                        }}
                    >
                        <Editor events={events} />
                    </RecordingChoiceContext.Provider>
                </TemporaryTableScope>
            </VersionSelectionScope>
        </QueryClientProvider>,
    );
}

let versionRoot: ReturnType<typeof createRoot> | undefined;
let observed: AbortSignal | undefined;
let setups = 0;
function CountSetups() {
    useEffect(() => {
        setups++;
    }, []);
    return null;
}
export function openStrictVersions() {
    const adapter = new CloudResourceAdapter("fixture");
    adapter.versionOptions = async (_query, signal) => {
        requirePresent(signal).throwIfAborted();
        observed = signal;
        return { items: [], total: 0, page: 1, size: 25, totalPages: 0 };
    };
    versionRoot = createRoot(document.body.appendChild(document.createElement("main")));
    versionRoot.render(
        <StrictMode>
            <CountSetups />
            <QueryClientProvider client={new QueryClient()}>
                <RecordingVersionScope workspaceId="fixture" owner="owner" adapter={adapter}>
                    <VersionSelection label="Strict version" kind="FLOW" value="" onChange={() => {}} />
                </RecordingVersionScope>
            </QueryClientProvider>
        </StrictMode>,
    );
}
export function strictStatus() {
    return { setups, aborted: observed?.aborted };
}
export function unmountStrictVersions() {
    versionRoot?.unmount();
}

function LocalTablePreview() {
    useTemporaryTable([{ cells: [{ text: "local" }] }], { kind: "MESSAGE_TABLE" });
    return null;
}
function LocalChoices({ source }: { source: RecordingChoiceSource }) {
    useChoiceSource("fixture", source);
    return null;
}

type ScopeObservation = { workspaceId: string; reader: string | undefined; error: string | undefined };

/**
 * The cross-space probe keeps the same component and source object and uses the actual hook receipt to report the
 * reader and error of each render, without simulating state transitions outside the fixture.
 */
function ScopedSourceChoices({
    workspaceId,
    source,
    observe,
}: {
    workspaceId: string;
    source: RecordingChoiceSource;
    observe: (value: ScopeObservation) => void;
}) {
    const { reader, error } = useChoiceSource(workspaceId, source);
    useEffect(() => observe({ workspaceId, reader: reader?.key, error }), [workspaceId, reader, error, observe]);
    return null;
}

/**
 * Each barrier is released only by the corresponding source request or render receipt, preserving the real
 * asynchronous ordering, and an arbitrary delay is not used to guess that the old space has finished cleanup.
 */
function receiptBarrier() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

/**
 * The same source reference covers three switches: an existing reader, an existing error and a late creation; when
 * B waits for a new receipt, A is never exposed, and a late A can only compensate by closing.
 */
async function verifyWorkspaceSourceIsolation() {
    const source: RecordingChoiceSource = {
        type: "workspace",
        variables: "{}",
        candidates: [],
        phases: { steps: [], prepare: [], SUCCESS: [], FAILURE: [], CANCELLED: [] },
    };
    for (const previous of ["ready", "failed", "pending"] as const) {
        const aId = crypto.randomUUID(),
            bId = crypto.randomUUID();
        const aStarted = receiptBarrier(),
            bStarted = receiptBarrier();
        const releaseA = receiptBarrier(),
            releaseB = receiptBarrier();
        const aClosed = receiptBarrier(),
            bClosed = receiptBarrier();
        const aObserved = receiptBarrier(),
            bObserved = receiptBarrier();
        const observations: ScopeObservation[] = [];
        const observe = (value: ScopeObservation) => {
            observations.push(value);
            if (value.workspaceId === "fixture-a" && (value.reader === aId || value.error)) aObserved.resolve();
            if (value.workspaceId === "fixture-b" && value.reader === bId) bObserved.resolve();
        };
        const original = Object.getOwnPropertyDescriptor(window, "veriq");
        Object.defineProperty(window, "veriq", {
            configurable: true,
            value: {
                localTable: async (cmd: TableCommand) => {
                    if (cmd.action === "close") {
                        if (cmd.id === aId) aClosed.resolve();
                        else if (cmd.id === bId) bClosed.resolve();
                        else throw new Error("UNEXPECTED_SCOPE_RECEIPT");
                        return;
                    }
                    if (cmd.action !== "source") throw new Error("UNEXPECTED_SCOPE_OPERATION");
                    if (cmd.workspaceId === "fixture-a") {
                        aStarted.resolve();
                        if (previous === "failed") throw new Error("OLD_WORKSPACE_SOURCE_FAILURE");
                        if (previous === "pending") await releaseA.promise;
                        return { id: aId, revision: 1 };
                    }
                    if (cmd.workspaceId !== "fixture-b") throw new Error("UNEXPECTED_WORKSPACE");
                    bStarted.resolve();
                    await releaseB.promise;
                    return { id: bId, revision: 1 };
                },
            },
        });
        const node = document.body.appendChild(document.createElement("aside"));
        const root = createRoot(node);
        const render = (workspaceId: string) =>
            flushSync(() =>
                root.render(<ScopedSourceChoices workspaceId={workspaceId} source={source} observe={observe} />),
            );
        try {
            render("fixture-a");
            await (previous === "pending" ? aStarted.promise : aObserved.promise);
            render("fixture-b");
            await bStarted.promise;
            const first = observations.at(-1);
            if (first?.workspaceId !== "fixture-b" || first.reader || first.error)
                throw new Error("OLD_WORKSPACE_SOURCE_EXPOSED");
            releaseA.resolve();
            if (previous === "pending") await aClosed.promise;
            releaseB.resolve();
            await bObserved.promise;
            if (
                observations.some((value) => value.workspaceId === "fixture-b" && (value.reader === aId || value.error))
            )
                throw new Error("LATE_WORKSPACE_SOURCE_COMMITTED");
        } finally {
            root.unmount();
            releaseA.resolve();
            releaseB.resolve();
            await Promise.all([previous === "failed" ? Promise.resolve() : aClosed.promise, bClosed.promise]);
            if (original) Object.defineProperty(window, "veriq", original);
            else Reflect.deleteProperty(window, "veriq");
            node.remove();
        }
    }
}

export async function cancelledTables() {
    const open = new Set<string>();
    let count = 0;
    for (let i = 0; i < 36; i++) {
        let release!: () => void, created!: () => void, closed!: () => void;
        const pending = new Promise<void>((done) => {
            created = done;
        });
        const cleaned = new Promise<void>((done) => {
            closed = done;
        });
        const transport = localTables("fixture", undefined, async (cmd) => {
            if (cmd.action === "close") {
                open.delete(cmd.id);
                closed();
                return;
            }
            if (cmd.action !== "create" || open.size >= 32) throw new Error("UNEXPECTED_TABLE_OPERATION");
            const id = crypto.randomUUID();
            open.add(id);
            count++;
            await new Promise<void>((done) => {
                release = done;
                created();
            });
            return { id, revision: 1, expiresAt: new Date(Date.now() + 10000).toISOString() };
        });
        const node = document.body.appendChild(document.createElement("aside")),
            root = createRoot(node);
        flushSync(() =>
            root.render(
                <TemporaryTableScope workspaceId="fixture" transport={transport}>
                    <LocalTablePreview />
                </TemporaryTableScope>,
            ),
        );
        await pending;
        root.unmount();
        release();
        await cleaned;
        node.remove();
    }
    let registered = 0,
        closedSources = 0,
        releaseSource!: () => void,
        lastStarted!: () => void,
        lastClosed!: () => void;
    const started = new Promise<void>((resolve) => {
        lastStarted = resolve;
    });
    const done = new Promise<void>((resolve) => {
        lastClosed = resolve;
    });
    const original = Object.getOwnPropertyDescriptor(window, "veriq");
    Object.defineProperty(window, "veriq", {
        configurable: true,
        value: {
            localTable: async (cmd: TableCommand) => {
                if (cmd.action === "close") {
                    if (++closedSources === 2) lastClosed();
                    return;
                }
                if (cmd.action !== "source") throw new Error("UNEXPECTED_SOURCE_OPERATION");
                if (++registered === 1)
                    await new Promise<void>((resolve) => {
                        releaseSource = resolve;
                    });
                else lastStarted();
                return { id: crypto.randomUUID(), revision: 1 };
            },
        },
    });
    const node = document.body.appendChild(document.createElement("aside")),
        root = createRoot(node);
    try {
        for (let i = 0; i < 24; i++) {
            const source: RecordingChoiceSource = {
                type: "workspace",
                variables: String(i),
                candidates: [],
                phases: { steps: [], prepare: [], SUCCESS: [], FAILURE: [], CANCELLED: [] },
            };
            flushSync(() => root.render(<LocalChoices source={source} />));
        }
        releaseSource();
        await started;
        root.unmount();
        await done;
    } finally {
        if (original) Object.defineProperty(window, "veriq", original);
        else Reflect.deleteProperty(window, "veriq");
        node.remove();
    }
    await verifyWorkspaceSourceIsolation();
    return { count, remaining: open.size, registered, closedSources };
}

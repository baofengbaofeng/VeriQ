import { TemporaryTableScope, useTemporaryTable } from "@veriq/web/desktop";
import { installDesktopTransport } from "../../src/renderer/ipc/adapters";
import { useState } from "react";
import { CloudResourceAdapter, type ResourceVersionDetail } from "@veriq/web/desktop";
import { AnnotationDataPanel } from "../../src/renderer/features/recording/AnnotationDataPanel";
import { createRoot } from "react-dom/client";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { SourceControls, useChoiceSource, useSourcePage } from "../../src/renderer/features/recording/source-choices";
import type { RecordingChoiceSource } from "../../src/shared/local-query";

const source: RecordingChoiceSource = {
    type: "workspace",
    variables: JSON.stringify(
        Object.fromEntries(Array.from({ length: 80 }, (_, i) => ["needle" + String(i).padStart(2, "0"), "string"])),
    ),
    candidates: [],
    phases: { prepare: [], steps: [], SUCCESS: [], FAILURE: [], CANCELLED: [] },
};
function Preview({ workspaceId }: { workspaceId: string }) {
    const context = useChoiceSource(workspaceId, source);
    const page = useSourcePage({ field: "bindings" }, context.reader);
    return (
        <>
            <button
                type="button"
                onClick={() => {
                    page.view.setSearch("needle");
                    page.view.setPage(2);
                }}
            >
                Page two
            </button>
            <button type="button" onClick={() => void page.refetch()}>
                Read again
            </button>
            <SourceControls page={page} label="Bindings" />
            <output data-reader={context.reader?.key} data-page={page.data?.page}>
                {page.data?.items[0]?.id}
            </output>
        </>
    );
}
function Binding({
    adapter,
    workspaceId,
    versionId,
}: {
    adapter: CloudResourceAdapter;
    workspaceId: string;
    versionId: string;
}) {
    const [bound, setBound] = useState("");
    return (
        <>
            <AnnotationDataPanel
                adapter={adapter}
                workspaceId={workspaceId}
                matrixId={versionId}
                busy={false}
                event={{
                    id: "event",
                    navigation: 1,
                    sessionId: "session",
                    type: "annotation-action",
                    targetId: "target",
                    action: "bindColumn",
                    candidates: [],
                }}
                saveOptions={() => {}}
                cancel={() => {}}
                bindColumn={(selected, column) => setBound(selected.id + "/" + column)}
            />
            <output data-testid="bound-choice">{bound}</output>
        </>
    );
}

export function openBinding(workspaceId: string) {
    const version: ResourceVersionDetail = {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        resourceId: workspaceId,
        kind: "DATASET",
        versionNo: 1,
        resourceName: "Options",
        resourceKey: "options",
        content: {
            kind: "DATASET",
            document: {
                schemaVersion: "1.0",
                columns: { label: "string" },
                rows: [{ key: "item", values: { label: "choice" } }],
            },
        },
    };
    const adapter = new CloudResourceAdapter(workspaceId);
    adapter.versionOptions = async () => ({ items: [version], page: 1, size: 25, total: 1, totalPages: 1 });
    adapter.versionOption = async () => version;
    createRoot(document.body.appendChild(document.createElement("main"))).render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <Binding adapter={adapter} workspaceId={workspaceId} versionId={version.id} />
        </QueryClientProvider>,
    );
}
export function open(workspaceId: string) {
    createRoot(document.body.appendChild(document.createElement("main"))).render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <Preview workspaceId={workspaceId} />
        </QueryClientProvider>,
    );
}

function CloudReceipt({ close }: { close: () => void }) {
    useTemporaryTable(["example"], { kind: "MESSAGE_TABLE" });
    return (
        <button type="button" onClick={close}>
            Close cloud table
        </button>
    );
}

/**
 * After installing the cloud adapter in a real window, unload the shared table and have the main process delay
 * returning the committed identifier to verify that the original component can compensate by closing.
 */
export function openCloudReceipt(workspaceId: string) {
    installDesktopTransport();
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
        <TemporaryTableScope workspaceId={workspaceId}>
            <CloudReceipt close={() => root.unmount()} />
        </TemporaryTableScope>,
    );
}

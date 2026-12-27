import { requirePresent } from "@veriq/contracts/required";
import { submitLocalTable } from "./table-request";
import type { ResourceAdapter, TemporaryTableTransport } from "@veriq/web/adapters";
import type { AgentState } from "../../shared/bridge";
import type { LocalOperation } from "../../shared/bridge";
import type { ResourceRead, TableCommand } from "../../shared/local-query";
import { LocalResourceAdapter } from "@veriq/web/adapters";

/**
 * When a request is cancelled, an already arrived host receipt is discarded, and the local resource adapter queries
 * through explicit business commands; offline payloads always remain on the device.
 */
export async function readLocal<T>(command: LocalOperation, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const result = await window.veriq.local(command);
    signal?.throwIfAborted();
    return result as T;
}
/**
 * Create a native temporary-table transport bound to this workspace and optional signed bundle.
 * Selectors are evaluated against the supplied revision. Expired readers surface to the caller
 * so it can restore the source before retrying, without repeating an unconfirmed edit.
 */
export function localTables(
    workspaceId: string,
    bundleId?: string,
    send: (command: TableCommand) => Promise<unknown> = (command) => window.veriq.localTable(command),
): TemporaryTableTransport {
    type Command = TableCommand extends infer C
        ? C extends TableCommand
            ? Omit<C, "workspaceId" | "bundleId">
            : never
        : never;
    async function call<T>(command: Command, signal?: AbortSignal): Promise<T> {
        return submitLocalTable<T>(send, { ...command, workspaceId, ...(bundleId ? { bundleId } : {}) }, signal);
    }
    // The editor may already hold serialized rows. Quoting that snapshot again would turn the
    // host's row array into a string when the Tauri bridge decodes the bytes.
    const rowBytes = (rows: Parameters<TemporaryTableTransport["create"]>[1]) =>
        new TextEncoder().encode(typeof rows === "string" ? rows : JSON.stringify(rows));
    return {
        acceptsRowSnapshot: true,
        // Recording choices have no bundle. Offline message rows keep their original query kind.
        create: (kind, rows, signal) =>
            call(
                {
                    action: "create",
                    kind: !bundleId && kind === "MESSAGE_TABLE" ? "RECORDING_CHOICES" : kind,
                    rows: rowBytes(rows),
                },
                signal,
            ),
        replace: (id, revision, rows, signal) =>
            call({ action: "replace", id, revision, rows: rowBytes(rows) }, signal),
        query: (id, revision, page, size, q, signal, selector) =>
            call({ action: "query", id, revision, query: { page, size, q, ...selector } }, signal),
        close: (id) => call({ action: "close", id }),
        preflight: (dataset, columns, signal) =>
            call(
                {
                    action: "preflight",
                    data: {
                        dataset: dataset as unknown as Extract<
                            TableCommand,
                            { action: "preflight" }
                        >["data"]["dataset"],
                        columns,
                    },
                },
                signal,
            ),
    };
}
/**
 * Snapshot payloads and source identifiers are read only when the corresponding resource is selected; the home page,
 * version options, and dependency graph do not preload the entire signed package.
 */
export async function localResources(bundleId: string): Promise<ResourceAdapter> {
    const { workspaceId } = await readLocal<AgentState>({ operation: "status" });
    if (!workspaceId) throw new Error("LOCAL_WORKSPACE_UNAVAILABLE");
    function read<T>(input: ResourceRead, signal?: AbortSignal): Promise<T> {
        return readLocal(
            { operation: "readResource", workspaceId: requirePresent(workspaceId), bundleId, ...input },
            signal,
        );
    }
    const host: Pick<
        ResourceAdapter,
        "list" | "versions" | "dependents" | "versionOptions" | "versionOption" | "sourcePage"
    > = {
        sourcePage: (resourceId, versionId, query, signal) =>
            read({ collection: "sourcePage", resourceId, versionId, query }, signal),
        list: (query, signal) => read({ collection: "resources", query }, signal),
        versions: (resourceId, query, signal) => read({ collection: "versions", resourceId, query }, signal),
        dependents: (resourceId, query, signal) => read({ collection: "dependents", resourceId, query }, signal),
        versionOptions: (query, signal) => read({ collection: "versionOptions", query }, signal),
        versionOption: (versionId, signal) => read({ collection: "versionOption", versionId }, signal),
    };
    const reader: Pick<ResourceAdapter, "resource" | "draft" | "version" | "sourceFiles" | "source"> = {
        resource: (resourceId, signal) => read({ collection: "resource", resourceId }, signal),
        draft: (resourceId, signal) => read({ collection: "draft", resourceId }, signal),
        version: (resourceId, versionId, signal) => read({ collection: "version", resourceId, versionId }, signal),
        sourceFiles: (resourceId, versionId, signal) =>
            read({ collection: "sourceFiles", resourceId, versionId }, signal),
        source: (resourceId, versionId, file, signal) =>
            readLocal({ operation: "source", workspaceId, resourceId, bundleId, versionId, file }, signal),
    };
    // A workspace can still exist after the bundle is removed. Confirm the pair before
    // exposing an adapter, then keep both IDs on each request for host reauthorization.
    await read({ collection: "scope" });
    return Object.assign(
        new LocalResourceAdapter(
            {
                workspaceId,
                resources: [],
                versions: [],
                sourceFiles: {},
                readSource: async () => {
                    throw new Error("SOURCE_NOT_AVAILABLE");
                },
            },
            host,
            localTables(workspaceId, bundleId),
        ),
        reader,
    );
}

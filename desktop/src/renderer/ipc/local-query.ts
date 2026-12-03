import { submitLocalTable } from "./table-request";
import type { ResourceAdapter, TemporaryTableTransport } from "@veriq/web/desktop";
import type { AgentState } from "../../shared/bridge";
import type { LocalOperation } from "../../shared/bridge";
import type { ResourceRead, TableCommand } from "../../shared/local-query";
import { LocalResourceAdapter } from "@veriq/web/desktop";

/**
 * 取消请求时丢弃已经到达的宿主回执，本机资源适配器通过明确的业务命令查询，离线正文始终留在设备内。
 */
export async function readLocal<T>(command: LocalOperation, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const result = await window.veriq.local(command);
    signal?.throwIfAborted();
    return result as T;
}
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
    // 共享编辑器已持有 JSON 快照，本机适配器只做一次字节编码，宿主直接转移缓冲区并由工作线程验证正文。
    const rowBytes = (rows: Parameters<TemporaryTableTransport["create"]>[1]) =>
        new TextEncoder().encode(typeof rows === "string" ? rows : JSON.stringify(rows));
    return {
        acceptsRowSnapshot: true,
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
 * 快照正文和源码标识只在选择对应资源时读取，首页、版本选项与依赖图不预先加载整个签名包。
 */
export async function localResources(bundleId: string): Promise<ResourceAdapter> {
    const { workspaceId } = await readLocal<AgentState>({ operation: "status" });
    if (!workspaceId) throw new Error("LOCAL_WORKSPACE_UNAVAILABLE");
    function read<T>(input: ResourceRead, signal?: AbortSignal): Promise<T> {
        return readLocal({ operation: "readResource", workspaceId: workspaceId!, bundleId, ...input }, signal);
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

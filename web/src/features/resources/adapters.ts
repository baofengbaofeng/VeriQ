/**
 * 资源草稿/版本/校验/发布适配：Cloud 绑定 Workspace HTTP，Local 消费宿主已验签快照。发布后版本不可变。
 * 生成的 TS 源码按 sha256/size 校验；视图只依赖 ResourceAdapter 接口。
 */

import type { FileEntry, PlatformComponents, ResourceKind } from "@veriq/contracts";
import type { TemporaryTableTransport } from "../temporary-tables/temporary-table";
import { pageQueryString, type Page, type CollectionQuery, type PageQuery } from "../../lib/page-query";
import { request, ApiError, binaryRequest } from "../../transport/api";
type S = PlatformComponents["schemas"];
/**
 * ResourceDTO：空间内资源元数据（kind/key/归档状态），列表与依赖图节点共用。key 在空间内唯一；resource key 在同一
 * Workspace 内必须唯一。
 * workspaceId 必须与适配器一致；归档后只读除非 restore。
 */
export type Resource = S["ResourceDTO"];
/**
 * DraftDTO：可编辑 DSL 文档与 revision；保存冲突时保留本地内容并提示采用远端修订号。revision 用于乐观并发控制。校验/发
 * 布前必须已保存；JSON 模式未 apply 时禁止提交。
 */
export type Draft = S["DraftDTO"];
/**
 * ResourceVersionDTO：不可变已发布版本，含内容摘要与编译产物描述符。content 摘要供差异预览；content 摘要只用于版本差异
 * 预览不写回。
 * sourceFiles/source 只读打开生成 TS；不可在此接口回写。
 */
export type Version = S["ResourceVersionDTO"];
/**
 * JobDTO 记录服务端编译作业状态，编辑器负责轮询，需等到成功的验证回执返回后才能发布当前草稿。
 */
export type Job = S["JobDTO"];
/**
 * ValidationReceiptDTO：校验通过/失败的结构化回执，驱动编辑器诊断列表。诊断列表按严重级别排序展示；诊断条目按严重级别
 * 排序后呈现给编辑者。发布围栏依赖成功回执；失败不得 publish。
 */
export type Receipt = S["ValidationReceiptDTO"];
/**
 * 资源、版本和引用集合统一消费后端返回的页码、每页数量及匹配总数，适配器不能用本地快照推算筛选和分页结果。
 */
export type { Page } from "../../lib/page-query";
type ResourceQuery = CollectionQuery<"/api/v1/workspaces/{workspaceId}/resources">;
export type ResourceVersionOption = S["ResourceVersionOptionDTO"];
export type ResourceVersionDetail = S["ResourceVersionSelectionDTO"];
/**
 * CompiledSourceDTO：已发布版本的生成文件清单（path/size/sha256），供 Monaco 只读打开。实际字节经 source() 下载并校验
 * 摘要。
 */
export type SourceFiles = S["CompiledSourceDTO"];
type SourcePage = Page<FileEntry> & { descriptorSha256: string };
/**
 * 编辑器可依赖的唯一资源接口；传输、凭证与签名快照信任由宿主实现。readOnly 由实现类固定；readOnly 标志由 Cloud/Local
 * 实现类写死。readOnly=true 时禁止
 * create/save/validate/publish。
 */
export interface ResourceAdapter {
    readonly readOnly: boolean;
    readonly temporaryTables?: TemporaryTableTransport;
    resource(id: string, signal?: AbortSignal): Promise<Resource>;
    versionOptions(
        options: PageQuery & { kind?: ResourceKind; excludeArchived?: boolean; resourceId?: string },
        signal?: AbortSignal,
    ): Promise<Page<ResourceVersionOption>>;
    versionOption(id: string, signal?: AbortSignal): Promise<ResourceVersionDetail>;
    list(options?: ResourceQuery, signal?: AbortSignal): Promise<Page<Resource>>;
    draft(resourceId: string, signal?: AbortSignal): Promise<Draft>;
    version(resourceId: string, versionId: string, signal?: AbortSignal): Promise<Version>;
    versions(resourceId: string, options?: PageQuery, signal?: AbortSignal): Promise<Page<Version>>;
    dependents(resourceId: string, options?: PageQuery, signal?: AbortSignal): Promise<Page<Resource>>;
    sourcePage(
        resourceId: string,
        versionId: string,
        query: PageQuery & { exactPath?: string },
        signal?: AbortSignal,
    ): Promise<SourcePage>;
    sourceFiles(resourceId: string, versionId: string, signal?: AbortSignal): Promise<SourceFiles>;
    source(resourceId: string, versionId: string, file: FileEntry, signal?: AbortSignal): Promise<string>;
    listDatasetCopySources(
        sourceWorkspaceId: string,
        options?: PageQuery,
        signal?: AbortSignal,
    ): Promise<Page<S["DatasetCopySource"]>>;
    httpPreview(
        id: string,
        data: S["HttpDatasetPreviewRequest"],
        signal?: AbortSignal,
    ): Promise<S["HttpDatasetPreviewResult"]>;
    copyDataset(data: S["DatasetCopyRequest"], signal?: AbortSignal): Promise<Resource>;
    create(data: S["ResourceCreate"], signal?: AbortSignal): Promise<Resource>;
    save(resourceId: string, data: S["DraftWrite"], signal?: AbortSignal): Promise<Draft>;
    update(resourceId: string, data: S["ResourceUpdate"], signal?: AbortSignal): Promise<Resource>;
    preview(resourceId: string, signal?: AbortSignal): Promise<S["ValidationPreviewDTO"]>;
    validate(resourceId: string, data: S["ValidationRequest"], signal?: AbortSignal): Promise<Job>;
    job(jobId: string, signal?: AbortSignal): Promise<Job>;
    receipt(jobId: string, signal?: AbortSignal): Promise<Receipt>;
    publish(resourceId: string, data: S["PublishRequest"], signal?: AbortSignal): Promise<Version>;
}
const query = (values: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(values)) if (v) p.set(k, v);
    return p.size ? "?" + p.toString() : "";
};
/**
 * 路径 /workspaces/{id}/resources* 与 jobs；source 下载后做 SHA-256 与大小核对。构造固定 workspaceId，杜绝跨空间草稿读
 * 写。
 */
export class CloudResourceAdapter implements ResourceAdapter {
    readonly readOnly = false;
    constructor(readonly workspaceId: string) {}
    private base(id = "") {
        return `/workspaces/${this.workspaceId}/resources${id ? "/" + encodeURIComponent(id) : ""}`;
    }
    list = (options?: ResourceQuery, signal?: AbortSignal) =>
        request<Page<Resource>>(this.base() + pageQueryString(options), "GET", undefined, signal);
    /**
     * 独立详情按固定工作区读取指定资源头，不依赖列表页内存或分页结果，归属仍由服务端按成员身份核对。
     */
    resource = (id: string, signal?: AbortSignal) => request<Resource>(this.base(id), "GET", undefined, signal);
    versionOptions = (
        options: PageQuery & { kind?: ResourceKind; excludeArchived?: boolean; resourceId?: string },
        signal?: AbortSignal,
    ) =>
        request<Page<ResourceVersionOption>>(
            `/workspaces/${this.workspaceId}/resource-version-options` + pageQueryString(options),
            "GET",
            undefined,
            signal,
        );
    versionOption = (id: string, signal?: AbortSignal) =>
        request<ResourceVersionDetail>(
            `/workspaces/${this.workspaceId}/resource-version-options/${encodeURIComponent(id)}`,
            "GET",
            undefined,
            signal,
        );
    draft = (id: string, signal?: AbortSignal) => request<Draft>(this.base(id) + "/draft", "GET", undefined, signal);
    version = (id: string, versionId: string, signal?: AbortSignal) =>
        request<Version>(this.base(id) + "/versions/" + encodeURIComponent(versionId), "GET", undefined, signal);
    versions = (id: string, options?: PageQuery, signal?: AbortSignal) =>
        request<Page<Version>>(this.base(id) + "/versions" + pageQueryString(options), "GET", undefined, signal);
    dependents = (id: string, options?: PageQuery, signal?: AbortSignal) =>
        request<Page<Resource>>(this.base(id) + "/dependents" + pageQueryString(options), "GET", undefined, signal);
    sourcePage: ResourceAdapter["sourcePage"] = (id, versionId, options, signal) =>
        request(
            this.base(id) +
                "/versions/" +
                encodeURIComponent(versionId) +
                "/compiled-source/files" +
                pageQueryString(options),
            "GET",
            undefined,
            signal,
        );
    sourceFiles = (id: string, versionId: string, signal?: AbortSignal) =>
        request<SourceFiles>(
            this.base(id) + "/versions/" + encodeURIComponent(versionId) + "/compiled-source",
            "GET",
            undefined,
            signal,
        );
    source = async (id: string, versionId: string, file: FileEntry, signal?: AbortSignal) => {
        const response = await binaryRequest(
            this.base(id) +
                "/versions/" +
                encodeURIComponent(versionId) +
                "/compiled-source" +
                query({ path: file.path }),
            signal,
        );
        if (!response.ok) {
            const body = await response.json();
            if (response.status === 401) window.dispatchEvent(new Event("veriq:session-expired"));
            throw new ApiError(body.code, body.message, response.status, body.requestId);
        }
        const bytes = await response.arrayBuffer();
        const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
        if (bytes.byteLength !== file.sizeBytes || digest !== file.sha256)
            throw new Error("INVALID_ARTIFACT: generated source bytes differ from descriptor");
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    };
    listDatasetCopySources = (sourceWorkspaceId: string, options?: PageQuery, signal?: AbortSignal) =>
        request<Page<S["DatasetCopySource"]>>(
            this.base("dataset-copies") + pageQueryString({ ...options, sourceWorkspaceId }),
            "GET",
            undefined,
            signal,
        );
    httpPreview = (id: string, data: S["HttpDatasetPreviewRequest"], signal?: AbortSignal) =>
        request<S["HttpDatasetPreviewResult"]>(this.base(id) + "/http-preview", "POST", data, signal);
    copyDataset = (data: S["DatasetCopyRequest"], signal?: AbortSignal) =>
        request<Resource>(this.base("dataset-copies"), "POST", data, signal);
    create = (data: S["ResourceCreate"], signal?: AbortSignal) => request<Resource>(this.base(), "POST", data, signal);
    save = (id: string, data: S["DraftWrite"], signal?: AbortSignal) =>
        request<Draft>(this.base(id) + "/draft", "PUT", data, signal);
    update = (id: string, data: S["ResourceUpdate"], signal?: AbortSignal) =>
        request<Resource>(this.base(id), "PATCH", data, signal);
    preview = (id: string, signal?: AbortSignal) =>
        request<S["ValidationPreviewDTO"]>(this.base(id) + "/validation-preview", "GET", undefined, signal);
    validate = (id: string, data: S["ValidationRequest"], signal?: AbortSignal) =>
        request<Job>(this.base(id) + "/validate", "POST", data, signal);
    job = (id: string, signal?: AbortSignal) =>
        request<Job>(`/workspaces/${this.workspaceId}/jobs/${id}`, "GET", undefined, signal);
    receipt = (id: string, signal?: AbortSignal) =>
        request<Receipt>(`/workspaces/${this.workspaceId}/jobs/${id}/validation-receipt`, "GET", undefined, signal);
    publish = (id: string, data: S["PublishRequest"], signal?: AbortSignal) =>
        request<Version>(this.base(id) + "/publish", "POST", data, signal);
}
/**
 * 桌面离线快照：resources/versions/可选 drafts 与 sourceFiles，外加宿主 readSource 回调。
 * drafts 的 updatedAt 表示冻结时间；宿主须先验签再构造适配器。
 */
export type LocalResourceSnapshot = {
    workspaceId: string;
    resources: Resource[];
    versions: Version[];
    /**
     * 仅包含宿主完成验证的纯 DSL 草稿候选，草稿记录的 updatedAt 表示快照冻结时间，供离线界面展示。
     */
    drafts?: Draft[];
    sourceFiles: Record<string, SourceFiles>;
    readSource: (versionId: string, file: FileEntry, signal?: AbortSignal) => Promise<string>;
};
/**
 * 本地查询桥缺失时返回明确错误，共享编辑器不得通过默认的云端临时传输发送离线资源或草稿正文。
 */
async function unavailableLocalTable(): Promise<never> {
    throw new Error("LOCAL_QUERY_UNAVAILABLE");
}
const unavailableLocalTables: TemporaryTableTransport = {
    create: unavailableLocalTable,
    replace: unavailableLocalTable,
    query: unavailableLocalTable,
    preflight: unavailableLocalTable,
    close: unavailableLocalTable,
};
/**
 * 只读 ResourceAdapter：校验快照内 workspaceId 一致，写方法抛错或空操作。sourceFiles 键为 versionId。
 * source 委托 snapshot.readSource；不可变版本列表供差异视图使用。
 */
export class LocalResourceAdapter implements ResourceAdapter {
    readonly readOnly = true;
    private snapshot: LocalResourceSnapshot;
    constructor(
        snapshot: LocalResourceSnapshot,
        private readonly host?: Pick<
            ResourceAdapter,
            "list" | "versions" | "dependents" | "versionOptions" | "versionOption" | "sourcePage"
        >,
        readonly temporaryTables: TemporaryTableTransport = unavailableLocalTables,
    ) {
        if (
            snapshot.resources.some((r) => r.workspaceId !== snapshot.workspaceId) ||
            snapshot.versions.some(
                (v) => v.workspaceId !== snapshot.workspaceId || !snapshot.resources.some((r) => r.id === v.resourceId),
            )
        )
            throw new Error("SNAPSHOT_WORKSPACE_MISMATCH");
        this.snapshot = {
            ...structuredClone({
                workspaceId: snapshot.workspaceId,
                resources: snapshot.resources,
                versions: snapshot.versions,
                drafts: snapshot.drafts,
                sourceFiles: snapshot.sourceFiles,
            }),
            readSource: snapshot.readSource,
        };
    }
    private check(signal?: AbortSignal) {
        signal?.throwIfAborted();
    }
    private requireHost() {
        if (!this.host) throw new Error("LOCAL_QUERY_UNAVAILABLE");
        return this.host;
    }
    list: ResourceAdapter["list"] = (...args) => this.requireHost().list(...args);
    version = async (id: string, versionId: string, signal?: AbortSignal) => {
        this.check(signal);
        this.requireVersion(id, versionId);
        return structuredClone(this.snapshot.versions.find((row) => row.resourceId === id && row.id === versionId)!);
    };
    versions: ResourceAdapter["versions"] = (...args) => this.requireHost().versions(...args);
    dependents: ResourceAdapter["dependents"] = (...args) => this.requireHost().dependents(...args);
    versionOptions: ResourceAdapter["versionOptions"] = (...args) => this.requireHost().versionOptions(...args);
    versionOption: ResourceAdapter["versionOption"] = (...args) => this.requireHost().versionOption(...args);
    resource = async (id: string, signal?: AbortSignal) => {
        this.check(signal);
        const resource = this.snapshot.resources.find((entry) => entry.id === id);
        if (!resource) throw new Error("SNAPSHOT_RESOURCE_NOT_FOUND");
        return structuredClone(resource);
    };
    draft = async (id: string, signal?: AbortSignal): Promise<Draft> => {
        this.check(signal);
        const frozen = this.snapshot.drafts?.find((d) => d.resourceId === id);
        if (frozen) return structuredClone(frozen);
        const resource = this.snapshot.resources.find((r) => r.id === id);
        const v = this.snapshot.versions.find((v) => v.id === resource?.latestVersionId && v.resourceId === id);
        if (!v) throw new Error("SNAPSHOT_VERSION_NOT_FOUND");
        return {
            resourceId: id,
            revision: v.versionNo,
            content: structuredClone(v.content),
            updatedAt: v.publishedAt,
            documentHash: v.sha256,
        };
    };
    sourcePage: ResourceAdapter["sourcePage"] = (...args) => this.requireHost().sourcePage(...args);
    sourceFiles = async (id: string, version: string, signal?: AbortSignal) => {
        this.check(signal);
        this.requireVersion(id, version);
        const files = this.snapshot.sourceFiles[version];
        if (!files) throw new Error("SOURCE_NOT_AVAILABLE");
        return structuredClone(files);
    };
    source = async (id: string, version: string, file: FileEntry, signal?: AbortSignal) => {
        this.check(signal);
        this.requireVersion(id, version);
        const member = this.snapshot.sourceFiles[version]?.files.find(
            (f) => f.path === file.path && f.sha256 === file.sha256 && f.sizeBytes === file.sizeBytes,
        );
        if (!member) throw new Error("SOURCE_NOT_AVAILABLE");
        return this.snapshot.readSource(version, structuredClone(member), signal);
    };
    private requireVersion(id: string, version: string) {
        if (!this.snapshot.versions.some((v) => v.resourceId === id && v.id === version))
            throw new Error("SNAPSHOT_VERSION_NOT_FOUND");
    }
    private denied = async (): Promise<never> => {
        throw new Error("LOCAL_SNAPSHOT_READ_ONLY");
    };
    httpPreview = this.denied;
    copyDataset = this.denied;
    listDatasetCopySources = this.denied;
    create = this.denied;
    save = this.denied;
    update = this.denied;
    preview = this.denied;
    validate = this.denied;
    job = this.denied;
    receipt = this.denied;
    publish = this.denied;
}

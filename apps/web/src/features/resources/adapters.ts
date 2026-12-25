/**
 * Resource draft/version/validation/publish adapters: Cloud binds Workspace HTTP, while Local consumes the host's
 * already-verified snapshot. Versions are immutable after publication.
 * Generated TS source is verified by sha256/size; views depend only on the ResourceAdapter interface.
 */

import { requirePresent } from "@veriq/contracts/required";
import type { FileEntry, PlatformComponents, ResourceKind } from "@veriq/contracts";
import type { TemporaryTableTransport } from "../temporary-tables/temporary-table";
import { pageQueryString, type Page, type CollectionQuery, type PageQuery } from "../../lib/page-query";
import { request, ApiError, binaryRequest } from "../../transport/api";
type S = PlatformComponents["schemas"];
/**
 * ResourceDTO: resource metadata within a space (kind/key/archive status), shared by the list and dependency-graph
 * nodes. The resource key must be unique within the same Workspace.
 * workspaceId must match the adapter; after archiving it is read-only unless restored.
 */
export type Resource = S["ResourceDTO"];
/**
 * DraftDTO: editable DSL document plus revision; on a save conflict, keep local content and prompt to adopt the
 * remote revision. revision provides optimistic concurrency control. It must be saved before validation/publishing;
 * in JSON mode, submission is forbidden until applied.
 */
export type Draft = S["DraftDTO"];
export const resourceDraftQueryKey = (workspaceId: string, resourceId: string) =>
    ["workspace", workspaceId, "draft", resourceId] as const;
/**
 * ResourceVersionDTO: an immutable published version containing a content digest and compiled-artifact descriptors.
 * The content digest is used only for version difference previews and is never written back.
 * sourceFiles/source open generated TS read-only; they cannot be written back through this interface.
 */
export type Version = S["ResourceVersionDTO"];
/**
 * JobDTO records the server-side compilation job status; the editor polls it and may publish the current draft only
 * after a successful validation receipt is returned.
 */
export type Job = S["JobDTO"];
/**
 * ValidationReceiptDTO: a structured receipt of validation success/failure that drives the editor's diagnostics
 * list. Diagnostics are ordered by severity before being shown to the editor. The publish fence depends on a
 * successful receipt; publishing must not proceed after failure.
 */
export type Receipt = S["ValidationReceiptDTO"];
/**
 * Resource, version, and reference collections uniformly consume the page number, page size, and total matches
 * returned by the backend; adapters must not infer filtering or pagination results from a local snapshot.
 */
export type { Page } from "../../lib/page-query";
type ResourceQuery = CollectionQuery<"/api/v1/workspaces/{workspaceId}/resources">;
type ResourceDependentsQuery = CollectionQuery<"/api/v1/workspaces/{workspaceId}/resources/{resourceId}/dependents">;
export type ResourceVersionOption = S["ResourceVersionOptionDTO"];
export type ResourceVersionDetail = S["ResourceVersionSelectionDTO"];
/**
 * CompiledSourceDTO: the generated file list (path/size/sha256) of a published version, opened read-only in Monaco.
 * Actual bytes are downloaded via source() and verified against the digest.
 */
export type SourceFiles = S["CompiledSourceDTO"];
type SourcePage = Page<FileEntry> & { descriptorSha256: string };
/**
 * The only resource interface the editor may depend on; transport, credentials, and signed-snapshot trust are
 * implemented by the host. The readOnly flag is fixed by the Cloud/Local implementation class. When
 * readOnly=true, create/save/validate/publish are forbidden.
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
    dependents(resourceId: string, options?: ResourceDependentsQuery, signal?: AbortSignal): Promise<Page<Resource>>;
    suitePlans?(
        id: string,
        options: PageQuery & { archived?: boolean },
        signal?: AbortSignal,
    ): Promise<Page<S["ExecutionPlanDTO"]>>;
    sourcePage(
        resourceId: string,
        versionId: string,
        query: PageQuery & { exactPath?: string },
        signal?: AbortSignal,
    ): Promise<SourcePage>;
    sourceFiles(resourceId: string, versionId: string, signal?: AbortSignal): Promise<SourceFiles>;
    source(resourceId: string, versionId: string, file: FileEntry, signal?: AbortSignal): Promise<string>;
    httpConnections(options: PageQuery, signal?: AbortSignal): Promise<Page<S["HttpDatasetConnection"]>>;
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
 * Paths /workspaces/{id}/resources* and jobs; source downloads are checked against SHA-256 and size. Construction
 * fixes workspaceId, preventing cross-space draft reads and writes.
 */
export class CloudResourceAdapter implements ResourceAdapter {
    readonly readOnly = false;
    constructor(readonly workspaceId: string) {}
    private base(id = "") {
        return `/workspaces/${this.workspaceId}/resources${id ? "/" + encodeURIComponent(id) : ""}`;
    }
    list = (options?: ResourceQuery, signal?: AbortSignal) =>
        request<Page<Resource>>(
            this.base() +
                pageQueryString({
                    ...options,
                    datasetFormats: options?.datasetFormats?.join(","),
                    assertionTypes: options?.assertionTypes?.join(","),
                    severities: options?.severities?.join(","),
                }),
            "GET",
            undefined,
            signal,
        );
    /**
     * The standalone detail reads the specified resource header in the fixed workspace, independent of list-page
     * memory or pagination results, while ownership is still checked by the server against member identity.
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
    dependents: ResourceAdapter["dependents"] = (id, options, signal) =>
        request<Page<Resource>>(this.base(id) + "/dependents" + pageQueryString(options), "GET", undefined, signal);
    suitePlans: NonNullable<ResourceAdapter["suitePlans"]> = (id, options, signal) =>
        request(
            `/workspaces/${this.workspaceId}/execution-plans` + pageQueryString({ ...options, suiteResourceId: id }),
            "GET",
            undefined,
            signal,
        );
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
    httpConnections = (options: PageQuery, signal?: AbortSignal) =>
        request<Page<S["HttpDatasetConnection"]>>(
            this.base("http-connections") + pageQueryString(options),
            "GET",
            undefined,
            signal,
        );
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
 * Desktop offline snapshot: resources/versions/optional drafts and sourceFiles, plus the host's readSource
 * callback.
 * A draft's updatedAt represents the freeze time; the host must verify signatures before constructing the adapter.
 */
export type LocalResourceSnapshot = {
    workspaceId: string;
    resources: Resource[];
    versions: Version[];
    /**
     * Contains only pure DSL draft candidates that the host has verified; each draft's updatedAt represents the
     * snapshot freeze time for offline UI display.
     */
    drafts?: Draft[];
    sourceFiles: Record<string, SourceFiles>;
    readSource: (versionId: string, file: FileEntry, signal?: AbortSignal) => Promise<string>;
};
/**
 * Returns an explicit error when the local query bridge is missing; the shared editor must not send offline
 * resource or draft bodies through the default cloud temporary transport.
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
 * Read-only ResourceAdapter: validates workspaceId consistency within the snapshot, and write methods throw or are
 * no-ops. sourceFiles keys are versionId.
 * source delegates to snapshot.readSource; the immutable version list is used by the difference view.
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
        return structuredClone(
            requirePresent(this.snapshot.versions.find((row) => row.resourceId === id && row.id === versionId)),
        );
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
    httpConnections = this.denied;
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

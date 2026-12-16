import { pageQueryString, type Page, type CollectionQuery } from "../../lib/page-query";
/**
 * Offline Bundle transport adapters: Cloud uses Workspace-scoped HTTP, while Local delegates to the desktop
 * host's narrow bridge. The page generates a new idempotency key for each export.
 * Downloads must not follow cross-origin redirects; anything over 64MiB is rejected to protect renderer memory.
 */

import type { PlatformComponents } from "@veriq/contracts";
import { request, ApiError, binaryRequest } from "../../transport/api";
type S = PlatformComponents["schemas"];
/**
 * BundleDTO alias: describes the metadata and download handle of an issued offline bundle, without plaintext
 * credentials. Before downloading, confirm the user has permission for that space; before downloading, the current
 * user must be confirmed to hold that space permission. Both list and export results return this type; the actual
 * byte stream is fetched separately by download.
 */
export type Bundle = S["BundleDTO"];
/**
 * Bundle read/write interface that views can rely on: list/export/download; credentials and signature verification
 * stay in the host or on the server. Local and Cloud must keep identical method signatures. export must take an
 * idempotency key to prevent duplicate bundles from network retries.
 */
export interface BundleAdapter {
    /**
     * The desktop install operation hands the published bundle directly to the host for download and signature
     * verification, delivering no arbitrary paths or archive bytes to the renderer; when the browser does not
     * provide this entry point, the existing explicit file-download flow still applies.
     */
    install?(id: string, signal?: AbortSignal): Promise<void>;
    list(
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/bundles">,
        signal?: AbortSignal,
    ): Promise<Page<Bundle>>;
    export(selection: S["BundleCreate"], key: string, signal?: AbortSignal): Promise<Bundle>;
    download(id: string, signal?: AbortSignal): Promise<Blob>;
}
/**
 * Fixes workspaceId at construction with path /workspaces/{id}/bundles; download uses fetch+blob. A 401 broadcasts
 * session expiry; an oversized blob throws BUNDLE_TOO_LARGE.
 */
export class CloudBundleAdapter implements BundleAdapter {
    constructor(readonly workspaceId: string) {}
    private base() {
        return `/workspaces/${this.workspaceId}/bundles`;
    }
    list = (options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/bundles">, signal?: AbortSignal) =>
        request<Page<Bundle>>(this.base() + pageQueryString(options), "GET", undefined, signal);
    export = (selection: S["BundleCreate"], key: string, signal?: AbortSignal) =>
        request<Bundle>(this.base(), "POST", selection, signal, {
            "Idempotency-Key": key,
        });
    async download(id: string, signal?: AbortSignal) {
        const response = await binaryRequest(`${this.base()}/${encodeURIComponent(id)}/download`, signal);
        if (!response.ok) {
            const body = await response.json();
            if (response.status === 401) window.dispatchEvent(new Event("veriq:session-expired"));
            throw new ApiError(body.code, body.message, response.status, body.requestId);
        }
        const blob = await response.blob();
        if (blob.size > 64 * 1024 * 1024) throw new Error("BUNDLE_TOO_LARGE");
        return blob;
    }
}
/**
 * Wrapper around the narrow bridge provided by the desktop host: the renderer does not read keys or arbitrary IPC
 * directly, only forwarding BundleAdapter methods. No second size truncation happens at this layer.
 * Signature verification and credentials stay in main; this class performs no extra caching.
 */
export class LocalBundleAdapter implements BundleAdapter {
    constructor(private host: BundleAdapter) {}
    list = (options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/bundles">, signal?: AbortSignal) =>
        this.host.list(options, signal);
    export = (selection: S["BundleCreate"], key: string, signal?: AbortSignal) =>
        this.host.export(selection, key, signal);
    download = (id: string, signal?: AbortSignal) => this.host.download(id, signal);
}

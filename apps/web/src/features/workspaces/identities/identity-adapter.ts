import { pageQueryString, type CollectionQuery } from "../../../lib/page-query";
/**
 * Credential values belong only in create and rotation request bodies. Version
 * lists, URLs and the adapter instance retain only references or metadata.
 */

import type { PlatformComponents, AuthAdapterConfigV1, JsonObject } from "@veriq/contracts";
import { request } from "../../../transport/api";
import { workspaceApi, type Workspace } from "../adapters";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspace-access";
type S = PlatformComponents["schemas"];

/**
 * Archived workspaces preserve a scoped read grant for historical version summaries.
 */
export function canReadIdentityVersions(workspace: Workspace) {
    return (
        hasWorkspacePermission(workspace, "manage_environment") ||
        (workspace.archived && workspace.archivedEnvironment === true)
    );
}
/**
 * The credential summary provides the reference name, version, and allowed identities. The list returns matching
 * items and the total count within the current workspace by search conditions at the requested page.
 */
export type CredentialSummary = S["CredentialDTO"];
/**
 * AuthAdapterDTO summary: metadata for an adapter configuration version, referenced fixedly by environment field
 * dropdowns. configuration is already validated by the server. After revoke, it can no longer be referenced by new
 * environment drafts.
 */
export type AdapterSummary = S["AuthAdapterDTO"];
/**
 * Interface IdentityManager depends on: credentials/adapters/createAdapter/credential/revoke*. The desktop may
 * substitute the implementation, but must not write secrets into a serializable snapshot.
 */
export interface IdentityAdapter {
    authorizeExport(signal: AbortSignal): Promise<boolean>;
    credentials(
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/credentials">,
        signal?: AbortSignal,
    ): Promise<S["CredentialListDTO"]>;
    adapters(
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/auth-adapters">,
        signal?: AbortSignal,
    ): Promise<S["AuthAdapterListDTO"]>;
    createAdapter(configuration: AuthAdapterConfigV1, signal?: AbortSignal): Promise<AdapterSummary>;
    revokeAdapter(id: string, signal?: AbortSignal): Promise<AdapterSummary>;
    credential(
        secretRef: string,
        value: JsonObject,
        allowedIdentityIds: string[],
        rotate: boolean,
        signal?: AbortSignal,
    ): Promise<CredentialSummary>;
    revokeCredential(ref: string, id: string, signal?: AbortSignal): Promise<CredentialSummary>;
}

/**
 * HTTP implementation: /workspaces/{id}/credentials and auth-adapters; the rotate flag controls version creation.
 * Construction binds a single workspaceId, preventing credential rotation across spaces.
 */
export class CloudIdentityAdapter implements IdentityAdapter {
    constructor(private workspaceId: string) {}
    /**
     * Recheck the selected workspace before reading and before publishing an export.
     */
    authorizeExport = async (signal: AbortSignal) => {
        // Avoid a cached membership here. The user may still read summaries
        // after losing download access while the workbook is being assembled.
        const workspace = await workspaceApi.workspace(this.workspaceId, signal);
        if (workspace.id !== this.workspaceId) return false;
        return canReadIdentityVersions(workspace) && canExportWorkspaceTable(workspace);
    };
    private base(path: string) {
        return `/workspaces/${this.workspaceId}/${path}`;
    }
    credentials = (options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/credentials">, signal?: AbortSignal) =>
        request<S["CredentialListDTO"]>(this.base("credentials") + pageQueryString(options), "GET", undefined, signal);
    adapters = (options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/auth-adapters">, signal?: AbortSignal) =>
        request<S["AuthAdapterListDTO"]>(
            this.base("auth-adapters") + pageQueryString(options),
            "GET",
            undefined,
            signal,
        );
    createAdapter = (configuration: AuthAdapterConfigV1, signal?: AbortSignal) =>
        request<AdapterSummary>(this.base("auth-adapters"), "POST", { configuration }, signal);
    revokeAdapter = (id: string, signal?: AbortSignal) =>
        request<AdapterSummary>(this.base(`auth-adapters/${encodeURIComponent(id)}/revoke`), "POST", {}, signal);
    credential = (
        secretRef: string,
        value: JsonObject,
        allowedIdentityIds: string[],
        rotate: boolean,
        signal?: AbortSignal,
    ) =>
        request<CredentialSummary>(
            this.base(rotate ? `credentials/${encodeURIComponent(secretRef)}/versions` : "credentials"),
            "POST",
            { ...(rotate ? {} : { secretRef }), value, allowedIdentityIds },
            signal,
        );
    revokeCredential = (ref: string, id: string, signal?: AbortSignal) =>
        request<CredentialSummary>(
            this.base(`credentials/${encodeURIComponent(ref)}/versions/${encodeURIComponent(id)}/revoke`),
            "POST",
            {},
            signal,
        );
}

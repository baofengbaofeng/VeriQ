import { pageQueryString, type CollectionQuery } from "../../../lib/page-query";
/**
 * Environment identity adapters: list, create, rotate, and revoke credentials and auth-adapters under a Workspace.
 * CloudIdentityAdapter paths always include workspaceId; secrets appear only in POST bodies, and local copies are
 * discarded immediately.
 */

import type { PlatformComponents, AuthAdapterConfigV1, JsonObject } from "@veriq/contracts";
import { request } from "../../../transport/api";
type S = PlatformComponents["schemas"];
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

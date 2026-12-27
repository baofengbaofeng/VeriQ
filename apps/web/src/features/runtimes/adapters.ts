import type { PlatformComponents } from "@veriq/contracts";
import { pageQueryString, type CollectionQuery, type PageQuery } from "../../lib/page-query";
import { request } from "../../transport/api";
import { workspaceApi } from "../workspaces/adapters";
import { canExportWorkspaceTable, hasWorkspacePermission, type WorkspaceAccess } from "../workspaces/workspace-access";

type Schemas = PlatformComponents["schemas"];

type ServiceWorkspace = WorkspaceAccess & { id: string; archived?: boolean };

/**
 * Managing service identities grants metadata reads independently of download.
 * Deployment follows the effective grants. Plan management requires an active
 * workspace and a CI card also requires the current execution grant.
 */
export function serviceMetadataExport(
    workspace: ServiceWorkspace,
    entry: "plans" | "agent" | "deployment",
    owner?: AbortSignal,
) {
    const permitted = (current: ServiceWorkspace) =>
        current.id === workspace.id &&
        (entry === "deployment" || !current.archived) &&
        hasWorkspacePermission(current, "manage_workspace") &&
        canExportWorkspaceTable(current) &&
        (entry !== "agent" || hasWorkspacePermission(current, "execute"));
    return {
        allowed: permitted(workspace),
        async authorizeExport(request: AbortSignal) {
            // Read through the API on both sides of workbook assembly. A cached
            // role can outlive a policy change made while fetching later pages.
            const signal = owner ? AbortSignal.any([owner, request]) : request;
            signal.throwIfAborted();
            const current = await workspaceApi.workspace(workspace.id, signal);
            signal.throwIfAborted();
            return permitted(current);
        },
    };
}

/**
 * RuntimeDTO alias: registered device, trust state, authorization matrix, and credential-delivery switch. Heartbeat
 * and lease semantics are interpreted by the server; whether a heartbeat or lease has expired is always decided by
 * the server.
 * Every change must carry workspaceId; after revocation, no further jobs can be claimed.
 */
export type Runtime = Schemas["RuntimeDTO"];

async function listRuntimes(
    ws: string,
    options?: PageQuery & {
        excludeStatus?: Runtime["status"];
        includeRevoked?: boolean;
        purpose?: "PLAN";
        ids?: string;
    },
    signal?: AbortSignal,
) {
    return request<Schemas["RuntimeDTOPageEnvelope"]["data"]>(
        `/workspaces/${ws}/runtimes${pageQueryString(options)}`,
        "GET",
        undefined,
        signal,
    );
}

/**
 * Dedicated API set for Runtime enrollment, authorization, trust, and service account token issuance within
 * Workspace scope. Service account tokens are used only for enrollment and do not replace user sessions.
 * enrollment inspect/approve are cross-space, but grant/trust/revoke are always bound to the workspace path.
 */
export const runtimeApi = {
    detail: (ws: string, id: string, signal?: AbortSignal) =>
        request<Runtime>(
            "/workspaces/" + encodeURIComponent(ws) + "/runtimes/" + encodeURIComponent(id),
            "GET",
            undefined,
            signal,
        ),
    delivery: (ws: string, id: string, allowCredentialDelivery: boolean, signal?: AbortSignal) =>
        request<Runtime>(
            `/workspaces/${ws}/runtimes/${id}/credential-delivery`,
            "PUT",
            { allowCredentialDelivery },
            signal,
        ),
    list: listRuntimes,
    inspect: (userCode: string, signal?: AbortSignal) =>
        request<Schemas["EnrollmentPreview"]>("/runtime/enrollments/inspect", "POST", { userCode }, signal),
    approve: (id: string, data: Schemas["EnrollmentApprove"], signal?: AbortSignal) =>
        request<Runtime>(`/runtime/enrollments/${id}/approve`, "POST", data, signal),
    grants: (ws: string, id: string, data: Schemas["RuntimeGrantWrite"], signal?: AbortSignal) =>
        request<Runtime>(`/workspaces/${ws}/runtimes/${id}/grants`, "PUT", data, signal),
    trust: (ws: string, id: string, data: Schemas["RuntimeTrustWrite"], signal?: AbortSignal) =>
        request<Runtime>(`/workspaces/${ws}/runtimes/${id}/trust`, "PUT", { trustStatus: data.trustStatus }, signal),
    revoke: (ws: string, id: string, signal?: AbortSignal) =>
        request<Runtime>(`/workspaces/${ws}/runtimes/${id}/revoke`, "POST", {}, signal),
    accounts: (
        ws: string,
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/service-accounts">,
        signal?: AbortSignal,
    ) =>
        request<Schemas["ServiceAccountDTOPageEnvelope"]["data"]>(
            `/workspaces/${ws}/service-accounts${pageQueryString(options)}`,
            "GET",
            undefined,
            signal,
        ),
    createAccount: (ws: string, name: string, signal?: AbortSignal) =>
        request<Schemas["ServiceAccountDTO"]>(`/workspaces/${ws}/service-accounts`, "POST", { name }, signal),
    issueToken: (ws: string, id: string, signal?: AbortSignal) =>
        request<Schemas["ServiceTokenDTO"]>(
            `/workspaces/${ws}/service-accounts/${id}/tokens`,
            "POST",
            { purpose: "RUNTIME_ENROLLMENT" },
            signal,
        ),
    disableAccount: (ws: string, id: string, signal?: AbortSignal) =>
        request<Schemas["ServiceAccountDTO"]>(`/workspaces/${ws}/service-accounts/${id}/disable`, "POST", {}, signal),
};

export type Quota = { revision: number; quota: number };

export function deviceQuota(workspace: string, device: string, signal?: AbortSignal, update?: Quota) {
    const path = `/workspaces/${encodeURIComponent(workspace)}/devices/${encodeURIComponent(device)}/quota`;
    return request<Quota>(
        path,
        update ? "PUT" : "GET",
        update && { expectedRevision: update.revision, quota: update.quota },
        signal,
    );
}

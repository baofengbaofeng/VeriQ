import type { PlatformComponents } from "@veriq/contracts";
import { pageQueryString, type CollectionQuery } from "../../lib/page-query";
import { request } from "../../transport/api";

type Schemas = PlatformComponents["schemas"];

/**
 * WorkspaceDTO alias describing space metadata and a summary of the current user's role in that space. Archived
 * spaces still allow read-only history queries; after archiving, read-only queries of that space's history remain
 * permitted.
 * Selection state is held by WorkspaceProvider; this type itself contains no AbortSignal.
 */
export type Workspace = Schemas["WorkspaceDTO"] & { revision?: number; archivedEnvironment?: boolean };
/**
 * MemberDTO alias representing a member's role within a Workspace; updates go through PUT
 * /workspaces/{ws}/members/{id}.
 * Removing a member does not cascade-delete resources; it only cuts off that user's access to the space.
 */
export type Member = Schemas["MemberDTO"] & { revision: number };
type Roster = Omit<Schemas["MemberDTOPageEnvelope"]["data"], "items"> & { items: Member[] };

/**
 * Workspace operations locate resources using the workspace ID already verified by the caller; invitation
 * acceptance continues to be submitted through the existing employee authentication channel.
 */
export const workspaceApi = {
    workspaces: (options?: CollectionQuery<"/api/v1/workspaces">, signal?: AbortSignal) =>
        request<Schemas["WorkspaceDTOPageEnvelope"]["data"]>(
            "/workspaces" + pageQueryString(options),
            "GET",
            undefined,
            signal,
        ),
    workspace: (id: string, signal?: AbortSignal) => request<Workspace>(`/workspaces/${id}`, "GET", undefined, signal),
    createWorkspace: (data: Schemas["WorkspaceWrite"], signal?: AbortSignal) =>
        request<Workspace>("/workspaces", "POST", data, signal),
    renameWorkspace: (id: string, name: string, expectedRevision: number | undefined, signal?: AbortSignal) =>
        request<Workspace>(
            `/workspaces/${id}`,
            "PATCH",
            { name, ...(expectedRevision !== undefined && { expectedRevision }) },
            signal,
        ),
    archiveWorkspace: (id: string, expectedRevision: number | undefined, signal?: AbortSignal) =>
        request<Schemas["Empty"]>(`/workspaces/${id}`, "DELETE", { expectedRevision }, signal),
    members: (
        id: string,
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/members">,
        signal?: AbortSignal,
    ) => request<Roster>(`/workspaces/${id}/members` + pageQueryString(options), "GET", undefined, signal),
    updateMember: (
        ws: string,
        id: string,
        data: Schemas["MemberWrite"] & { expectedRevision: number },
        signal?: AbortSignal,
    ) => request<Schemas["MemberDTO"]>(`/workspaces/${ws}/members/${id}`, "PUT", data, signal),
    removeMember: (ws: string, id: string, expectedRevision: number, signal?: AbortSignal) =>
        request<Schemas["Empty"]>(`/workspaces/${ws}/members/${id}`, "DELETE", { expectedRevision }, signal),
    invitations: (
        id: string,
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/invitations">,
        signal?: AbortSignal,
    ) =>
        request<Schemas["InvitationSummaryDTOPageEnvelope"]["data"]>(
            `/workspaces/${id}/invitations` + pageQueryString(options),
            "GET",
            undefined,
            signal,
        ),
    invite: (id: string, data: Schemas["InviteRequest"], signal?: AbortSignal) =>
        request<Schemas["InviteDTO"]>(`/workspaces/${id}/invitations`, "POST", data, signal),
    revokeInvitation: (ws: string, id: string, signal?: AbortSignal) =>
        request<Schemas["Empty"]>(`/workspaces/${ws}/invitations/${id}`, "DELETE", undefined, signal),
    acceptInvitation: (data: Schemas["InvitationAcceptRequest"]) =>
        request<Schemas["UserDTO"]>("/auth/invitations/accept", "POST", data),
};

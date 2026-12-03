import type { PlatformComponents } from "@veriq/contracts";
import { pageQueryString, type CollectionQuery } from "../../lib/page-query";
import { request } from "../../transport/api";

type Schemas = PlatformComponents["schemas"];

/**
 * WorkspaceDTO 别名，描述空间元数据与当前用户在该空间的角色摘要。归档空间仍可只读查询历史；归档之后仍允许只读查询该空
 * 间历史记录。
 * 选择状态由 WorkspaceProvider 持有，本类型本身不含 AbortSignal。
 */
export type Workspace = Schemas["WorkspaceDTO"];
/**
 * MemberDTO 别名，表示某 Workspace 内成员角色；更新走 PUT /workspaces/{ws}/members/{id}。
 * 移除成员不会级联删除资源，仅切断该用户对该空间的访问。
 */
export type Member = Schemas["MemberDTO"];

/**
 * 工作区操作使用调用方已经核验的工作区编号定位资源，接受邀请请求继续通过现有员工鉴权通道提交。
 */
export const workspaceApi = {
    workspaces: (options?: CollectionQuery<"/api/v1/workspaces">, signal?: AbortSignal) =>
        request<Schemas["WorkspaceDTOPageEnvelope"]["data"]>(
            "/workspaces" + pageQueryString(options),
            "GET",
            undefined,
            signal,
        ),
    workspace: (id: string, signal?: AbortSignal) =>
        request<Schemas["WorkspaceDTO"]>(`/workspaces/${id}`, "GET", undefined, signal),
    createWorkspace: (data: Schemas["WorkspaceWrite"], signal?: AbortSignal) =>
        request<Schemas["WorkspaceDTO"]>("/workspaces", "POST", data, signal),
    renameWorkspace: (id: string, name: string, signal?: AbortSignal) =>
        request<Schemas["WorkspaceDTO"]>(`/workspaces/${id}`, "PATCH", { name }, signal),
    archiveWorkspace: (id: string, signal?: AbortSignal) =>
        request<Schemas["Empty"]>(`/workspaces/${id}`, "DELETE", undefined, signal),
    members: (
        id: string,
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/members">,
        signal?: AbortSignal,
    ) =>
        request<Schemas["MemberDTOPageEnvelope"]["data"]>(
            `/workspaces/${id}/members` + pageQueryString(options),
            "GET",
            undefined,
            signal,
        ),
    updateMember: (ws: string, id: string, data: Schemas["MemberWrite"], signal?: AbortSignal) =>
        request<Schemas["MemberDTO"]>(`/workspaces/${ws}/members/${id}`, "PUT", data, signal),
    removeMember: (ws: string, id: string, signal?: AbortSignal) =>
        request<Schemas["Empty"]>(`/workspaces/${ws}/members/${id}`, "DELETE", undefined, signal),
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

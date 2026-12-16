import type { PlatformComponents, PlatformPaths } from "@veriq/contracts";
import { pageQueryString } from "../../lib/page-query";
import { ApiError, request } from "../../transport/api";

type Schemas = PlatformComponents["schemas"];
/**
 * AdminUserDTO projection used by account and navigation, including systemAdmin to decide whether the admin entry
 * is visible. Password hashes never appear in this type. Sourced from /account or the admin user list; it contains
 * no session tokens or password hashes.
 */
export type User = Schemas["AdminUserDTO"];
/**
 * SessionDTO returned after a successful login; it only indicates that the server has established a Cookie
 * session and does not include the Workspace list. Kept separate from the account() result. The frontend uses
 * session() for liveness checks; actual profile display relies on the User fetched by account().
 */
export type Session = Schemas["SessionDTO"];
/**
 * * Pagination envelope for the current account's active sessions; it includes available device summaries and
 * * activity times, and exposes neither cookies nor session credentials.
 */
export type AccountSessions = Schemas["AccountSessionsDTO"];
/**
 * One-time reset link DTO issued by an administrator; valid only briefly and shown to the operator solely on the
 * AdminUsers page. Copying it is treated as exposure to the administrator; the link is displayed only briefly.
 * The frontend must not write the link to logs or persist it in localStorage.
 */
export type ResetLink = Schemas["ResetLinkDTO"];
/**
 * Page and filter query shape for the system administrator user list, bound to the GET /admin/users OpenAPI
 * parameters. The email filter uses prefix-matching semantics.
 * Changing page/size triggers an AdminUsers refetch, avoiding cross-page state bleed.
 */
export type UserListQuery = NonNullable<PlatformPaths["/api/v1/admin/users"]["get"]["parameters"]["query"]>;
/**
 * * Account session list query shape, bound to GET /account/sessions, supporting page, size, and search.
 */
export type SessionListQuery = NonNullable<PlatformPaths["/api/v1/account/sessions"]["get"]["parameters"]["query"]>;

type Directory = Omit<Schemas["AdminUsersDTO"], "items"> & {
    items: (Schemas["AdminUsersDTO"]["items"][number] & { membershipRevision: number | null })[];
};
export const accountApi = {
    setup: () => request<Schemas["SetupDTO"]>("/setup"),
    initialize: (data: Schemas["SetupRequest"]) =>
        request<Schemas["UserDTO"]>("/setup", "POST", data).catch((e: unknown) => {
            if (e instanceof ApiError && e.status === 403)
                throw new ApiError(e.code, "Installation secret is invalid", e.status, e.requestId);
            throw e;
        }),
    login: (data: Schemas["LoginRequest"]) =>
        request<Session>("/auth/login", "POST", data).catch((e: unknown) => {
            if (e instanceof ApiError && e.status === 401)
                throw new ApiError(e.code, "Email or password is incorrect", e.status, e.requestId);
            throw e;
        }),
    session: () => request<Session>("/auth/session"),
    logout: () => request<Schemas["Empty"]>("/auth/logout", "POST", {}),
    account: (signal?: AbortSignal) => request<User>("/account", "GET", undefined, signal),
    sessions: (options: SessionListQuery = {}, signal?: AbortSignal) =>
        request<AccountSessions>("/account/sessions" + pageQueryString(options), "GET", undefined, signal),
    revokeSession: (sessionId: string, signal?: AbortSignal) =>
        request<Schemas["Empty"]>(`/account/sessions/${encodeURIComponent(sessionId)}`, "DELETE", undefined, signal),
    revokeOwn: () => request<Schemas["Empty"]>("/account/sessions/revoke", "POST", {}),
    password: (data: Schemas["ChangePasswordRequest"]) => request<Schemas["Empty"]>("/account/password", "POST", data),
    resetRequest: (email: string) => request<Schemas["Empty"]>("/auth/password-reset", "POST", { email }),
    resetConfirm: (data: Schemas["ResetPasswordRequest"]) =>
        request<Schemas["Empty"]>("/auth/password-reset/confirm", "POST", data).catch((e: unknown) => {
            if (e instanceof ApiError && e.status === 403)
                throw new ApiError(e.code, "Reset link is invalid or expired", e.status, e.requestId);
            throw e;
        }),
    users: (options: UserListQuery = {}, signal?: AbortSignal) =>
        request<Directory>("/admin/users" + pageQueryString(options), "GET", undefined, signal),
    createUser: (data: Schemas["CreateUserRequest"]) => request<User>("/admin/users", "POST", data),
    updateUser: (id: string, data: Schemas["UpdateUserRequest"]) => request<User>(`/admin/users/${id}`, "PATCH", data),
    resetLink: (id: string) => request<ResetLink>(`/admin/users/${id}/reset-link`, "POST", {}),
    revokeUser: (id: string) => request<Schemas["Empty"]>(`/admin/users/${id}/sessions/revoke`, "POST", {}),
};

import type { PlatformComponents, PlatformPaths } from "@veriq/contracts";
import { pageQueryString } from "../../lib/page-query";
import { request } from "../../transport/api";

type Schemas = PlatformComponents["schemas"];
/**
 * 账户与导航使用的 AdminUserDTO 投影，含 systemAdmin 以决定管理入口是否可见。密码哈希永不出现在此类型。来自 /account
 * 或管理端用户列表，不包含会话令牌或密码哈希。
 */
export type User = Schemas["AdminUserDTO"];
/**
 * 登录成功后返回的 SessionDTO，仅表示服务端已建立 Cookie 会话，不含 Workspace 列表。与 account() 结果分离。前端用
 * session() 探活；真正资料展示依赖 account() 拉取的
 * User。
 */
export type Session = Schemas["SessionDTO"];
/**
 * * 当前账户活跃会话分页信封，包含可用的设备摘要与活动时间，不暴露 Cookie 或会话凭证。
 */
export type AccountSessions = Schemas["AccountSessionsDTO"];
/**
 * 管理员签发的一次性重置链接 DTO，短时有效且仅在 AdminUsers 页展示给操作者。复制后即视为已暴露给管理员；链接只短暂展示
 * 且禁止写入 localStorage。
 * 前端不得把链接写入日志或持久化到 localStorage。
 */
export type ResetLink = Schemas["ResetLinkDTO"];
/**
 * 系统管理员用户列表的页码与过滤查询形状，绑定 GET /admin/users 的 OpenAPI 参数。email 过滤为前缀匹配语义。
 * page/size 变更会触发 AdminUsers 重新拉取，避免跨页状态串扰。
 */
export type UserListQuery = NonNullable<PlatformPaths["/api/v1/admin/users"]["get"]["parameters"]["query"]>;
/**
 * * 账户会话列表查询形状，绑定 GET /account/sessions，支持 page、size 和搜索。
 */
export type SessionListQuery = NonNullable<PlatformPaths["/api/v1/account/sessions"]["get"]["parameters"]["query"]>;

export const accountApi = {
    setup: () => request<Schemas["SetupDTO"]>("/setup"),
    initialize: (data: Schemas["SetupRequest"]) => request<Schemas["UserDTO"]>("/setup", "POST", data),
    login: (data: Schemas["LoginRequest"]) => request<Session>("/auth/login", "POST", data),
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
        request<Schemas["Empty"]>("/auth/password-reset/confirm", "POST", data),
    users: (options: UserListQuery = {}, signal?: AbortSignal) =>
        request<Schemas["AdminUsersDTO"]>("/admin/users" + pageQueryString(options), "GET", undefined, signal),
    createUser: (data: Schemas["CreateUserRequest"]) => request<User>("/admin/users", "POST", data),
    updateUser: (id: string, data: Schemas["UpdateUserRequest"]) => request<User>(`/admin/users/${id}`, "PATCH", data),
    resetLink: (id: string) => request<ResetLink>(`/admin/users/${id}/reset-link`, "POST", {}),
    revokeUser: (id: string) => request<Schemas["Empty"]>(`/admin/users/${id}/sessions/revoke`, "POST", {}),
};

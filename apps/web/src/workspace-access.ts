export type WorkspacePermission =
    | "view"
    | "edit"
    | "execute"
    | "download"
    | "publish"
    | "manage_environment"
    | "manage_members"
    | "manage_workspace"
    | "ownership"
    | "manage_role_policy"
    | "read_audit"
    | "read_security_audit";

export type WorkspaceAccess = {
    role: string;
    permissions?: readonly string[];
};

/**
 * 服务端授权优先。未携带权限字段的本地快照和既有夹具使用内置默认角色。
 */
export function hasWorkspacePermission(
    workspace: WorkspaceAccess | string | null | undefined,
    permission: WorkspacePermission,
): boolean {
    if (typeof workspace === "object" && workspace?.permissions) return workspace.permissions.includes(permission);
    const role = typeof workspace === "string" ? workspace : workspace?.role;
    if (role === "OWNER") return true;
    if (permission === "ownership" || permission === "manage_role_policy" || permission === "read_security_audit")
        return false;
    if (role === "ADMIN") return true;
    if (role === "EDITOR" && permission === "edit") return true;
    if ((role === "EDITOR" || role === "EXECUTOR") && (permission === "execute" || permission === "download"))
        return true;
    return (
        (role === "EDITOR" || role === "EXECUTOR" || role === "VIEWER") &&
        (permission === "view" || permission === "read_audit")
    );
}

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
 * 服务端返回有效权限列表时直接据此裁定，空列表也按该结果处理，只有旧快照缺字段才使用内置角色。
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

/**
 * 工作区表格导出遵循服务端下载角色范围。调用方还需使用当前工作区的授权数据，并在失权时丢弃旧列表。
 */
export function canExportWorkspaceTable(workspace: WorkspaceAccess | string | null | undefined) {
    return hasWorkspacePermission(workspace, "download");
}

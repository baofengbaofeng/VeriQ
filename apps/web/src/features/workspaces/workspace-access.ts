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
    | "view_database_evidence"
    | "query_database_evidence"
    | "auto_database_evidence"
    | "read_security_audit";

export type WorkspaceAccess = {
    role: string;
    permissions?: readonly string[];
};

/**
 * When the server returns an effective permission list, decide directly from it—including an empty list—and fall
 * back to built-in roles only when an old snapshot lacks the field.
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
 * Workspace table export follows the server's download role scope. Callers must also use the current workspace's
 * authorization data and discard stale lists when permission is lost.
 */
export function canExportWorkspaceTable(workspace: WorkspaceAccess | string | null | undefined) {
    return hasWorkspacePermission(workspace, "download");
}

/**
 * Reading a cloud original requires both grants even when its metadata is visible.
 */
export function canReadCloudEvidence(workspace: WorkspaceAccess | null | undefined) {
    return hasWorkspacePermission(workspace, "manage_environment") && hasWorkspacePermission(workspace, "download");
}

/**
 * Input metadata can be visible even when the attachment library denies access to its contents.
 */
export function canPreviewStepFiles(workspace: WorkspaceAccess) {
    return (
        hasWorkspacePermission(workspace, "download") &&
        (hasWorkspacePermission(workspace, "edit") || hasWorkspacePermission(workspace, "execute"))
    );
}

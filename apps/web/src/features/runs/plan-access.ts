import { hasWorkspacePermission, type WorkspaceAccess } from "../workspaces/workspace-access";

export function planAccess(workspace: WorkspaceAccess & { archived?: boolean }) {
    const canExecute = !workspace.archived && hasWorkspacePermission(workspace, "execute");
    const canEdit = canExecute && hasWorkspacePermission(workspace, "edit");
    const canManageAccounts = !workspace.archived && hasWorkspacePermission(workspace, "manage_workspace");
    return { canEdit, canExecute, canManageAccounts, canIssueExecution: canManageAccounts && canExecute };
}

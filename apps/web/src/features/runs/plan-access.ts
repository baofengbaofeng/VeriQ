import { hasWorkspacePermission, type WorkspaceAccess } from "../workspaces/workspace-access";

export function planAccess(workspace: WorkspaceAccess & { archived?: boolean }) {
    const canExecute = !workspace.archived && hasWorkspacePermission(workspace, "execute");
    const canEdit = canExecute && hasWorkspacePermission(workspace, "edit");
    const canManageAccounts = !workspace.archived && hasWorkspacePermission(workspace, "manage_workspace");
    return { canEdit, canExecute, canManageAccounts, canIssueExecution: canManageAccounts && canExecute };
}

export function pageSelection(selected: readonly string[], page: readonly string[], limit: number) {
    const checked = page.length > 0 && page.every((id) => selected.includes(id));
    const partial = !checked && page.some((id) => selected.includes(id));
    const next = checked ? selected.filter((id) => !page.includes(id)) : [...new Set([...selected, ...page])];
    return { checked, partial, next, overLimit: next.length > limit };
}

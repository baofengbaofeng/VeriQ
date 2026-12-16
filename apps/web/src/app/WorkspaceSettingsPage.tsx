import { WorkspaceAiProviders } from "../features/ai/ProviderControls";
import { WorkspacePage } from "../features/workspaces/WorkspacePage";
import type { SettingsTab } from "../features/workspaces/SettingsTabs";
import type { WorkspaceCapability } from "../features/agent/forms/workspace-forms";
import type { Workspace } from "../features/workspaces/adapters";

const formTabs: Partial<Record<WorkspaceCapability, SettingsTab>> = {
    WORKSPACE_ARCHIVE: "basic",
    WORKSPACE_MEMBERS: "members",
    AUTH_CREDENTIALS: "auth-credentials",
    AI_PROVIDERS: "ai-providers",
};

const renderAiProviders = (workspace: Workspace) => (
    <WorkspaceAiProviders key={`${workspace.role}-${workspace.archived}`} workspace={workspace} />
);

export function WorkspaceSettingsPage({ capability }: { capability?: WorkspaceCapability }) {
    const tab = capability && formTabs[capability];
    if (capability && !tab) return null;
    return <WorkspacePage pinned={tab} renderAiProviders={renderAiProviders} />;
}

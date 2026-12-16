/**
 * The proposal type the user reviews determines the required workspace role, and textual confirmation further
 * narrows the selectable operation range by fixed phrases supported by the server.
 */
import {
    hasWorkspacePermission,
    type WorkspaceAccess,
    type WorkspacePermission,
} from "../../workspaces/workspace-access";
import type { AgentSchemas } from "../adapters";

type Action = AgentSchemas["AgentProposal"]["type"];
const required: Record<Action, WorkspacePermission> = {
    SAVE_PLAN: "edit",
    SAVE_RESOURCE_DRAFT: "edit",
    SAVE_RESOURCE_DRAFTS: "edit",
    VALIDATE_RESOURCE: "edit",
    PUBLISH_RESOURCE: "publish",
    RUN_ONCE: "execute",
    TRIGGER_PLAN: "execute",
    CANCEL_RUN: "execute",
    RERUN_RUN: "execute",
};

export function canConfirmAgentAction(workspace: WorkspaceAccess | string, action?: Action) {
    return !!action && Object.hasOwn(required, action) && hasWorkspacePermission(workspace, required[action]);
}

const anyAction = () => true;
const draft = (action: Action) => action === "SAVE_RESOURCE_DRAFT" || action === "SAVE_RESOURCE_DRAFTS";
const save = (action: Action) => action === "SAVE_PLAN" || draft(action);
const run = (action: Action) => action === "RUN_ONCE" || action === "TRIGGER_PLAN";
const phrases = new Map<string, (action: Action) => boolean>([
    ["confirm", anyAction],
    ["confirm action", anyAction],
    ["确认", anyAction],
    ["确认操作", anyAction],
    ["confirm plan", (action) => action === "SAVE_PLAN"],
    ["confirm save", save],
    ["确认保存", save],
    ["confirm draft", draft],
    ["确认保存草稿", draft],
    ["confirm run", run],
    ["确认执行", run],
    ["确认运行", run],
]);

export function agentConfirmation(text: string) {
    return phrases.get(
        text
            .trim()
            .toLowerCase()
            .replace(/[.!。！]+$/, ""),
    );
}

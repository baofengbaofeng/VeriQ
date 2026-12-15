import { conversationView } from "@veriq/web/conversations";
import { recordingBridge } from "./recording";
import { invoke } from "@tauri-apps/api/core";
import type { DesktopBridge, DesktopState } from "../../shared/bridge";
import type { Snapshot } from "../../shared/concurrency";

function denied(): never {
    throw new Error("HOST_OPERATION_UNAVAILABLE");
}

const api: Partial<DesktopBridge> = {
    state: () => invoke<DesktopState>("desktop_state"),
    attemptReport: (scope, attempt, generation) => invoke("attempt_report", { scope, attempt, generation }),
    concurrency: (scope, command) => invoke<Snapshot>("agent", { scope, command }),
    select: (workspace) => invoke("select_workspace", { workspace }),
    workspaces: (query) => invoke("workspaces", { query: query ?? {} }),
    cloud: async (command) => {
        switch (command.operation) {
            case "getAccountPreferences":
                return invoke("preferences");
            case "updateAccountPreferences":
                return invoke("preferences", { patch: command.data });
            case "getAgentSettings":
            case "listAgentSessions":
            case "getAgentSession":
            case "createAgentSession":
            case "archiveAgentSession":
            case "renameAgentSession":
            // biome-ignore lint/suspicious/noFallthroughSwitchClause: Every label above returns in the nested discriminated-union switch.
            case "listAgentTurns": {
                const workspace = command.params.workspaceId;
                const call = async (action: string, payload: object = {}) =>
                    conversationView(
                        workspace,
                        action,
                        await invoke("conversations", { workspace, request: { action, ...payload } }),
                    );
                switch (command.operation) {
                    case "getAgentSettings":
                        return call("providers");
                    case "createAgentSession":
                        return call("create-conversation", { title: command.data.title ?? "New conversation" });
                    case "getAgentSession":
                        return call("conversation", { id: command.params.sessionId });
                    case "renameAgentSession":
                        return call("rename-conversation", { id: command.params.sessionId, title: command.data.title });
                    case "archiveAgentSession":
                        return call("archive-conversation", { id: command.params.sessionId });
                    case "listAgentSessions": {
                        const { page = 1, size = 10, q = "", archived = false } = command.query ?? {};
                        return call("conversations", { page, size, q, archived });
                    }
                    case "listAgentTurns": {
                        const { page = 1, size = 10 } = command.query ?? {};
                        return call("history", { page, size, conversationId: command.params.sessionId });
                    }
                }
            }
            case "listResourceVersionOptions": {
                const { kind = "ENVIRONMENT", page = 1, size = 10, q = "" } = command.query ?? {};
                return invoke("recording", {
                    request: { op: "list", workspace: command.params.workspaceId, kind, page, size, q },
                });
            }
            case "getResourceVersionOption":
                return invoke("recording", {
                    request: { op: "version", workspace: command.params.workspaceId, id: command.params.versionId },
                });
            case "getAccount":
                return invoke("account");
            case "listWorkspaces":
                return invoke("workspaces", { query: command.query ?? {} });
            case "getWorkspace":
                return invoke("workspace_detail", { workspace: command.params.workspaceId });
            default:
                return denied();
        }
    },
    local: async ({ operation }) => {
        if (operation !== "onlineStart" && operation !== "onlineStop") return denied();
        const { user, workspace, agent } = await invoke<DesktopState>("desktop_state");
        if (!user || !workspace || !agent?.device) return denied();
        return invoke("agent", {
            scope: { user: user.user.id, workspace: workspace.id, device: agent.device.id },
            command: { op: operation === "onlineStart" ? "resume" : "pause" },
        });
    },
    lifecycle: (action) => invoke("lifecycle", { action }),
    login: () => invoke("login"),
    loginCancel: () => invoke("login_cancel"),
    logout: () => invoke("logout"),
    ...recordingBridge,
};

// The renderer imports modules that capture the bridge at module scope. Install it first.
// Unknown operations fail locally and are never forwarded as dynamic invoke names.
Object.defineProperty(window, "veriq", {
    value: new Proxy(Object.freeze(api), {
        get(target, key) {
            return Object.hasOwn(target, key) ? Reflect.get(target, key) : async () => denied();
        },
    }),
});
void import("../src");

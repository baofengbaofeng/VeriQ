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

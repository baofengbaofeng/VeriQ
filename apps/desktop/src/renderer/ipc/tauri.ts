import { controlInput, controlView } from "@veriq/web/control";
import { recordingBridge } from "./recording";
import { saveIdentityWorkbook } from "./identity-workbook";
import { invoke } from "@tauri-apps/api/core";
import type { DesktopBridge, DesktopState } from "../../shared/bridge";
import catalog from "../../shared/operations.generated.json";
import type { Snapshot } from "../../shared/concurrency";

function denied(): never {
    throw new Error("HOST_OPERATION_UNAVAILABLE");
}

const api: Partial<DesktopBridge> = {
    saveIdentityWorkbook,
    artifact: (input) => invoke("artifact", { input }),
    previewDownload: async (command) => {
        if (catalog[command.operation]?.channel !== "download") return denied();
        const value = await invoke<ArrayBuffer>("preview_download", { command });
        if (!(value instanceof ArrayBuffer)) return denied();
        return new Uint8Array(value);
    },
    saveDownload: async (command) => {
        if (catalog[command.operation]?.channel !== "download") return denied();
        await invoke("save_download", { command });
    },
    configure: (origin, proxy) => invoke("configure", { origin, proxy }),
    directory: () => invoke("directory"),
    installUpdate: () => invoke("prepare_update"),
    state: () => invoke<DesktopState>("desktop_state"),
    attemptReport: (scope, attempt, generation) => invoke("attempt_report", { scope, attempt, generation }),
    concurrency: (scope, command) => invoke<Snapshot>("agent", { scope, command }),
    select: (workspace) => invoke("select_workspace", { workspace }),
    workspaces: (query) => invoke("workspaces", { query: query ?? {} }),
    cloud: async (command) => {
        const rule = catalog[command.operation];
        if (rule?.channel !== "cloud" && rule?.channel !== "local") return denied();
        switch (command.operation) {
            case "getCIJUnit":
            case "getPublishedCompiledSource": {
                const value = await invoke<unknown>("cloud_request", { command });
                // The pathless call returns the file manifest. Only a specific file or a JUnit
                // document crosses the shared binary adapter, which expects UTF-8 bytes.
                if (command.operation === "getPublishedCompiledSource" && command.query?.path === undefined)
                    return value;
                if (typeof value !== "string") throw new Error("INVALID_SOURCE_BYTES");
                return new TextEncoder().encode(value);
            }
            case "approveEnrollment":
                return invoke("approve_device", {
                    approval: { ...command.data, enrollmentId: command.params.enrollmentId },
                });
            case "getAccountPreferences":
                return invoke("preferences");
            case "updateAccountPreferences":
                return invoke("preferences", { patch: command.data });
            case "getAccount":
                return invoke("account");
            case "listWorkspaces":
                return invoke("workspaces", { query: command.query ?? {} });
            case "getWorkspace":
                return invoke("workspace_detail", { workspace: command.params.workspaceId });
            case "renameWorkspace":
            case "createWorkspace": {
                const create = command.operation === "createWorkspace";
                const path = create ? "/workspaces" : `/workspaces/${command.params.workspaceId}`;
                const method = create ? "POST" : "PATCH";
                const data = controlInput(path, method, command.data);
                return controlView(path, method, await invoke("cloud_request", { command: { ...command, data } }));
            }
            case "listRuntimes":
            case "getRuntime":
            case "updateRuntimeGrants":
            case "updateRuntimeCredentialDelivery":
            case "updateRuntimeTrust": {
                const path =
                    "/workspaces/" +
                    command.params.workspaceId +
                    "/runtimes" +
                    ("runtimeId" in command.params ? `/${command.params.runtimeId}` : "");
                return controlView(path, "GET", await invoke("cloud_request", { command }));
            }
            default:
                if (rule.channel !== "cloud") return denied();
                return invoke("cloud_request", { command });
        }
    },
    streamOpen: async (command, id = crypto.randomUUID()) => {
        if (catalog[command.operation]?.channel !== "stream") return denied();
        return invoke<string>("cloud_open", { command, id });
    },
    streamPull: async (id) => {
        const part = await invoke<{ done: boolean; bytes?: number[] }>("cloud_pull", { id });
        return part.bytes ? { done: false, bytes: Uint8Array.from(part.bytes) } : { done: part.done };
    },
    streamClose: (id) => invoke<void>("cloud_close", { id }),
    local: async (request) => {
        const { operation } = request;
        if (request.operation === "enroll") return invoke("enroll", { name: request.name });
        if (operation === "unbind") return invoke("unbind");
        if (operation === "pollEnrollment") {
            const { agent } = await invoke<DesktopState>("desktop_state");
            if (!agent?.device) return denied();
            return agent.device;
        }
        if (request.operation === "trust") {
            return invoke("trust_issuer", { issuer: request.issuer, fingerprint: request.fingerprint });
        }
        if (request.operation === "pruneCache") {
            const { workspaceId: workspace, operation: _operation, ...policy } = request;
            return invoke("prune_cache", { workspace, policy });
        }
        switch (operation) {
            case "select":
            case "bundlePage":
            case "download":
            case "clearBundle":
            case "readResource":
            case "source":
            case "operationAuditPage":
            case "credentials":
            case "setCredential":
            case "removeCredential":
            case "migrateCredentials":
            case "recoverCredentialInitialization":
                return invoke("local_catalog", { request });
            case "run":
            case "cancel":
            case "upload":
                return invoke("local_execution", { request });
        }
        if (operation === "doctor") return invoke("doctor");
        if (operation === "status" || operation === "device") {
            const { agent } = await invoke<DesktopState>("desktop_state");
            if (!agent) throw new Error("AGENT_OFFLINE");
            if (operation === "status") return agent;
            if (!agent.device) return denied();
            // Enrollment identifies the device. Its current grants and revocation state must
            // come from the service even if a previous local status still says online.
            const { id, workspaceId } = agent.device;
            return window.veriq.cloud({ operation: "getRuntime", params: { workspaceId, runtimeId: id } });
        }
        if (
            [
                "historyPage",
                "runPage",
                "casesPage",
                "reportHeader",
                "reportDisplay",
                "reportEvents",
                "artifactPage",
                "auditPage",
            ].includes(operation)
        )
            return invoke("local_report", { request });
        if (operation !== "onlineStart" && operation !== "onlineStop" && operation !== "recover") return denied();
        // A recovery dialog may outlive an account or workspace switch. Derive all three
        // identifiers from one fresh snapshot and let the host verify them again on dispatch.
        const { user, workspace, agent } = await invoke<DesktopState>("desktop_state");
        if (!user || !workspace || !agent?.device) return denied();
        return invoke("agent", {
            scope: { user: user.user.id, workspace: workspace.id, device: agent.device.id },
            command: { op: operation === "recover" ? "recover" : operation === "onlineStart" ? "resume" : "pause" },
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

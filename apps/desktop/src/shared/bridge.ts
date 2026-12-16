import type { PlatformComponents } from "@veriq/contracts";
import type { TraceViewerPreferences } from "@veriq/ui/trace-viewer";
import type { CredentialIssue } from "./credential-status";
import type { AnnotationAction, RecordingBounds, RecordingEvent, RecordingMode, RecordingOpen } from "./recording";
import type { RequestOperation, DownloadOperation, StreamOperation } from "./operations.generated";
type S = PlatformComponents["schemas"];

/**
 * Public desktop state contains only displayable configuration, session summaries, and Agent facts; directory paths
 * and device credentials are not part of this interface. Every window's workspace selection is confirmed by the host
 * rather than authorized by a client role field.
 */
export interface DesktopState {
    sourceWorkbench?: true;
    sourceOrigins?: string[];
    proxy?: string;
    origin: string;
    user?: { user: S["UserDTO"]; expiresAt: string };
    workspace?: S["WorkspaceDTO"];
    agent?: AgentState;
    agentIssue?: string;
    tray: boolean;
    version: string;
    diagnostics?: {
        webView?: string;
        host?: string;
        platform: string;
        arch: string;
        engineVersion?: string;
        productVersion?: string;
        candidate?: string;
        sourceCommit?: string;
        signingMode?: string;
    };
}
/**
 * Agent state is a keyless projection of persistent execution information; upload failures retain the error and
 * PENDING state to support explicit retry. Process version and pid are used to diagnose the standalone run and do not
 * give the renderer operating-system control capabilities.
 */
export interface AgentState {
    node: string;
    pid: number;
    active: { workspaceId: string; runId: string; attemptId: string; state: string } | null;
    online: boolean;
    pausedReason?: "RUNTIME_STORAGE_LOW" | "RUNTIME_STORAGE_UNAVAILABLE";
    scratchCleanupPending?: boolean;
    preparing?: { id: string; operation: "run" | "onlineStart"; cancelling: boolean };
    device?: { id: string; workspaceId: string };
    workspaceId?: string;
    historyCount: number;
    bundleCount: number;
    error?: string;
    credentialError?: CredentialIssue;
    headedAvailable: boolean;
    browser: { available: boolean; version?: string; source: string };
}
export type HistoryRow = {
    phaseAllowsCancel?: boolean;
    id: string;
    createdAt: string;
    state: string;
    uploadState: string;
    uploadError: string | null;
};
/**
 * The local operation set enumerates business parameters item by item, and bundles, Runs, and artifacts can only be
 * referenced by identifier; arbitrary URLs, file paths, headers, and process arguments are outside the protocol, and
 * secrets can only be written against a signature-verified credential reference, never read back.
 */
export type LocalOperation =
    | import("./local-query").LocalRead
    | import("./retention-policy").LocalRetentionCommand
    | {
          operation:
              | "status"
              | "doctor"
              | "pollEnrollment"
              | "device"
              | "unbind"
              | "onlineStart"
              | "onlineStop"
              | "recover"
              | "migrateCredentials"
              | "recoverCredentialInitialization";
      }
    | { operation: "select"; workspaceId: string }
    | { operation: "enroll"; name: string }
    | { operation: "trust"; issuer: S["IssuerTrustV1"]; fingerprint: string }
    | { operation: "download"; bundleId: string; debug: boolean }
    | { operation: "credentials" | "clearBundle"; bundleId: string }
    | {
          operation: "source";
          workspaceId: string;
          resourceId: string;
          bundleId: string;
          versionId: string;
          file: { path: string; sha256: string; sizeBytes: number };
      }
    | {
          operation: "setCredential" | "removeCredential";
          bundleId: string;
          reference: {
              issuerId: string;
              workspaceId: string;
              secretRef: string;
              versionId: string;
          };
          value?: unknown;
      }
    | {
          operation: "run";
          bundleId: string;
          headed: boolean;
          retry: boolean;
          overrides?: { baseURL?: string; apiBaseURL?: string; fixtureBaseURL?: string };
      }
    | { operation: "cancel" | "upload"; runId: string }
    | { operation: "cancel"; startupId: string };
/**
 * DesktopBridge is the sole public capability set exposed to the WebView; cloud streams are pulled chunk by chunk and
 * can be cancelled. Raw evidence can only be saved or viewed after the host confirms, and the renderer never touches
 * Cookies, device tokens, or plaintext vault contents.
 */
export interface DesktopBridge {
    attemptReport?(
        scope: import("./concurrency").Scope,
        attempt: string,
        generation: number,
    ): Promise<import("./concurrency").AttemptReport>;
    concurrency?(
        scope: import("./concurrency").Scope,
        command: import("./concurrency").AgentRequest,
    ): Promise<import("./concurrency").Snapshot>;
    /**
     * Recording authorizes network access only through a published environment in the workspace, and the target page
     * and trusted editing workspace are isolated by a separate process and temporary session.
     */
    recordingOpen(input: RecordingOpen): Promise<{ sessionId: string }>;
    recordingPreview(
        sessionId: string,
        captureId: string,
        query: import("./local-query").PageQuery,
    ): Promise<{
        page: number;
        size: number;
        total: number;
        totalPages: number;
        items: { key: string; cells: string[] }[];
    }>;
    recordingCapture(
        sessionId: string,
        captureId: string,
    ): Promise<{ options?: import("./recording").RecordingOption[]; table?: import("./recording").RecordingTable }>;
    recordingMode(sessionId: string, mode: RecordingMode): Promise<{ path?: string }>;
    recordingAnnotationAction(sessionId: string, targetId: string, action: AnnotationAction): Promise<void>;
    recordingBounds(sessionId: string, bounds: RecordingBounds | null): Promise<void>;
    recordingNavigate(sessionId: string, target: string): Promise<void>;
    recordingPrepare(sessionId: string): Promise<void>;
    recordingClose(sessionId: string): Promise<void>;
    recordingEvents(listener: (event: RecordingEvent) => void): () => void;
    /**
     * Reads the keyless state projection of the employee session and Agent, returning diagnostics independently when
     * the Agent is unreachable; public state does not implicitly start execution and cannot replace live server
     * authorization.
     */
    state(): Promise<DesktopState>;
    /**
     * Saves the host-validated control Origin and a credential-free proxy configuration, affecting only destinations
     * that are explicitly connected later; configuration changes must obey existing device binding constraints, and the
     * settings form cannot be used to forward an execution token to another platform.
     */
    configure(origin: string, proxy: string): Promise<void>;
    /**
     * Starts the system browser to complete OAuth PKCE authorization and returns only the user summary and expiry
     * time; passwords are entered at the authorization service, and access and refresh tokens never enter the renderer.
     */
    login(): Promise<{ user: S["UserDTO"]; expiresAt: string }>;
    /**
     * Revokes the platform employee session and upstream authorization, clears host refresh material and old
     * streams; device enrollment remains a separate identity, and local business already started follows its
     * execution lifecycle.
     */
    logout(): Promise<void>;
    loginCancel(): Promise<void>;
    /**
     * Lists workspaces actually accessible to the currently signed-in ordinary user, without deriving remote membership
     * from a local signed-package list; the host still re-checks the workspace before an item is selected, so the list
     * cache cannot serve as an access credential.
     */
    workspaces(query?: import("./local-query").PageQuery): Promise<S["WorkspaceDTOPageEnvelope"]["data"]>;
    /**
     * Asks the host to switch the current cloud workspace and returns the re-checked membership view; old report
     * subscriptions are revoked with the scope. Parameters contain only UUIDs, and callers cannot submit role or
     * credential fields to expand their own permissions.
     */
    select(workspaceId: string): Promise<S["WorkspaceDTO"]>;
    /**
     * Sends a limited cloud business operation from the generated allowlist, and the Tauri host re-validates the
     * name, parameters, payload, and workspace. Returning unknown forces consumers to use the corresponding business
     * DTO; the type declaration itself makes no promise that unchecked data is trusted.
     */
    cloud(operation: RequestOperation): Promise<unknown>;
    /**
     * The host saves an authorized requirement, defect or Agent attachment. Callers cannot set the target path or obtain
     * the raw network response and authentication information.
     */
    saveDownload(operation: DownloadOperation): Promise<void>;
    /**
     * Sends a limited local business command through the Rust host, and resources are referenced by registered
     * identifiers with ownership checked again; this entry does not expose host-only raw evidence commands and does not
     * accept arbitrary file paths or executable arguments.
     */
    local(operation: LocalOperation): Promise<unknown>;
    recordingDraft(
        input: { workspaceId: string; owner: string } & (
            | { action: "page"; query: { page?: number; size?: number; q?: string } }
            | { action: "get"; id: string }
            | { action: "put"; draft: import("./recording-draft").RecordingDraft }
            | import("./recording-draft").DraftMigrationCommand
        ),
    ): Promise<unknown>;
    localTable(command: import("./local-query").TableCommand): Promise<unknown>;
    /**
     * Requests a report stream handle bound to the current session and workspace, and the host counts both pending
     * connections and open streams; the returned identifier is only for subsequent pulls and close, and cannot be used
     * to establish a network connection to another address.
     */
    streamOpen(operation: StreamOperation, handle?: string): Promise<string>;
    /**
     * Reads the next bounded chunk from an already held stream and explicitly reports completion, with backpressure
     * driven by the page's pull cadence; after a session switch or close the old identifier becomes invalid at
     * once, and the same identifier may not continue reading data from the previous workspace.
     */
    streamPull(id: string): Promise<{ done: boolean; bytes?: Uint8Array }>;
    /**
     * Explicitly releases a stream handle held by the host; closing an already finished stream remains idempotent and
     * cancels the underlying reader. Component unmount and request cancellation both call this method, with no need to
     * expose the network connection object to the renderer.
     */
    streamClose(id: string): Promise<void>;
    /**
     * Requests native save or view for the specified Run, Attempt, and artifact, with the Tauri host first completing
     * local confirmation and the current ownership check; the page expresses only a fixed action and cannot choose a
     * read path, and raw bytes are not leaked through the call return value.
     */
    artifact(input: {
        local: boolean;
        runId: string;
        attemptId: string;
        artifactId: string;
        action: "save" | "trace" | "preview";
        preferences?: TraceViewerPreferences;
    }): Promise<void>;
    /**
     * Clearly distinguishes hiding the window, quitting the UI, and stopping the Agent as three lifecycle requests,
     * with destructive or active-execution operations confirmed by the host; quitting the UI does not mean cancelling a
     * Run, and a successful stop must wait for the standalone Agent to actually finish.
     */
    lifecycle(action: "hide" | "quit" | "stop"): Promise<void>;
    /**
     * Asks the operating system to open the current trusted profile directory for the user to inspect, with the path
     * determined by host configuration and no page parameters accepted; this is not a general file browser interface,
     * and the page cannot use it to read file contents or specify an executable.
     */
    directory(): Promise<void>;
    /**
     * The manual update entry only opens the host file picker and verifies the signature manifest and native installer;
     * the page cannot choose an executable path or skip the idle gate. On success the UI exits and shows the staged
     * installation file, while user data and old-version recovery material remain externally retained.
     */
    installUpdate(): Promise<void>;
}

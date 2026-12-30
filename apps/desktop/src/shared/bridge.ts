import type { PlatformComponents } from "@veriq/contracts";
import type { SaveIdentityWorkbook } from "@veriq/web/desktop";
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
/**
 * Summarizes a local run independently of its upload. An older history record may omit
 * the phase capability, so consumers must account for missing cancellation information.
 */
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
    /**
     * Requests the original report for one device attempt. Carry the observed generation
     * with the attempt ID so a reused execution slot cannot redirect the report request.
     */
    attemptReport?(
        scope: import("./concurrency").Scope,
        attempt: string,
        generation: number,
    ): Promise<import("./concurrency").AttemptReport>;
    /**
     * Sends a scoped Agent request and receives its current snapshot. A status read can
     * succeed for an observer who lacks permission to pause, resume or change limits.
     */
    concurrency?(
        scope: import("./concurrency").Scope,
        command: import("./concurrency").AgentRequest,
    ): Promise<import("./concurrency").Snapshot>;
    /**
     * Requests an isolated browser using a resource ID and its published version ID.
     * The host verifies the current workspace, installation pins and approved origin.
     * Subsequent operations must use the session ID returned by this launch.
     */
    recordingOpen(input: RecordingOpen): Promise<{ sessionId: string }>;
    /**
     * Requests one filtered page from the child that owns the capture. Use the returned
     * total for paging because the visible rows can represent only part of the capture.
     */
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
    /**
     * Retrieves the recorded options or table for an explicit capture. Preview paging
     * does not commit these values to a dataset or publish an editor draft.
     */
    recordingCapture(
        sessionId: string,
        captureId: string,
    ): Promise<{ options?: import("./recording").RecordingOption[]; table?: import("./recording").RecordingTable }>;
    /**
     * Changes event collection for this session. A returned path reflects the browser's
     * location after the switch and can differ from the last requested destination.
     */
    recordingMode(sessionId: string, mode: RecordingMode): Promise<{ path?: string }>;
    /**
     * Applies a supported annotation to the target the recorder identified. A target ID
     * from an earlier selection must never be reused as a browser command.
     */
    recordingAnnotationAction(sessionId: string, targetId: string, action: AnnotationAction): Promise<void>;
    /**
     * Reports the available region for an embedded view. The separate Chromium window
     * ignores layout hints and owns its own size and position.
     */
    recordingBounds(sessionId: string, bounds: RecordingBounds | null): Promise<void>;
    /**
     * Requests a root-relative path on the approved origin. The native command rejects
     * absolute URLs, traversal segments and changes to the destination authority.
     */
    recordingNavigate(sessionId: string, target: string): Promise<void>;
    /**
     * Freezes recording and drains pending events so the editor can await its final
     * local write before closing or copying a draft.
     */
    recordingPrepare(sessionId: string): Promise<void>;
    /**
     * Ends the current session and requests a private script export. An export failure
     * is separate from the outcome of any draft write completed before close.
     */
    recordingClose(sessionId: string): Promise<void>;
    /**
     * Return only a host-issued pending export ID in the active employee and workspace scope.
     */
    recordingPending(owner: string): Promise<{ id: string | null }>;
    /**
     * Confirm a staged export after a restart without recreating a browser or accepting a caller path.
     */
    recordingResume(owner: string, id: string): Promise<void>;
    /**
     * Release the frozen browser without deleting a saved draft or any durable export intent.
     */
    recordingLeave(id: string): Promise<void>;
    /**
     * Observes events tagged with the originating session ID. Call the returned cleanup
     * function when leaving the editor to stop delivery to that observer.
     */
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
    /**
     * Stops an outstanding desktop sign-in challenge. Calling this after the flow has
     * already finished has no effect on an established account session.
     */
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
     * The host saves an authorized requirement, defect or Agent attachment. Callers cannot set the target path or
     * obtain the raw network response and authentication information.
     */
    previewDownload(operation: DownloadOperation): Promise<Uint8Array>;
    /**
     * Requests a native save for an admitted attachment operation. The host owns the
     * file chooser. Cancelling it resolves without writing or returning attachment bytes.
     */
    saveDownload(operation: DownloadOperation): Promise<void>;
    /**
     * Sends a limited local business command through the Rust host, and resources are referenced by registered
     * identifiers with ownership checked again; this entry does not expose host-only raw evidence commands and does not
     * accept arbitrary file paths or executable arguments.
     */
    local(operation: LocalOperation): Promise<unknown>;
    /**
     * Uses the native draft database. The owner string identifies the originating editor
     * for stale-request detection. The host derives its own owner key and checks current
     * grants before every command. Read-only recovery permits only page and get.
     */
    recordingDraft(
        input: { workspaceId: string; owner: string } & (
            | { action: "page"; query: { page?: number; size?: number; q?: string } }
            | { action: "get"; id: string }
            | { action: "put"; draft: import("./recording-draft").RecordingDraft }
            | import("./recording-draft").DraftMigrationCommand
        ),
    ): Promise<unknown>;
    /**
     * Runs a local table operation in the selected scope. Temporary readers expire, so
     * callers must reacquire a source before retrying a lookup on an expired handle.
     */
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
     * Save an authorized identity selection to a new file chosen by the user in the native dialog.
     */
    saveIdentityWorkbook: SaveIdentityWorkbook;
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
     * The host picker accepts a signed desktop archive. After confirmation and a drained backup,
     * the host reveals the verified files and quits. Activation requires a separate trusted installer.
     */
    installUpdate(): Promise<void>;
}

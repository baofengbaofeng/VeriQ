import { requirePresent } from "@veriq/contracts/required";
import { openArtifact } from "./windows/artifact";
import { runLocalCommand } from "./local/local-commands";
import { scopedLocalCommand } from "./local/local-selection";
import { RecordingDrafts } from "./recording/recording-drafts";
import { AuditOutbox, auditAction, type AuditScope } from "./local/operation-audit";
import { LocalTableUploads } from "./local/local-table-upload";
import { tableUploadChannel } from "../shared/table-transfer";
import { LocalTableClient } from "./local/local-table-client";
import { runtimeBrowserMode } from "@veriq/runtime/browser";
import { diagnosticCode, getLogger, installDiagnosticConsole, withDiagnosticContext } from "@veriq/runtime/diagnostics";
import {
    app,
    BrowserWindow,
    ipcMain,
    protocol,
    session,
    safeStorage,
    net,
    type Tray,
    dialog,
    shell,
    type IpcMainInvokeEvent,
} from "electron";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeFile, open, lstat } from "node:fs/promises";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadDesktopRuntime, readDesktopRelease, type DesktopRelease } from "@veriq/runtime/desktop-installation";
import { verifyDesktopHost } from "../installation/host-identity";
import { installLifecycleMenu, reportLifecycleError } from "./lifecycle";
import { agentEnvironment } from "../installation/agent-environment";
import { stageDesktopUpdate } from "./update";
import {
    bindDesktopNativeDistribution,
    isNode24Version,
    type RuntimeDistribution,
} from "@veriq/runtime/desktop-installation";
import { DesktopAgentClient } from "../agent/client";
import { HostHttpError, HostSession, controlOrigin } from "./auth/session";
import { NativeOAuth } from "./auth/oauth";
import { protectedOAuthStore, transientOAuthStore } from "./auth/oauth-store";
import { requireCookieProtection } from "./auth/cookie-protection";
import { prepareCookieStorage } from "./auth/cookie-migration";
import { isSaveOperation, parseSchema, resolveOperation } from "./ipc/policy";
import { object } from "../shared/ipc-payload.js";
import { authorizeSender } from "./ipc/scope";
import { RecordingView, type RecordingScope } from "./recording/recording-view";
import type { RecordingBounds } from "../shared/recording";
import { bundledRendererAssetPath } from "./windows/asset-path";
import { desktopGuideAssetType, desktopGuideOrigin } from "../shared/help-guides";
import { assertAgentReconfigurationAllowed } from "../shared/credential-status";
import type { CloudOperation } from "../shared/operations.generated";
import type { DesktopState } from "../shared/bridge";
import { privateDirectory, readPrivate, updatePrivate } from "@veriq/runtime/private-files";

declare const __VERIQ_SOURCE_WORKBENCH__: boolean;
const sourceWorkbench = __VERIQ_SOURCE_WORKBENCH__;
const sourceOrigin = controlOrigin(process.env.VERIQ_SOURCE_CONTROL_ORIGIN ?? "http://127.0.0.1:5173");
// Only the trusted development launcher can extend the list. The renderer can select an
// approved local destination, never introduce a new server or relay through a proxy.
const sourceOrigins = sourceWorkbench
    ? Array.from(
          new Set([
              sourceOrigin,
              ...(process.env.VERIQ_SOURCE_CONTROL_ORIGINS ?? "").split(",").filter(Boolean).map(controlOrigin),
          ]),
      )
    : [];
if (sourceOrigins.some((item) => !["127.0.0.1", "localhost", "[::1]"].includes(new URL(item).hostname)))
    throw new Error("SOURCE_WORKBENCH_LOCAL_ONLY");
if (sourceWorkbench && app.isPackaged) throw new Error("SOURCE_WORKBENCH_REQUIRES_UNPACKAGED_APP");

const logger = getLogger("desktop.main");
installDiagnosticConsole("desktop.main.console");

/**
 * The main process owns the connection boundary for the desktop window, ordinary sign-in network, and the standalone
 * Agent, and startup configuration is read only from a trusted installation path or the development launcher; these
 * process-level settings cannot be overridden by a resource DSL, package contents, or a renderer-chosen path. The
 * module directory locates the packaged preload,
 * renderer, and standalone Agent JavaScript. The default profile lives in Electron's user data directory, and an
 * installation upgrade must not put user evidence in the program directory. Tests or the trusted development launcher
 * may explicitly provide a separate profile to isolate devices, Cookies, and history. For a custom profile,
 * Electron userData is placed in its electron subdirectory. This way the single-instance lock, Cookie partition, and
 * Agent configuration of the same profile belong to a consistent local identity. The window product name is VeriQ, and
 * the main process title uses the technical process name veriq. The application protocol is registered as a standard
 * and secure origin before Electron ready. supportFetchAPI only lets same-origin resources and workers work normally
 * and does not grant arbitrary HTTP. The global window points to the current authorized main window, and evidence
 * windows do not replace this reference.
 * quitting distinguishes explicit user exit from ordinary close button events. Ordinary close keeps the Agent, and an
 * explicit exit also ends only the UI without stopping the standalone Node.
 * HostSession origin and the origin in device configuration are stored separately and validated separately. The default
 * loopback is for local development only, and formal configuration still requires HTTPS. Proxy values are validated by
 * the limited configuration interface, and a proxy URL containing a username and password is not accepted.
 * AgentClient obtains the socket and nonce from the private profile, and the page never receives these two. The
 * development default Node path points to the resource directory, and installation mode derives role paths from the
 * complete release manifest instead. The actual Node version is also checked at startup and cannot be assumed to
 * match based on the file
 * name node alone. The default engine directory and test browser directory are installation resource paths. The
 * development visible browser may be configured separately,
 * and installation mode uses the same complete Chrome, not relabeling the headless shell as headed. These settings only
 * determine local execution candidates, and the Runtime still
 * verifies the release and signed package before actual execution. No env, argv,
 * arbitrary file read/write, or process launch interface is exposed from the renderer.
 */
const directory = dirname(fileURLToPath(import.meta.url));
const recording = new RecordingView(join(directory, "../preload"));
let recordingRevision = 0;
let recordingExpiry: NodeJS.Timeout | undefined;
let mountedRecording: string | undefined;

function closeRecording(): void {
    recordingRevision++;
    mountedRecording = undefined;
    clearTimeout(recordingExpiry);
    recording.close();
}

function watchRecording(id: string, expiresAt: number): void {
    clearTimeout(recordingExpiry);
    mountedRecording = id;
    function check() {
        if (mountedRecording !== id) return;
        const remaining = expiresAt - Date.now();
        if (remaining <= 0) closeRecording();
        else recordingExpiry = setTimeout(check, Math.min(remaining, 0x7fffffff));
    }
    check();
}
app.setName(sourceWorkbench ? "VeriQ Source Workbench" : "VeriQ");
if (sourceWorkbench)
    app.setPath(
        "userData",
        process.env.VERIQ_DESKTOP_PROFILE ?? join(app.getPath("appData"), "VeriQ Source Workbench"),
    );
const profile = sourceWorkbench
    ? app.getPath("userData")
    : (process.env.VERIQ_DESKTOP_PROFILE ?? join(app.getPath("userData"), "profile"));
if (!sourceWorkbench && process.env.VERIQ_DESKTOP_PROFILE) app.setPath("userData", join(profile, "electron"));
process.title = "veriq";
protocol.registerSchemesAsPrivileged([
    { scheme: "veriq", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let quitting = false;
let installed: RuntimeDistribution | undefined;
let release: DesktopRelease | undefined;
let closeHintShown = false;
let updatePreparing = false;
let host: HostSession;
let origin = sourceWorkbench ? sourceOrigin : "http://127.0.0.1:8888";
let proxy = "";
const client = new DesktopAgentClient(profile, !sourceWorkbench);
const node24 =
    process.env.VERIQ_DESKTOP_NODE ??
    join(process.resourcesPath, "node", process.platform === "win32" ? "node.exe" : "bin/node");
const runtime = {
    engineVersion: process.env.VERIQ_DESKTOP_ENGINE_VERSION ?? "1.0.0",
    engineDirectory: process.env.VERIQ_DESKTOP_ENGINE ?? join(process.resourcesPath, "engine"),
    browserExecutable: process.env.VERIQ_DESKTOP_BROWSER ?? join(process.resourcesPath, "browser", "chrome"),
    ...(process.env.VERIQ_DESKTOP_HEADED_BROWSER ? { headedExecutable: process.env.VERIQ_DESKTOP_HEADED_BROWSER } : {}),
};

function recordingScope(): RecordingScope | undefined {
    const user = host?.user;
    const workspace = host?.workspace;
    if (user && workspace && Date.parse(user.expiresAt) > Date.now())
        return { origin: host.origin, userId: user.user.id, workspaceId: workspace.id };
}

function recordingId(value: unknown): string {
    if (typeof value !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value))
        throw new Error("IPC_PAYLOAD_INVALID");
    return value;
}

function recordingBounds(value: unknown): RecordingBounds | null {
    if (value === null) return null;
    const rectangle = object(value, ["x", "y", "width", "height"]);
    function coordinate(key: keyof RecordingBounds) {
        const item = rectangle[key];
        if (typeof item !== "number" || !Number.isFinite(item) || item < 0 || item > 16384)
            throw new Error("IPC_PAYLOAD_INVALID");
        return Math.round(item);
    }
    return { x: coordinate("x"), y: coordinate("y"), width: coordinate("width"), height: coordinate("height") };
}

/**
 * Trusted windows submit only the environment version identifier. The host checks the published version with its own
 * authenticated session and re-checks the user and workspace after the asynchronous return.
 */
async function openRecording(input: unknown, owner: BrowserWindow): Promise<{ sessionId: string }> {
    const scope = recordingScope();
    if (!scope) throw new Error("RECORDING_SCOPE_REQUIRED");
    const value = object(input, ["workspaceId", "resourceId", "versionId", "target"]);
    if (recordingId(value.workspaceId) !== scope.workspaceId) throw new Error("RECORDING_SCOPE_REQUIRED");
    const resourceId = recordingId(value.resourceId);
    const versionId = recordingId(value.versionId);
    if (value.target !== undefined && (typeof value.target !== "string" || value.target.length > 2048))
        throw new Error("IPC_PAYLOAD_INVALID");
    const revision = ++recordingRevision;
    const environment = parseSchema(
        "ResourceVersionDTO",
        await host.cloud({
            operation: "getVersion",
            params: { workspaceId: scope.workspaceId, resourceId, versionId },
        }),
    );
    const current = recordingScope();
    if (
        recordingRevision !== revision ||
        owner.isDestroyed() ||
        !current ||
        current.userId !== scope.userId ||
        current.workspaceId !== scope.workspaceId ||
        current.origin !== scope.origin ||
        environment.workspaceId !== scope.workspaceId ||
        environment.resourceId !== resourceId ||
        environment.id !== versionId ||
        environment.content.kind !== "ENVIRONMENT"
    )
        throw new Error("RECORDING_SCOPE_REQUIRED");
    const document = environment.content.document;
    const sessionId = recording.open(
        { window: owner, scope },
        {
            base: document.baseURL,
            approved: document.allowedOrigins,
            ...(typeof value.target === "string" ? { initial: value.target } : {}),
        },
    );
    watchRecording(sessionId, Date.parse(host.user?.expiresAt ?? "") || Date.now());
    return { sessionId };
}

/**
 * Connecting to an existing Agent takes priority over launching a new process, and only an explicit unavailable result
 * or a missing first profile enters the startup path; a damaged descriptor file and unknown errors must fail as-is,
 * preventing an erroneous restart from preempting the same profile that is still executing. First call the real status;
 * success shows that the Agent corresponding to this nonce and socket can handle the protocol. Merely seeing a socket
 * file exist is not enough to prove the process is usable, so file existence is not treated as success. Before startup
 * configuration is written, the selected
 * Node must be measured as stable 24.x, and an installation release must also match the exact manifest version. Version
 * probing uses execFile and an argument array,
 * never shell concatenation. The ten-second version probe limits only this tool query and does not change business case
 * time limits. Agent configuration is written through the private atomic configuration interface including the
 * explicitly selected control Origin. The log is opened in append mode, so reconnecting does not overwrite the
 * diagnostics of the previous Agent startup. The new log is limited to the current user,
 * preventing Agent diagnostics from being handed to other local accounts. The standalone Node runs only the packaged
 * agent.js and does not use the development tsx entry at runtime. detached lets the Agent lifecycle leave the UI
 * process's normal shutdown. Standard input is ignored, so the Agent cannot wait for an already exited UI to provide
 * terminal input.
 * Output and errors are written to the local log, retaining no handle inherited from the GUI driver pipe. Explicit
 * proxy configuration is passed through Node's native proxy environment variables. When no proxy is set, the code
 * does not artificially fabricate a network path different from the system environment. unref removes the UI event
 * loop's wait for this child but does not mean the Agent executed successfully. The main process closes its own log
 * fd, while the child continues
 * to hold the handle it inherited. After startup it waits for the protocol to become available through a limited number
 * of actual status requests. The short delay between waits is only for the IPC readiness check and does not participate
 * in business correctness. When finally unavailable it returns
 * AGENT_START_FAILED, and the interface can still show other local information. The Agent's own profile lock handles
 * concurrent startup exclusion; the UI single-instance lock cannot be relied on alone. This does not kill
 * unknown PIDs or delete process resources that cannot be proven to belong to this profile.
 */
async function ensureAgent(): Promise<void> {
    try {
        await client.call({ operation: "status" });
        return;
    } catch (error) {
        if (
            !(error instanceof Error) ||
            !(
                ["AGENT_UNAVAILABLE", "AGENT_REQUEST_TIMEOUT"].includes(error.message) ||
                (error as NodeJS.ErrnoException).code === "ENOENT"
            )
        )
            throw error;
    }
    const browserMode = await runtimeBrowserMode(profile, process.env.VERIQ_DESKTOP_BROWSER_MODE);
    const agentNode = installed?.agentExecutable ?? node24;
    const environment = agentEnvironment(proxy);
    const version = await promisify(execFile)(agentNode, ["--version"], {
        timeout: 10000,
        env: environment,
    });
    const actualNode = version.stdout.trim();
    if (
        !actualNode.startsWith("v") ||
        !isNode24Version(actualNode.slice(1)) ||
        (installed && actualNode !== `v${installed.nodeVersion}`)
    )
        throw new Error("INDEPENDENT_NODE24_REQUIRED");
    await updatePrivate(profile, "desktop-config.json", () => ({
        origin,
        browserMode,
        ...(installed
            ? {
                  distributionRoot: installed.root,
                  engineDirectory: installed.engineDirectory,
                  engineVersion: installed.engineVersion,
                  browserExecutable: installed.browserExecutable,
                  headedExecutable: installed.browserExecutable,
              }
            : runtime),
    }));
    const log = await open(join(profile, "agent.log"), "a", 0o600);
    const child = spawn(agentNode, [installed?.agentEntry ?? join(directory, "agent.js"), profile], {
        detached: true,
        stdio: ["ignore", log.fd, log.fd],
        env: environment,
    });
    let spawnFailed = false;
    child.once("error", () => {
        spawnFailed = true;
    });
    child.unref();
    await log.close();
    for (let attempt = 0; attempt < 100; attempt++) {
        if (spawnFailed) throw new Error("AGENT_SPAWN_FAILED");
        try {
            await client.call({ operation: "status" });
            return;
        } catch {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    }
    throw new Error("AGENT_START_FAILED");
}

/**
 * Public state combines the minimal projection of the ordinary session with the Agent's keyless facts, and when the
 * Agent is temporarily unreachable the window can still show the configured Origin and UI version; polling does not
 * restart an Agent the user explicitly stopped.
 * When the Agent read fails, the agent field is omitted and the page shows unavailable accordingly.
 * User information comes from HostSession's PublicSession and contains no masked CSRF.
 * Workspace information comes from the most recent server membership check and is not written with roles by the
 * renderer.
 * Tray capability reflects whether a Tray object was actually created, and the desktop environment name is not treated
 * as proof that an icon is shown.
 * The version uses the package version read by the Electron app, without mixing the execution engine version into the
 * UI version.
 * Conditional spread avoids disguising undefined as an existing but invalid sign-in object.
 * State reads do not trigger sign-in recovery, device enrollment, or online task claiming.
 * Control platform offline and Agent offline are two different facts, and the interface can present them separately.
 */
async function state(): Promise<DesktopState> {
    let agent: DesktopState["agent"];
    let agentIssue: string | undefined;
    if (!sourceWorkbench) {
        try {
            agent = (await client.call({ operation: "status" })) as DesktopState["agent"];
        } catch (error) {
            agent = undefined;
            agentIssue =
                error instanceof Error && /^[A-Z][A-Z0-9_]{1,100}$/.test(error.message)
                    ? error.message
                    : "AGENT_UNAVAILABLE";
        }
    }
    return {
        origin,
        ...(sourceWorkbench ? { sourceWorkbench: true, sourceOrigins } : { proxy }),
        ...(agentIssue ? { agentIssue } : {}),
        ...(host.user ? { user: host.user } : {}),
        ...(host.workspace ? { workspace: host.workspace } : {}),
        ...(agent ? { agent } : {}),
        tray: !!tray,
        version: app.getVersion(),
        diagnostics: {
            electron: process.versions.electron ?? "unknown",
            uiNode: process.versions.node,
            uiChromium: process.versions.chrome ?? "unknown",
            platform: process.platform,
            arch: process.arch,
            ...(installed
                ? {
                      engineVersion: installed.engineVersion,
                      nodeVersion: installed.nodeVersion,
                      productVersion: installed.productVersion,
                  }
                : {}),
            ...(release
                ? {
                      candidate: release.candidate,
                      sourceCommit: release.sourceCommit,
                      signingMode: release.signing.mode,
                  }
                : {}),
        },
    };
}

/**
 * The restore entry always acts on the owned main window, showing it first, then restoring and requesting focus, shared
 * by the tray, system activation, and the second instance; it creates no new window, starts no new Agent, and does not
 * change the current execution or the user's Workspace selection.
 * A window hidden to the tray needs show to reappear on the desktop.
 * An already minimized window needs restore to return to an interactive state.
 * focus is a request to the system window manager and does not guarantee stealing focus from other applications.
 * Optional chaining handles activation events during startup before the main window exists.
 * Evidence windows have an independent lifecycle and do not participate in this application restore entry.
 */
function show() {
    window?.show();
    window?.restore();
    window?.focus();
}
/**
 * Confirmations involving exit, stop, unbind, and raw evidence create a real native dialog in the main process, and the
 * renderer can only request a limited operation, never submit a confirmation result directly; the dialog defaults to
 * cancel, and closing the dialog is likewise treated as unauthorized.
 * The current main window must exist, so a confirmation cannot be shown without a bound window identity.
 * The native dialog is bound to that window, and tests use this to precisely identify the transient owner relationship.
 * Button text is given in both Chinese and English, preventing misunderstanding when the system language and
 * application language differ.
 * defaultId selects cancel, so pressing Enter does not default-approve an operation that may affect execution.
 * cancelId likewise selects cancel, so Escape or close never becomes confirmation.
 * Only the actual response value of the second button returns true.
 * Business branches explain the specific impact and do not treat a vague confirmation as authorization for any future
 * operation.
 * This function accepts no response or confirmed field from the renderer.
 * Original permission and resource ownership checks still run after confirmation.
 * User cancellation is not an Agent execution failure, and each calling branch returns according to its own convention
 * or USER_CANCELLED.
 */
async function confirm(message: string) {
    if (!window) throw new Error("WINDOW_UNAVAILABLE");
    const answer = await dialog.showMessageBox(window, {
        type: "warning",
        message: "确认操作 / Confirm action",
        detail: message,
        buttons: ["取消 / Cancel", "确认 / Confirm"],
        defaultId: 0,
        cancelId: 0,
    });
    return answer.response === 1;
}

/**
 * UI exit always clearly states that the standalone Agent continues running, and shows the current real occupation
 * while preparing or executing; the system menu and shortcut reuse this entry, cannot bypass native confirmation
 * through before-quit, and do not treat UI exit as proof the process stopped.
 */
async function quitUI(): Promise<void> {
    if (sourceWorkbench) {
        quitting = true;
        app.quit();
        return;
    }
    const current = await state();
    const busy = !!(current.agent?.active || current.agent?.preparing || current.agent?.online);
    if (
        await confirm(
            `${busy ? "当前有执行或在线领取。 / Active work or polling exists. " : ""}` +
                "退出界面后后台继续。 / Quit UI while Agent continues?",
        )
    ) {
        quitting = true;
        app.quit();
    }
}

/**
 * Stopping the Agent may cancel business execution, so it keeps an independent native confirmation from closing the
 * window; only a real Agent stop receipt counts as request completion, timeouts and unknown errors are shown directly,
 * and subsequent updates must again obtain a persistent maintenance boundary free of quarantined occupation.
 */
async function stopAgent(): Promise<void> {
    if (sourceWorkbench) throw new Error("INSTALLED_RUNTIME_REQUIRED");
    if (await confirm("停止后台会取消正在执行的测试。 / Stop Agent and cancel active work?")) {
        const result = object(await client.call({ operation: "stop" }));
        if (result.stopped !== true) throw new Error("AGENT_STOP_UNCONFIRMED");
    }
}

/**
 * Manual upgrade and rollback accept only a publisher-signed manifest selected by the user, and the native installer is
 * staged and verified before requesting proof of sustained idleness; active Runs, preparation, online polling, and
 * quarantined history are all rejected, and neither business is force-cancelled nor files still in use are replaced for
 * an update.
 * After successful preparation, stop the Agent and open the directory containing the verified installer; after the UI
 * exits the user starts the native installation manually.
 * NSIS is not preemptively launched, avoiding a race where the old UI has not fully exited when the installer checks
 * for busy roles.
 * The system installation script still rejects real active roles, and a preparation receipt does not authorize a forced
 * update at any future time.
 * The staged installer is retained for manual installation and failure investigation; failure or user cancellation
 * cleans up only this copy.
 */
async function prepareUpdate(): Promise<void> {
    if (!release || !installed || !window) throw new Error("DESKTOP_PACKAGED_UPDATE_REQUIRED");
    if (updatePreparing) throw new Error("DESKTOP_UPDATE_BUSY");
    updatePreparing = true;
    let staged: Awaited<ReturnType<typeof stageDesktopUpdate>> | undefined;
    try {
        const selection = await dialog.showOpenDialog(window, {
            title: "VeriQ verified upgrade / rollback",
            properties: ["openFile"],
            filters: [{ name: "VeriQ signed update manifest", extensions: ["json"] }],
        });
        if (selection.canceled || selection.filePaths.length !== 1) return;
        staged = await stageDesktopUpdate(requirePresent(selection.filePaths[0]), profile, release);
        if (
            !(await confirm(
                `准备 ${staged.update.direction} 至 VeriQ ${staged.update.version}` +
                    "。后台必须完全空闲；将退出界面，请在退出后手动打开已验证安装器。" +
                    `用户数据保留。 / Prepare verified ${staged.update.direction}` +
                    `; Agent must be idle. UI will quit. Open the verified installer after exit. User data is retai` +
                    `ned.`,
            ))
        )
            return;
        await ensureAgent();
        const proof = object(await client.call({ operation: "prepareMaintenance" }));
        if (proof.ready !== true) throw new Error("DESKTOP_UPDATE_STOP_UNCONFIRMED");
        const stopped = object(await client.call({ operation: "stop" }));
        if (stopped.stopped !== true) throw new Error("DESKTOP_UPDATE_STOP_UNCONFIRMED");
        shell.showItemInFolder(staged.installer);
        staged = undefined;
        quitting = true;
        app.quit();
    } finally {
        updatePreparing = false;
        await staged?.cleanup();
    }
}

/**
 * The unified IPC handler first verifies the sending window, main frame, and packaged entry, then enters per-operation
 * branches; a same-origin URL or knowing a channel name is not enough to obtain capability, and all network and local
 * path parameters are still independently verified by the owning branch.
 * When there is no current window it rejects, avoiding a dangling authorization object during startup and exit.
 * Without a real senderFrame, a URL string cannot be used to fabricate a main frame.
 * The authorization context uses the current window.webContents, not any field in the message.
 * The operation name is unknown, and values outside the switch are uniformly rejected.
 * State, sign-in, cloud business, local business, and native lifecycle are different branches.
 * Ordinary cloud operations first pass the fixed OpenAPI allowlist resolution and then are validated again by
 * HostSession.
 * No generic low-level methods such as fetch, request, readFile, or spawn are provided.
 * Session objects and CSRF are not returned to the renderer as response structures.
 * Stream capability uses random handles to read chunk by chunk, without passing Electron Response or Session objects
 * across the boundary.
 * Viewing raw evidence goes only through the host artifact branch rather than sending downloaded bytes directly to
 * React.
 * Lifecycle branches can affect only windows and Agents owned by this application.
 * An unknown action does not fall back to some default handler even with valid business parameters.
 */
function installBridge() {
    const local = (input: unknown) =>
        runLocalCommand(input, { sourceWorkbench, confirm, ensureAgent, call: (command) => client.call(command) });
    const tables = new LocalTableClient(join(directory, "local-table-worker.js"));
    let drafts: RecordingDrafts | undefined;
    let auditOutbox: AuditOutbox | undefined;
    let auditUploading = false;
    let nextAuditUpload = 0;
    let auditClosed = false;
    const ownAuditScope = (): AuditScope | undefined => {
        const user = host?.user;
        if (user && Date.parse(user.expiresAt) > Date.now()) return { origin: host.origin, userId: user.user.id };
    };
    const openAudit = () => (auditOutbox ??= new AuditOutbox(join(profile, "operation-audit.sqlite")));
    const flushAudit = async () => {
        const scope = ownAuditScope();
        if (!scope || auditClosed || auditUploading || Date.now() < nextAuditUpload) return;
        const selectedHost = host;
        auditUploading = true;
        try {
            const pending = openAudit().pending(scope);
            if (!pending.length) return;
            const accepted = await selectedHost.uploadAudit(scope.userId, pending);
            if (!auditClosed) openAudit().confirm(scope, accepted);
        } catch (error) {
            nextAuditUpload = Date.now() + 30_000;
            logger.warning("desktop.audit_upload_pending", { code: diagnosticCode(error, "AUDIT_UPLOAD_PENDING") });
        } finally {
            auditUploading = false;
        }
    };
    const auditTimer = setInterval(() => void flushAudit(), 30_000);
    auditTimer.unref();
    app.once("will-quit", () => {
        auditClosed = true;
        clearInterval(auditTimer);
        auditOutbox?.close();
    });
    const uploads = new LocalTableUploads();
    let tableScopeRevision = 0;
    function clearTableScope() {
        tableScopeRevision++;
        uploads.clear();
        tables.clear();
    }
    window?.webContents.on("render-process-gone", clearTableScope);
    window?.once("closed", clearTableScope);
    app.once("will-quit", () => {
        drafts?.close();
        clearTableScope();
    });
    ipcMain.on("veriq:recording-arm-ack", (event, value: unknown) =>
        recording.acknowledge(recordingScope(), event, value),
    );
    ipcMain.on("veriq:recording-event", (event, value: unknown) => {
        try {
            recording.accept(recordingScope(), event, value);
        } finally {
            event.returnValue = true;
        }
    });
    const handle = async (
        senderWindow: BrowserWindow,
        event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
        operation: unknown,
        input: unknown,
        readRows?: (length: unknown) => Promise<Uint8Array>,
    ) => {
        switch (operation) {
            case "recordingPreview":
            case "recordingCapture": {
                const scope = recordingScope();
                if (!scope) throw new Error("RECORDING_SCOPE_REQUIRED");
                const preview = operation === "recordingPreview";
                const value = object(input, preview ? ["sessionId", "captureId", "query"] : ["sessionId", "captureId"]);
                return recording.capture(
                    scope,
                    recordingId(value.sessionId),
                    recordingId(value.captureId),
                    preview ? object(value.query, ["page", "size", "q", "sort"]) : undefined,
                );
            }
            case "recordingOpen":
                return openRecording(input, senderWindow);
            case "recordingAnnotationAction":
            case "recordingMode":
            case "recordingBounds":
            case "recordingNavigate":
            case "recordingClose": {
                const scope = recordingScope();
                if (!scope) throw new Error("RECORDING_SCOPE_REQUIRED");
                const fields = {
                    recordingAnnotationAction: ["sessionId", "targetId", "action"],
                    recordingMode: ["sessionId", "mode"],
                    recordingBounds: ["sessionId", "bounds"],
                    recordingNavigate: ["sessionId", "target"],
                    recordingClose: ["sessionId"],
                };
                const value = object(input, fields[operation]);
                const id = recordingId(value.sessionId);
                if (operation === "recordingMode") {
                    if (value.mode !== "record" && value.mode !== "annotate" && value.mode !== "paused")
                        throw new Error("IPC_PAYLOAD_INVALID");
                    return recording.mode(scope, id, value.mode);
                }
                if (operation === "recordingAnnotationAction")
                    return recording.annotationAction(scope, id, recordingId(value.targetId), value.action);
                if (operation === "recordingBounds") return recording.bounds(scope, id, recordingBounds(value.bounds));
                if (operation === "recordingNavigate") {
                    if (typeof value.target !== "string") throw new Error("IPC_PAYLOAD_INVALID");
                    return recording.navigate(scope, id, value.target);
                }
                recording.close(scope, id);
                if (mountedRecording === id) closeRecording();
                return state();
            }
            case "state":
                return state();
            case "configure": {
                const value = object(input, ["origin", "proxy"]);
                if (typeof value.origin !== "string" || typeof value.proxy !== "string")
                    throw new Error("IPC_PAYLOAD_INVALID");
                const next = controlOrigin(value.origin);
                if (sourceWorkbench) {
                    if (!sourceOrigins.includes(next) || value.proxy) throw new Error("SOURCE_WORKBENCH_LOCAL_ONLY");
                    if (next === origin) return;
                    clearTableScope();
                    await host.retire();
                    origin = next;
                    host = createEmployeeHost(session.fromPartition("veriq-source-host", { cache: false }));
                    return;
                }
                if (value.proxy && !/^https?:\/\/[a-z0-9.:[\]-]+:\d{1,5}$/i.test(value.proxy))
                    throw new Error("PROXY_INVALID");
                if (next === origin && proxy === value.proxy) return;
                try {
                    const active = object(await client.call({ operation: "status" }));
                    assertAgentReconfigurationAllowed(active);
                } catch (error) {
                    if (
                        !(error instanceof Error) ||
                        (error.message !== "AGENT_UNAVAILABLE" && (error as NodeJS.ErrnoException).code !== "ENOENT")
                    )
                        throw error;
                }
                clearTableScope();
                await host.retire();
                origin = next;
                proxy = value.proxy;
                await session.fromPartition("persist:veriq-host").clearStorageData({ storages: ["cookies"] });
                await session
                    .fromPartition("persist:veriq-host")
                    .setProxy(proxy ? { proxyRules: proxy } : { mode: "system" });
                host = createEmployeeHost(session.fromPartition("persist:veriq-host"));
                await updatePrivate(profile, "desktop-settings.json", () => ({ origin, proxy }));
                try {
                    await client.call({ operation: "stop" });
                } catch {}
                return;
            }
            case "login":
                clearTableScope();
                closeRecording();
                if (input !== undefined) throw new Error("IPC_PAYLOAD_INVALID");
                return host.login();
            case "loginCancel":
                host.cancelLogin();
                return;
            case "logout":
                clearTableScope();
                return host.logout();
            case "workspaces":
                return host.cloud({
                    operation: "listWorkspaces",
                    query:
                        input === undefined
                            ? {}
                            : (object(input, ["page", "size", "q"]) as Record<string, string | number>),
                });
            case "select": {
                clearTableScope();
                const value = object(input, ["workspaceId"]);
                if (typeof value.workspaceId !== "string") throw new Error("IPC_PAYLOAD_INVALID");
                const selected = await host.select(value.workspaceId);
                if (sourceWorkbench) return selected;
                await updatePrivate(profile, "desktop-workspaces.json", (old: Record<string, unknown> | undefined) => ({
                    ...old,
                    [selected.id]: selected,
                }));
                try {
                    await client.call({ operation: "select", workspaceId: selected.id });
                } catch {}
                return selected;
            }
            case "cloud": {
                resolveOperation(input, host.workspace?.id);
                try {
                    return await host.cloud(input as CloudOperation);
                } catch (error) {
                    // Electron keeps only Error.message across IPC; send only the sanitized HTTP status and machine
                    // error code.
                    if (error instanceof HostHttpError) throw new Error(`HOST_HTTP_${error.status} ${error.code}`);
                    throw error;
                }
            }
            case "recordingDraft": {
                const raw = object(input),
                    scope = recordingScope();
                if (!scope || scope.workspaceId !== recordingId(raw.workspaceId))
                    throw new Error("WORKSPACE_SCOPE_MISMATCH");
                const owner = JSON.stringify([scope.origin, scope.userId, scope.workspaceId]);
                if (raw.owner !== owner) throw new Error("WORKSPACE_SCOPE_MISMATCH");
                drafts ??= new RecordingDrafts(join(profile, "recording-drafts.sqlite"));
                return drafts.dispatch(owner, raw);
            }
            case "localTable": {
                const raw = object(input);
                const workspaceId = recordingId(raw.workspaceId);
                const scope = recordingScope();
                const currentRevision = tableScopeRevision;
                const currentOrigin = origin;
                // While reading local authorization or waiting for a query result, sign-in, window, or workspace may
                // change, so before returning confirm the sender still belongs to the original scope.
                const assertCurrentScope = () => {
                    if (
                        currentRevision !== tableScopeRevision ||
                        currentOrigin !== origin ||
                        window?.webContents.id !== event.sender.id ||
                        window.webContents.mainFrame !== event.senderFrame ||
                        JSON.stringify(scope) !== JSON.stringify(recordingScope())
                    )
                        throw new Error("WORKSPACE_SCOPE_MISMATCH");
                };
                let owner: string;
                if (raw.bundleId !== undefined) {
                    const bundleId = recordingId(raw.bundleId);
                    await local({ operation: "readResource", workspaceId, bundleId, collection: "scope" });
                    assertCurrentScope();
                    owner = JSON.stringify([event.sender.id, origin, scope?.userId, workspaceId, bundleId]);
                } else {
                    if (!scope || scope.workspaceId !== workspaceId) throw new Error("WORKSPACE_SCOPE_MISMATCH");
                    owner = JSON.stringify([event.sender.id, scope.origin, scope.userId, workspaceId]);
                }
                if (readRows) {
                    if (raw.action !== "create" && raw.action !== "replace") throw new Error("IPC_OPERATION_DENIED");
                    raw.rows = await readRows(raw.rows);
                    assertCurrentScope();
                }
                const result = await tables.dispatch(owner, raw);
                assertCurrentScope();
                return result;
            }
            case "local": {
                const raw = object(input);
                if (raw.operation === "operationAuditPage") {
                    const scope = ownAuditScope();
                    if (!scope) throw new Error("AUTHENTICATION_REQUIRED");
                    object(input, ["operation", "query"]);
                    return openAudit().page(scope, object(raw.query ?? {}));
                }
                return scopedLocalCommand(input, local, clearTableScope);
            }
            case "streamOpen": {
                const raw = object(input);
                if ("handle" in raw) {
                    const value = object(input, ["handle", "request"]);
                    if (typeof value.handle !== "string") throw new Error("IPC_PAYLOAD_INVALID");
                    resolveOperation(value.request, host.workspace?.id);
                    return host.openStream(value.request as CloudOperation, value.handle);
                }
                resolveOperation(input, host.workspace?.id);
                return host.openStream(input as CloudOperation);
            }
            case "streamPull":
            case "streamClose": {
                const value = object(input, ["id"]);
                if (typeof value.id !== "string" || !/^[0-9a-f-]{36}$/.test(value.id))
                    throw new Error("IPC_PAYLOAD_INVALID");
                return operation === "streamPull" ? host.pullStream(value.id) : host.closeStream(value.id);
            }
            case "artifact":
                return openArtifact(input, {
                    sourceWorkbench,
                    profile,
                    confirm,
                    client,
                    currentHost: () => host,
                    currentWindow: () => window,
                });
            case "saveDownload": {
                const resolved = resolveOperation(input, host.workspace?.id);
                const name = object(input).operation;
                if (!isSaveOperation(name) || resolved.kind !== "binary") throw new Error("IPC_OPERATION_DENIED");
                const source = host;
                const owner = host.user;
                const workspace = host.workspace;
                const destination = await dialog.showSaveDialog(senderWindow, {
                    defaultPath: name === "getCIJUnit" ? "veriq-junit.xml" : "attachment",
                });
                if (!destination.canceled && destination.filePath) {
                    if (source !== host || owner !== host.user || workspace !== host.workspace)
                        throw new Error("HOST_SESSION_CHANGED");
                    const bytes = await host.download(input as CloudOperation);
                    await writeFile(destination.filePath, bytes, { mode: 0o600 });
                }
                return;
            }
            case "installUpdate":
                return prepareUpdate();
            case "directory":
                await shell.openPath(profile);
                return;
            case "lifecycle": {
                const value = object(input, ["action"]);
                if (value.action === "hide") {
                    tray ? senderWindow.hide() : senderWindow.minimize();
                    return;
                }
                if (value.action === "quit") {
                    await quitUI();
                    return;
                }
                if (value.action === "stop") {
                    await stopAgent();
                    return;
                }
                throw new Error("IPC_OPERATION_DENIED");
            }
            default:
                throw new Error("IPC_OPERATION_DENIED");
        }
    };
    const handleAudited = async (
        event: Parameters<typeof handle>[1],
        operation: unknown,
        input: unknown,
        readRows?: (length: unknown) => Promise<Uint8Array>,
    ) => {
        const senderWindow = window;
        if (!senderWindow || !event.senderFrame) throw new Error("IPC_SENDER_DENIED");
        authorizeSender(
            { id: event.sender.id, frame: event.senderFrame, url: event.senderFrame.url },
            { id: senderWindow.webContents.id, frame: senderWindow.webContents.mainFrame },
        );
        const scope = ownAuditScope();
        const action = auditAction(operation, input);
        let auditId: string | undefined;
        if (action && !auditClosed) {
            try {
                auditId = openAudit().begin(scope, action);
            } catch (error) {
                logger.error("desktop.audit_write_failed", { code: diagnosticCode(error, "AUDIT_WRITE_FAILED") });
            }
        }
        const settle = (outcome: "success" | "failure" | "denied" | "aborted") => {
            if (!auditId || auditClosed) return;
            try {
                openAudit().finish(auditId, outcome);
                void flushAudit();
            } catch (error) {
                logger.error("desktop.audit_write_failed", { code: diagnosticCode(error, "AUDIT_WRITE_FAILED") });
            }
        };
        try {
            const result = await handle(senderWindow, event, operation, input, readRows);
            settle("success");
            return result;
        } catch (error) {
            const code = error instanceof Error ? error.message : "";
            settle(
                code === "HOST_SESSION_CHANGED"
                    ? "aborted"
                    : ["WORKSPACE_SCOPE_MISMATCH", "RECORDING_SCOPE_REQUIRED", "AUTHENTICATION_REQUIRED"].includes(code)
                      ? "denied"
                      : "failure",
            );
            throw error;
        }
    };
    ipcMain.on(tableUploadChannel, (event, input: unknown) => {
        const [port] = event.ports;
        if (event.ports.length !== 1 || !port) {
            for (const extra of event.ports) extra.close();
            return;
        }
        void withDiagnosticContext(() =>
            uploads.accept(port, (read) => handleAudited(event, "localTable", input, read)),
        );
    });
    ipcMain.handle("veriq:desktop", (event, operation: unknown, input: unknown) =>
        withDiagnosticContext(() => handleAudited(event, operation, input)),
    );
}

/**
 * Before a persistent session opens, verify the installed host identity, encryption provider, and legacy Cookie
 * retirement state; only when all pass may the sign-in partition be used.
 */
async function preparePersistentSession(hostIdentity: Awaited<ReturnType<typeof verifyDesktopHost>>) {
    await privateDirectory(profile);
    try {
        const config = await readPrivate<{ origin: string; proxy: string }>(profile, "desktop-settings.json");
        origin = controlOrigin(config.origin);
        proxy = config.proxy;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const cookieProtection = await requireCookieProtection(safeStorage, process.platform, undefined, hostIdentity);
    logger.notice("desktop.cookie_protection_verified", {
        provider: cookieProtection.provider,
        platform: cookieProtection.platform,
        backend: cookieProtection.backend,
        encrypted: cookieProtection.encrypted,
    });
    await prepareCookieStorage(profile, app.getPath("sessionData"), async () => {
        const result = await dialog.showMessageBox({
            type: "warning",
            title: "VeriQ",
            message: "删除旧登录 Cookie 并重新登录？ / Remove legacy login cookies and sign in again?",
            detail:
                "旧 Cookie 数据库及其日志可能以明文保存。仅删除 VeriQ 的这些文件；不会删除设" +
                "备身份或业务凭据，也不保证介质擦除。 / Only VeriQ login cookie files" +
                " are removed; device and business credentials remain. This does not guarantee physical erasure.",
            buttons: ["取消 / Cancel", "删除并重新登录 / Remove and sign in again"],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
        });
        return result.response === 1;
    });
}

/**
 * After application preparation completes, the desktop environment is established in the order of private
 * configuration, isolated Session, local protocol, and main window, with first-window loading and control platform
 * recovery independent; being offline or having an unavailable Agent must not make the packaged workbench disappear,
 * nor relax network and sandbox settings.
 * First wait for Electron ready, avoiding creating Sessions or windows before the platform is initialized.
 * The profile directory is checked by the Runtime private directory tool, and links or broad permissions cannot be
 * tolerated.
 * Reading local settings revalidates the control Origin, not trusting that previously written JSON is necessarily
 * valid.
 * Default values are allowed only when the settings file is missing for the first time.
 * Employee OAuth requests use the persist:veriq-host network adapter, and recovery relies on OS-protected refresh
 * material.
 * The main business renderer uses a separate non-persistent partition and cannot read employee access tokens or refresh
 * material.
 * Both request permissions and synchronous permission checks are rejected, covering both Electron permission
 * invocation styles.
 * Application pages may use only their own veriq resources and same-origin blobs and cannot directly contact the
 * control platform.
 * Control platform requests uniformly stay inside the main-process HostSession.
 * The static resource directory is computed from the packaged module location, not specified by a request or the
 * renderer.
 * Protocol handling accepts only the app host, GET method, and query-free static resource requests.
 * The path is decoded and then resolved, and the result is checked to remain inside the static resource root.
 * The file must exist, be a regular file, and not be a symbolic link.
 * A missing static file returns a real 404, never falling back any path to index.html.
 * Local net.fetch reads only a file URL of a determined path and is not opened up to page-supplied input.
 * Response headers add a strict script-src self, and the renderer may not dynamically compile code.
 * Styles allow inline styles required by the existing component library; scripts have no unsafe-inline or unsafe-eval.
 * Images and fonts accept only local or explicit data forms, introducing no remote CDN for the UI.
 * The worker source retains self and blob to run the packaged Monaco worker.
 * frame-src none prevents the business UI from arbitrarily embedding pages; Trace uses a separate isolated Session.
 * BrowserWindow explicitly enables sandbox and contextIsolation and disables Node integration and webview.
 * The preload file is fixed to the single CommonJS file produced by the build.
 * Popup requests are uniformly rejected, and navigation is also blocked by the main process.
 * A renderer crash revokes requests and streams within the ordinary session, then loads the fixed local entry.
 * Crash recovery does not call Agent stop, so the standalone execution lifecycle remains unchanged.
 * Ordinary close events are intercepted as hide or minimize, and only quitting allows a real close.
 * The tray is enabled only in explicitly supported platform environments; without a tray a recoverable window
 * fallback remains.
 * Tray Quit still passes the same native confirmation and cannot bypass the UI exit impact explanation.
 * The local window is loaded first, then platform session recovery is attempted; being offline does not block mounting
 * the static workbench.
 * Agent startup failure logs only a stable English diagnostic, and the workbench can still show the unavailable state.
 * The program single-instance lock decides whether to enter main, and the second instance only requests restoring an
 * existing window.
 * The final before-quit revokes cloud requests owned by the UI without incidentally cancelling Agent tests.
 */
function createEmployeeHost(network: Electron.Session): HostSession {
    const oauth = new NativeOAuth(
        origin,
        network.fetch.bind(network),
        sourceWorkbench ? transientOAuthStore(origin, safeStorage) : protectedOAuthStore(profile, origin, safeStorage),
        (url) => shell.openExternal(url),
    );
    return new HostSession(network, origin, closeRecording, oauth);
}

async function main() {
    await app.whenReady();
    /**
     * The formal Electron entry verifies the standalone Runtime from its own resource layout and binds native
     * capability before reading any private profile; configuration cannot specify an addon path, and inventory failure
     * cannot skip this host's startup authorization merely because an existing Agent is connectable.
     */
    release = app.isPackaged ? await readDesktopRelease(process.resourcesPath) : undefined;
    const hostIdentity = release ? await verifyDesktopHost(release, process.resourcesPath) : undefined;
    installed = app.isPackaged ? await loadDesktopRuntime(join(process.resourcesPath, "runtime")) : undefined;
    if (release && release.productVersion !== app.getVersion()) throw new Error("DESKTOP_PRODUCT_VERSION_MISMATCH");
    if (installed) await bindDesktopNativeDistribution(installed);
    if (!sourceWorkbench) await preparePersistentSession(hostIdentity);
    const auth = sourceWorkbench
        ? session.fromPartition("veriq-source-host", { cache: false })
        : session.fromPartition("persist:veriq-host");
    await auth.setProxy(sourceWorkbench ? { mode: "direct" } : proxy ? { proxyRules: proxy } : { mode: "system" });
    host = createEmployeeHost(auth);
    const renderer = session.fromPartition("veriq-renderer");
    renderer.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    renderer.setPermissionCheckHandler(() => false);
    renderer.webRequest.onBeforeRequest((details, callback) =>
        callback({
            cancel:
                !details.url.startsWith("veriq://app/") &&
                !details.url.startsWith("blob:veriq://app/") &&
                !details.url.startsWith(`${desktopGuideOrigin}/`),
        }),
    );
    const assets = resolve(directory, "../renderer");
    const guides = join(assets, "guides");
    await renderer.protocol.handle("veriq", async (request) => {
        const url = new URL(request.url);
        if (url.hostname === "guide") {
            const type = desktopGuideAssetType(url, request.method);
            if (!type) return new Response("Not found", { status: 404 });
            const target = join(guides, url.pathname.slice(1));
            const info = await lstat(target).catch(() => undefined);
            if (!info?.isFile() || info.isSymbolicLink()) return new Response("Not found", { status: 404 });
            const response = await net.fetch(pathToFileURL(target).href);
            return new Response(response.body, {
                status: response.status,
                headers: {
                    "Content-Type": type,
                    "Content-Security-Policy":
                        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
                        "frame-src 'self'; frame-ancestors veriq://app veriq://guide; " +
                        "base-uri 'none'; form-action 'none'",
                    "Referrer-Policy": "no-referrer",
                    "X-Content-Type-Options": "nosniff",
                },
            });
        }
        if (url.hostname !== "app" || url.search || request.method !== "GET")
            return new Response("Not found", { status: 404 });
        const pathname = decodeURIComponent(url.pathname);
        const target = bundledRendererAssetPath(assets, pathname);
        if (!target) return new Response("Not found", { status: 404 });
        const info = await lstat(target).catch(() => undefined);
        if (!info?.isFile() || info.isSymbolicLink()) return new Response("Not found", { status: 404 });
        const response = await net.fetch(pathToFileURL(target).href);
        const headers = new Headers(response.headers);
        headers.set(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; fo" +
                "nt-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none" +
                `'; frame-src ${desktopGuideOrigin}`,
        );
        return new Response(response.body, { headers, status: response.status });
    });
    window = new BrowserWindow({
        title: "VeriQ",
        width: 1280,
        height: 800,
        minWidth: 1000,
        minHeight: 650,
        webPreferences: {
            preload: join(directory, "../preload/index.cjs"),
            session: renderer,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            webviewTag: false,
        },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.on("closed", closeRecording);
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.on("render-process-gone", () => {
        host.invalidate();
        void window?.loadURL("veriq://app/index.html");
    });
    window.on("close", (event) => {
        if (sourceWorkbench && !quitting) {
            quitting = true;
            app.quit();
            return;
        }
        if (!quitting) {
            event.preventDefault();
            if (!closeHintShown) {
                closeHintShown = true;
                void dialog
                    .showMessageBox(requirePresent(window), {
                        type: "info",
                        title: "VeriQ",
                        message: tray
                            ? "窗口收起后后台继续运行，可从托盘或 Dock 恢复。 / Agent continues; reopen fro" +
                              "m the tray or Dock."
                            : "窗口将最小化，后台继续运行。 / Window is minimized; Agent continues.",
                        detail:
                            "退出界面与停止后台是不同操作，请使用菜单中的明确入口。 / Quit UI and Stop Ag" +
                            "ent are separate menu actions.",
                    })
                    .then(() => {
                        tray ? window?.hide() : window?.minimize();
                    })
                    .catch(reportLifecycleError);
            } else tray ? window?.hide() : window?.minimize();
        }
    });
    installBridge();
    tray = installLifecycleMenu({
        show,
        quit: quitUI,
        stop: stopAgent,
        update: prepareUpdate,
        diagnostics: async () => {
            const status = await state();
            await dialog.showMessageBox(requirePresent(window), {
                type: "info",
                title: "VeriQ",
                message: `VeriQ ${app.getVersion()}`,
                detail:
                    "查看当前设备的运行和连接状态。 / Review the device’s runtime and connection status.\n\n" +
                    JSON.stringify(
                        {
                            ...status.diagnostics,
                            agentNode: status.agent?.node,
                            agentAvailable: !!status.agent,
                            offlineBrowser: status.agent?.browser,
                        },
                        null,
                        4,
                    ),
            });
        },
        report: reportLifecycleError,
    });
    await window.loadURL("veriq://app/index.html");
    try {
        await host.restore();
    } catch {}
    if (sourceWorkbench) return;
    try {
        await ensureAgent();
    } catch (error) {
        logger.error("desktop.agent_startup_unavailable", { code: diagnosticCode(error, "AGENT_START_UNAVAILABLE") });
    }
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
    app.on("second-instance", show);
    app.on("activate", show);
    void withDiagnosticContext(() =>
        main().catch((error) => {
            logger.fatal("desktop.startup_failed", { code: diagnosticCode(error, "DESKTOP_START_FAILED") });
            app.exit(1);
        }),
    );
}
app.on("before-quit", (event) => {
    if (!quitting && window && !window.isDestroyed()) {
        event.preventDefault();
        void quitUI().catch(reportLifecycleError);
        return;
    }
    host?.invalidate();
    tray?.destroy();
});

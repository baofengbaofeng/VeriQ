import { requirePresent } from "@veriq/contracts/required";
import { browserMode, type BrowserMode } from "../browser/policy.ts";
import { join } from "node:path";
import { rm, open, lstat, readdir, chmod } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import type { PlatformComponents, JsonValue, CompiledAssetBundle, EnvironmentV1 } from "@veriq/contracts";
import { validateSchema } from "@veriq/contracts";
import { DeviceStore, RuntimeClient, controlOrigin } from "./enrollment.ts";
import { SecretStore, type SecretReference } from "../credentials/store.ts";
import type { CredentialOptions } from "../credentials/profile.ts";
import { TrustStore, type IssuerTrust } from "../offline/trust.ts";
import { downloadBundle } from "../offline/download.ts";
import { verifyBundle, reverifyInstalled } from "../offline/verify.ts";
import { catalogAssetDocument } from "../offline/content.ts";
import { runOffline, recoverOffline } from "../offline/run.ts";
import { pruneLocalProfile } from "../offline/retention.ts";
import { parseLocalRetentionCommand } from "./retention-policy.ts";
import { LocalStore } from "../offline/store.ts";
import { LocalReports } from "../offline/reports.ts";
import { uploadOffline } from "../offline/upload.ts";
import { readPrivate, updatePrivate, privateDirectory } from "../host/private-files.ts";
import { diagnoseRelease } from "../diagnostics/release.ts";
import { loadDesktopRuntime } from "../distribution/desktop.ts";
import { createDarwinDistribution, type DarwinSourceCapability } from "../execution/darwin-source.ts";
import type { RuntimeDistribution } from "../distribution/runtime.ts";
import { holdMaintenance } from "./desktop-maintenance.ts";
import { openTrace } from "../diagnostics/trace.ts";
import { DeviceSession } from "./credentials.ts";
import { AgentClient } from "./transport.ts";
import { claimLoop, type ClaimLoopState } from "./claim-loop.ts";
import { ExecutionSupervisor } from "../execution/supervisor.ts";
import { queryResources } from "./desktop-resource-query.ts";
import { projectPage } from "../host/page-query.ts";
import type { ResourceRead, HistoryQuery } from "./local-query.ts";
import { commandObject } from "./command-input.ts";
import { probeBrowser } from "../browser/capability.ts";
import { routingOverride } from "./routing.ts";
import { credentialIssue, type CredentialIssue } from "../credentials/status.ts";

type S = PlatformComponents["schemas"];
type CachedBundle = {
    id: string;
    workspaceId: string;
    engineVersion: string;
    createdAt: string;
    debug: boolean;
};
/**
 * The background startup configuration is provided by the trusted desktop entry or installation package, contains
 * fixed engine and browser paths, and accepts no renderer file parameters; the control Origin must match the existing
 * device enrollment, preventing device credentials from being sent to the wrong platform after a switch.
 */
export interface AgentConfiguration {
    origin: string;
    engineDirectory: string;
    engineVersion?: string;
    browserExecutable: string;
    browserMode?: BrowserMode;
    headedExecutable?: string;
    /**
     * The formal installation writes a single Runtime resource root through main, and the Agent re-validates that
     * directory at startup and when preparing execution; the renderer and signed business packages cannot supply this
     * field, and a development configuration without it keeps the existing standalone tool paths.
     */
    distributionRoot?: string;
}
const id = (value: unknown) => {
    if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
        throw new Error("IPC_PAYLOAD_INVALID");
    return value;
};
const text = (value: unknown, maximum = 160) => {
    if (typeof value !== "string" || !value.length || value.length > maximum) throw new Error("IPC_PAYLOAD_INVALID");
    return value;
};
const failure = (error: unknown) =>
    error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message) ? error.message : "LOCAL_OPERATION_FAILED";

/**
 * The desktop background is the local operation entry of the existing Runtime; execution, signature verification,
 * persistence, and reporting all delegate to the original implementation; the process does not depend on the Electron
 * lifecycle, and status returns only secret-free summaries and explicit active-occupancy facts.
 */
export class DesktopAgent {
    private readonly device: DeviceStore;
    private readonly credentialProfile: boolean;
    private readonly trust: TrustStore;
    private readonly secrets: SecretStore;
    private readonly executionRoot: string;
    private readonly desktopOwner: CredentialOptions["desktopOwner"];
    private resourceReads = 0;
    private pendingEnrollment: S["EnrollmentDTO"] | undefined;
    private run: Promise<unknown> | undefined;
    private runController: AbortController | undefined;
    private online: Promise<void> | undefined;
    private onlineController: AbortController | undefined;
    private lastError: string | undefined;
    private pausedReason: ClaimLoopState["pausedReason"];
    private scratchCleanupPending = false;
    private headedCapability: ReturnType<typeof probeBrowser>;
    private browserCapability: ReturnType<typeof probeBrowser>;
    private selectedWorkspace: string | undefined;
    private transition: { id: string; operation: string; controller: AbortController; done: Promise<void> } | undefined;
    private interruptions = 0;
    private stopped = false;
    private maintenanceRelease: (() => Promise<void>) | undefined;
    private viewers = new Map<
        string,
        { controller: AbortController; done: Promise<void>; expiry: ReturnType<typeof setTimeout> }
    >();

    /**
     * The background object binds device enrollment, issuer trust, local credentials, and offline execution state to
     * the same private profile, while execution state uses an independent subdirectory; initialization only establishes
     * these dependencies and the browser probe, and does not claim remote tasks or run signed packages in the
     * constructor. The control Origin goes through Runtime's existing address validation before touching any persistent
     * device material. The browser probe Promise starts when the instance is created, and later status requests reuse
     * the same installed-capability facts. Visible and headless probes use two explicitly configured paths and do not
     * treat the UI Chromium as the test browser.
     * The device store holds the long-term device identity, and ordinary employee cookies never enter this object. The
     * trust store handles issuer public keys and revocation semantics and does not rely on the trust state a resource
     * package reports about itself. The credential store's resolution interface is consumed only by the executor, and
     * desktop status contains no plaintext value. The offline subdirectory holds the local SQLite database, owner
     * state, work directory, and execution evidence. The online Agent work directory is created separately when tasks
     * need to be claimed, avoiding confusion between the two kinds of run ownership. A successful construction does not
     * mean the release or browser has passed self-check, and startup commands still verify each separately. The
     * constructor sends no enrollment request, and a failed restart cannot silently produce an extra device identity.
     * The selected Workspace is restored from a range-checked persistent selection or device enrollment. The execution
     * and online-claim Promises are in-process ownership and are not rebuilt from state submitted by the renderer. The
     * startup latch covers the asynchronous preparation window, while the run Promise covers the task already handed to
     * Runtime. Keeping them separate means canceling startup need not fake a Run identifier that does not yet exist.
     * The viewer collection manages only independent evidence services and does not count toward the business
     * executor's Run slots.
     */
    constructor(
        readonly root: string,
        readonly config: AgentConfiguration,
        credentials?: CredentialOptions,
    ) {
        browserMode(config.browserMode);
        controlOrigin(config.origin);
        this.headedCapability = probeBrowser(config.headedExecutable, true);
        this.browserCapability = probeBrowser(config.browserExecutable, false);
        this.device = new DeviceStore(root, credentials);
        this.credentialProfile = credentials !== undefined;
        this.desktopOwner = credentials?.desktopOwner;
        this.trust = new TrustStore(root);
        this.secrets = new SecretStore(root, credentials);
        this.executionRoot = join(root, "offline");
    }

    /**
     * The resource package directory index is only cache metadata the UI can enumerate, not proof of signature or
     * execution authorization; a missing index means an empty cache, and other read errors must be reported,
     * preventing a corrupted local state from being silently overwritten into an apparently clean new profile.
     * The list persists only identifiers, Workspace, engine version, time, and the DEBUG marker. It stores no device
     * token, business credential, or read capability pointing to an arbitrary external file. Selecting a package
     * re-verifies the installation directory content and cannot start execution from this list alone. ENOENT is the
     * normal first-use case; permission and parse errors are not. The returned array is not modified in place by the
     * caller; updates are done through atomic private configuration writes. The directory list allows local caches of
     * different Workspaces to coexist, but reading content must first select the corresponding space.
     */
    private async catalog(): Promise<CachedBundle[]> {
        try {
            return await readPrivate<CachedBundle[]>(this.root, "desktop-bundles.json");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw error;
        }
    }

    /**
     * Reading cached content must simultaneously match a valid package identifier supplied by the caller and the
     * background's currently selected Workspace, then re-verify the installation content; finding an entry in the
     * list only establishes a candidate relationship and cannot bypass signature, revocation, or DEBUG policy. The
     * caller first checks the package UUID with the id validator and cannot pass a path string here. A failed match
     * uniformly returns BUNDLE_WORKSPACE_MISMATCH, avoiding offering cross-space content. The directory consists of
     * the private root, the fixed bundles segment, and the validated UUID. Issuer trust comes from the local
     * TrustStore rather than the entry's display fields. The entry's debug decides whether an explicitly marked
     * debug package is accepted, and a debug package is not treated as a formally approved package. reverifyInstalled
     * reuses Runtime's inventory, path, hash, and signature checks. The returned checked value is the content actually
     * verified, and later projections are built from it. The directory path flows only inside Node, and the renderer
     * receives restricted resource identifiers and text. A valid offline signature does not mean the live revocation
     * state is known, and reports still keep the original unknown-revocation semantics.
     */
    private async selected(bundleId: string) {
        if (this.transition?.operation === "pruneCache") throw new Error("LOCAL_CACHE_MAINTENANCE_BUSY");
        this.resourceReads++;
        try {
            const item = (await this.catalog()).find(
                (bundle) => bundle.id === bundleId && bundle.workspaceId === this.selectedWorkspace,
            );
            if (!item) throw new Error("BUNDLE_WORKSPACE_MISMATCH");
            const directory = join(this.root, "bundles", item.id);
            const checked = await reverifyInstalled(directory, {
                trust: this.trust,
                workspaceId: item.workspaceId,
                debug: item.debug,
            });
            /**
             * Only resource access that actually passes signature and inventory re-verification refreshes the SQLite
             * lifecycle; a renderer selection or disk mtime cannot give an old cache a forged age; the read count
             * covers this transaction, and the cleanup latch does not delete the same resource between the
             * signature-verifying read and the access registration.
             */
            const store = await LocalStore.open(this.executionRoot);
            try {
                store.touchCache(item.workspaceId, item.id);
            } finally {
                store.close();
            }
            return { item, directory, checked };
        } finally {
            this.resourceReads--;
        }
    }

    /**
     * The control Origin and Workspace in the device enrollment are the authenticated destinations for downloads and
     * reporting, and must simultaneously match the background startup configuration and the current local selection; a
     * business URL in signed resources or a platform session the employee just logged into cannot change the scope in
     * which the device token is sent. Each call re-reads DeviceStore, and after unbinding the previously cached token
     * cannot continue to be used. The configuration Origin comparison avoids misusing an old device identity after
     * changing the control platform. The Workspace comparison avoids using a device from one space to access another
     * space's package or import. The failure occurs before constructing an authenticated network request. This result
     * is only for internal calls by the background and is not the object returned by the public status. The device id
     * and Workspace needed by the status page are projected separately and explicitly. Offline execution also uses the
     * enrolled device id to mark the source but does not write the device token into the test subprocess.
     */
    private async deviceConfig() {
        const config = await this.device.load();
        if (config.server !== this.config.origin || config.workspaceId !== this.selectedWorkspace)
            throw new Error("DEVICE_SCOPE_MISMATCH");
        return config;
    }

    /**
     * Device absence accepts only the explicit fact of the current storage path; the vault transaction already has a
     * dedicated missing-enrollment marker, whereas a backend system error does not carry that meaning; the source file
     * mode keeps the precise missing-file case of device.json and Windows' existing bounded native missing-path
     * contract, avoiding unknown ENOENT widening the binding and control-origin protection.
     */
    private deviceNotEnrolled(error: unknown): boolean {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return false;
        if (this.credentialProfile) return error.message === "DEVICE_NOT_ENROLLED";
        return (
            ("path" in error && error.path === join(this.root, "device.json")) ||
            (process.platform === "win32" &&
                error.message === "NATIVE_PATH_UNAVAILABLE" &&
                "win32" in error &&
                (error.win32 === 2 || error.win32 === 3))
        );
    }

    /**
     * The status interface reads the real persistent owner, history, and current process handles instead of
     * inferring from a UI busy state whether execution has finished; even if another request is stuck at the signed
     * package preparation stage, this method should independently return an observable preparation identifier and
     * cancellation state. Each status read opens LocalStore independently and closes the SQLite handle in finally.
     * The active owner comes from the database, so the same Run and Attempt can be recovered after a UI crash. When
     * there is no active owner it returns null, without constructing a placeholder Run or claiming it has stopped.
     * The online flag comes from the current claim loop Promise and cannot be written by the renderer. The
     * preparation-state id is a control-operation identifier, distinct in type from Run fields. The preparation state
     * exposes only run and onlineStart, and ordinary directory reads and writes do not impersonate a task. cancelling
     * comes from that reserved controller's real AbortSignal. It means cancellation has been requested and cannot
     * replace Runtime's processStopped receipt. A missing device store permits an unbound state, while other read
     * failures are not disguised as unbound. The recovered Workspace must still belong to the device or the actual
     * cache list. When the old selection cannot be recovered, prefer the Workspace enrolled for the current device.
     * History queries are limited to the latest one hundred entries, preventing status polling from returning
     * unbounded data. History queries only the currently selected Workspace and does not mix Runs from other spaces.
     * Upload errors keep stable codes so the UI can show pending reporting and offer an explicit retry. The browser
     * version source is the actual installation probe, and a source version or window User-Agent cannot substitute
     * for it. The Node version and pid come from this process and prove the execution background is independent of
     * Electron. The error summary keeps only allowlist-style stable codes and does not leak paths or credentials to
     * the page. Status does not automatically launch a new Agent, nor start online claiming because history is being
     * read. Ordinary employee logout does not change device fields, and local execution and the ordinary cookie
     * lifecycle are independent of each other.
     */
    private async state() {
        const store = await LocalStore.open(this.executionRoot);
        try {
            let device: { id: string; workspaceId: string } | undefined;
            let credentialError: CredentialIssue | undefined;
            try {
                const config = await this.device.load();
                device = { id: config.runnerId, workspaceId: config.workspaceId };
            } catch (error) {
                /**
                 * A background that can already respond to IPC does not mean credentials are available; a lock, an old
                 * format, or corruption is projected only as a bounded failure state. Only device reads are handled
                 * here; SQLite, history, and cache errors continue to be thrown, and explicit credential operations are
                 * still constrained and executed by the original Runtime.
                 */
                if (!this.deviceNotEnrolled(error)) credentialError = credentialIssue(error);
            }
            if (!this.selectedWorkspace) {
                try {
                    const remembered = await readPrivate<{ workspaceId: string }>(this.root, "desktop-selection.json");
                    if (
                        remembered.workspaceId === device?.workspaceId ||
                        (await this.catalog()).some((bundle) => bundle.workspaceId === remembered.workspaceId)
                    )
                        this.selectedWorkspace = remembered.workspaceId;
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                }
                this.selectedWorkspace ??= device?.workspaceId;
            }
            return {
                node: process.versions.node,
                pid: process.pid,
                active: store.active() ?? null,
                online: !!this.online,
                ...(this.pausedReason ? { pausedReason: this.pausedReason } : {}),
                ...(this.scratchCleanupPending ? { scratchCleanupPending: true } : {}),
                ...(this.transition && ["run", "onlineStart"].includes(this.transition.operation)
                    ? {
                          preparing: {
                              id: this.transition.id,
                              operation: this.transition.operation,
                              cancelling: this.transition.controller.signal.aborted,
                          },
                      }
                    : {}),
                device,
                ...(credentialError ? { credentialError } : {}),
                error: this.lastError,
                workspaceId: this.selectedWorkspace,
                headedAvailable: (await this.headedCapability).available,
                browser: await this.browserCapability,
                bundleCount: (await this.catalog()).filter((item) => item.workspaceId === this.selectedWorkspace)
                    .length,
                historyCount: this.selectedWorkspace ? store.historyPage(this.selectedWorkspace, { size: 1 }).total : 0,
            };
        } finally {
            store.close();
        }
    }

    /**
     * Every local command first rejects unknown fields and validates its scope; the path is always constructed from the
     * configuration root and the registered UUID; even if the renderer bypasses static types, it cannot invoke an
     * arbitrary process, file, or replacement control server.
     */
    async dispatch(input: unknown): Promise<unknown> {
        const message = commandObject(input);
        const operation = text(message.operation);
        const permitted: Record<string, readonly string[]> = {
            status: [],
            select: ["workspaceId"],
            doctor: [],
            enroll: ["name"],
            pollEnrollment: [],
            device: [],
            unbind: [],
            trust: ["issuer", "fingerprint"],
            readResource: ["workspaceId", "bundleId", "collection", "query", "resourceId", "versionId"],
            bundlePage: ["workspaceId", "query"],
            historyPage: ["workspaceId", "query"],
            runPage: ["workspaceId", "query"],
            auditPage: ["workspaceId", "query"],
            reportHeader: ["workspaceId", "runId"],
            casesPage: ["workspaceId", "runId", "query"],
            artifactPage: ["workspaceId", "runId", "attemptId", "query"],
            reportDisplay: ["workspaceId", "runId", "attemptId"],
            reportEvents: ["workspaceId", "runId", "attemptId", "afterSequence"],
            snapshot: ["bundleId"],
            source: ["workspaceId", "bundleId", "resourceId", "versionId", "file"],
            credentials: ["bundleId"],
            setCredential: ["bundleId", "reference", "value"],
            removeCredential: ["bundleId", "reference"],
            cancel: ["runId", "startupId"],
            report: ["runId"],
            nativeArtifact: ["runId", "attemptId", "artifactId", "action", "authorized"],
            nativeTraceExport: ["exportId"],
            viewerKeepAlive: ["viewerId"],
            viewerClose: ["viewerId"],
            onlineStart: [],
            onlineStop: [],
            clearBundle: ["bundleId"],
            pruneCache: ["workspaceId", "metadataDays", "bundleDays", "rawSuccessDays", "rawFailureDays", "batchSize"],
            stop: [],
            prepareMaintenance: [],
            recover: [],
            migrateCredentials: [],
            recoverCredentialInitialization: [],
        };
        if (!Object.hasOwn(permitted, operation)) throw new Error("AGENT_OPERATION_DENIED");
        commandObject(message, ["operation", ...requirePresent(permitted[operation])]);
        /**
         * When the cleanup transaction holds the SQLite write lock, the status interface must not open a new
         * synchronous write connection and block the whole Agent event loop; it returns a bounded busy classification
         * directly for the host to present; this is not an empty history or a background that has exited, and
         * reopening the window does not cancel the original persistent maintenance.
         */
        if (operation === "status" && this.transition?.operation === "pruneCache")
            throw new Error("LOCAL_CACHE_MAINTENANCE_BUSY");
        if (operation === "stop" || operation === "cancel" || operation === "onlineStop")
            return this.interrupt(operation, message);
        if (this.stopped && operation !== "status") throw new Error("AGENT_STOPPED");
        const guarded = [
            "pruneCache",
            "prepareMaintenance",
            "run",
            "onlineStart",
            "select",
            "enroll",
            "pollEnrollment",
            "unbind",
            "trust",
            "setCredential",
            "removeCredential",
            "clearBundle",
            "recover",
            "migrateCredentials",
            "recoverCredentialInitialization",
        ];
        if (!guarded.includes(operation)) return this.execute(operation, message);
        if (this.transition || this.interruptions || this.run || this.online) throw new Error("AGENT_BUSY");
        let finish!: () => void;
        const reservation = {
            id: randomUUID(),
            operation,
            controller: new AbortController(),
            done: new Promise<void>((resolve) => {
                finish = resolve;
            }),
        };
        this.transition = reservation;
        try {
            return await this.execute(operation, message, reservation.controller);
        } catch (error) {
            if (reservation.controller.signal.aborted) throw new Error("AGENT_START_CANCELLED");
            throw error;
        } finally {
            if (this.transition === reservation) this.transition = undefined;
            finish();
        }
    }

    /**
     * Requests that have passed the operation allowlist enter a concrete Runtime adaptation branch here, and the
     * startup controller belongs only to that reserved operation; each branch still validates its own fields,
     * current space, and resource ownership, and the unified dispatch validation cannot be treated as completed
     * business authorization. Private directory creation happens after the latch reservation, so filesystem waits do
     * not leave an idle window for a second startup. The cancellation signal is checked before processing begins,
     * and an already-canceled queued preparation does not continue business work. A read-only request may have no
     * startup controller and can run concurrently with execution preparation. Protected mutations are reserved
     * synchronously in dispatch, and execute does not establish a second unbounded wait queue. All exceptions return
     * to the same caller, and the Node broker then converts unstable exceptions into stable error codes. This method
     * accepts no arbitrary command name, HTTP path, or process parameter. Downloading and reporting delegate to
     * mature Runtime interfaces and cannot bypass release or device checks through the local adapter. Status-switch
     * side effects are completed per branch, and a lost socket receipt is not treated as an operation rollback.
     */
    private async execute(
        operation: string,
        message: Record<string, unknown>,
        startup?: AbortController,
    ): Promise<unknown> {
        await privateDirectory(this.root);
        startup?.signal.throwIfAborted();
        if (operation === "status") return this.state();
        /**
         * GUI retention maintenance consumes only the bounded policy validated by the shared parser and binds it to the
         * current local workspace; the original desktopOwner capability is retained by the constructor and is not
         * serialized through the renderer; active execution is excluded by the existing reservation latch, and viewers
         * and a cache currently being read must also finish first.
         * The real helper itself verifies online and offline stop history, the cooperation lock, and the SQLite
         * transaction. profileRoot can only be the current Agent's fixed root and cannot be changed with a page field.
         * After cleanup starts, stop waits for the same reservation to finish and does not use AbortSignal to fake a
         * rollback of file operations. It returns actual persistent maintenance counts, and does not automatically loop
         * over the next batch or interpret retained as everything cleared.
         */
        if (operation === "pruneCache") {
            const { operation: _operation, ...policy } = parseLocalRetentionCommand(message);
            if (!this.selectedWorkspace || policy.workspaceId !== this.selectedWorkspace)
                throw new Error("LOCAL_RETENTION_WORKSPACE_MISMATCH");
            if (this.viewers.size || this.resourceReads) throw new Error("LOCAL_CACHE_MAINTENANCE_BUSY");
            return pruneLocalProfile(this.root, {
                ...policy,
                ...(this.desktopOwner ? { desktopOwner: this.desktopOwner } : {}),
            });
        }
        /**
         * Maintenance preparation reuses the same interruptible reservation instead of adding another asynchronous
         * latch, so a stop request must wait until this persistent lock acquisition or failure completes before
         * exiting; viewers, online execution, and unknown records are still rejected separately, and a preparation
         * cancellation releases the actually acquired idle resources without faking a ready receipt.
         */
        if (operation === "prepareMaintenance") {
            if (this.viewers.size || this.resourceReads) throw new Error("DESKTOP_UPDATE_BUSY");
            const release = await holdMaintenance(this.root);
            try {
                startup?.signal.throwIfAborted();
                this.maintenanceRelease = release;
                this.stopped = true;
                return { ready: true, node: process.versions.node, pid: process.pid };
            } catch (error) {
                await release();
                throw error;
            }
        }
        if (operation === "recoverCredentialInitialization") {
            await this.device.recoverCredentialInitialization();
            return { recovered: true, credentialMode: "os-vault" };
        }
        if (operation === "migrateCredentials") {
            await this.device.migrateCredentials();
            return { migrated: true, credentialMode: "os-vault" };
        }
        if (
            [
                "readResource",
                "bundlePage",
                "historyPage",
                "runPage",
                "auditPage",
                "reportHeader",
                "casesPage",
                "artifactPage",
                "reportDisplay",
                "reportEvents",
            ].includes(operation)
        ) {
            const workspace = id(message.workspaceId);
            if (workspace !== this.selectedWorkspace) throw new Error("WORKSPACE_SCOPE_MISMATCH");
            const query = message.query === undefined ? {} : commandObject(message.query);
            if (operation === "bundlePage") {
                const { debug, ...page } = query;
                if (debug !== undefined && typeof debug !== "boolean") throw new Error("INVALID_FILTER");
                const rows = (await this.catalog()).filter(
                    (item) => item.workspaceId === workspace && (debug === undefined || item.debug === debug),
                );
                if (workspace !== this.selectedWorkspace) throw new Error("WORKSPACE_SCOPE_MISMATCH");
                return projectPage(
                    rows,
                    page,
                    (row) => [row.id, row.engineVersion, row.createdAt],
                    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
                );
            }
            if (operation === "auditPage") return projectPage([], query, () => []);
            if (operation === "historyPage" || operation === "runPage" || operation === "reportEvents") {
                const store = await LocalStore.open(this.executionRoot);
                try {
                    if (workspace !== this.selectedWorkspace) throw new Error("WORKSPACE_SCOPE_MISMATCH");
                    if (operation === "reportEvents") {
                        const after = message.afterSequence,
                            attemptId = id(message.attemptId),
                            runId = id(message.runId);
                        if (!Number.isSafeInteger(after) || Number(after) < 0) throw new Error("INVALID_PAGE");
                        if (!store.result(workspace, runId).attempts.some((row) => row.attemptId === attemptId))
                            throw new Error("ATTEMPT_NOT_FOUND");
                        const rows = store.events(workspace, runId, attemptId, Number(after), 101);
                        const items = rows.slice(0, 100).map((e) => ({ ...e, valuesAvailable: true }));
                        return { items, nextSequence: items.at(-1)?.sequence ?? after, hasMore: rows.length > 100 };
                    }
                    const result = store.historyPage(workspace, query as HistoryQuery, operation === "runPage");
                    if (operation === "historyPage") return result;
                    return {
                        ...result,
                        items: result.items.map((row) => ({
                            ...row,
                            source: "OFFLINE_IMPORT",
                            triggerKind: "OFFLINE_IMPORT",
                            gateAtExecution: false,
                            gateNow: false,
                        })),
                    };
                } finally {
                    store.close();
                }
            }
            if (operation !== "readResource") {
                const reports = new LocalReports(this.executionRoot, () => false);
                if (operation === "casesPage") {
                    const { status, caseExecutionId, ...page } = query;
                    if (status !== undefined && validateSchema("ReportCaseStatus", status).length)
                        throw new Error("INVALID_FILTER");
                    const caseId = caseExecutionId === undefined ? undefined : id(caseExecutionId);
                    const result = await reports.casesPage(
                        workspace,
                        id(message.runId),
                        page,
                        caseId,
                        status as S["ReportCaseStatus"] | undefined,
                    );
                    if (workspace !== this.selectedWorkspace) throw new Error("WORKSPACE_SCOPE_MISMATCH");
                    return result;
                }
                const section = operation as "reportHeader" | "artifactPage" | "reportDisplay";
                const snapshot = await reports.snapshot(workspace, id(message.runId), {
                    section,
                    ...(message.attemptId !== undefined ? { attemptId: id(message.attemptId) } : {}),
                });
                if (workspace !== this.selectedWorkspace) throw new Error("WORKSPACE_SCOPE_MISMATCH");
                const report = requirePresent(snapshot.reports[0]);
                if (operation === "reportHeader") {
                    const { cases, ...header } = report;
                    return {
                        ...header,
                        finishedCaseCount: cases.filter((item) => item.state === "FINISHED").length,
                    };
                }
                const attempt = id(message.attemptId);
                if (!Object.hasOwn(operation === "reportDisplay" ? snapshot.displays : snapshot.artifacts, attempt))
                    throw new Error("ATTEMPT_NOT_FOUND");
                if (operation === "reportDisplay") return snapshot.displays[attempt];
                return projectPage(
                    requirePresent(snapshot.artifacts[attempt]),
                    query,
                    (row) => [row.id, row.kind, row.sha256, row.state],
                    (a, b) => a.id.localeCompare(b.id),
                    { sizeBytes: (row) => row.sizeBytes, kind: (row) => row.kind },
                );
            }
        }
        if (operation === "select") {
            const workspace = id(message.workspaceId);
            const cached = (await this.catalog()).some((bundle) => bundle.workspaceId === workspace);
            let bound = false;
            try {
                bound = (await this.device.load()).workspaceId === workspace;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
            if (!cached && !bound) throw new Error("LOCAL_WORKSPACE_UNAVAILABLE");
            this.selectedWorkspace = workspace;
            await updatePrivate(this.root, "desktop-selection.json", () => ({
                workspaceId: workspace,
            }));
            return this.state();
        }
        if (operation === "doctor") return this.diagnose(true);
        if (operation === "enroll") {
            /**
             * New enrollment must first confirm that the current profile truly has no device; a lock, an old format, or
             * a missing key cannot obtain a new remote approval code; even if the renderer bypasses the disabled
             * button, the same rejection is kept, and the final write is still protected by Runtime's create-only
             * transaction against concurrent overwrites.
             */
            let enrolled = false;
            try {
                await this.device.load();
                enrolled = true;
            } catch (error) {
                if (!this.deviceNotEnrolled(error)) throw new Error(credentialIssue(error));
            }
            if (enrolled) throw new Error("ALREADY_ENROLLED");
            const result = await this.diagnose(false);
            if (!result.ok || !result.capabilities) throw new Error("RUNTIME_DOCTOR_FAILED");
            this.pendingEnrollment = await new RuntimeClient(this.config.origin).begin(
                text(message.name),
                result.capabilities,
            );
            const { deviceCode: _privateCode, ...visible } = this.pendingEnrollment;
            return visible;
        }
        if (operation === "pollEnrollment") {
            if (!this.pendingEnrollment) throw new Error("ENROLLMENT_NOT_STARTED");
            const credentials = await new RuntimeClient(this.config.origin).poll(this.pendingEnrollment.deviceCode);
            await this.device.save({ ...credentials, server: this.config.origin });
            this.pendingEnrollment = undefined;
            this.selectedWorkspace = credentials.workspaceId;
            if (this.config.origin.startsWith("https:")) await this.trust.refresh(await this.device.load());
            return this.state();
        }
        if (operation === "device") {
            const config = await this.deviceConfig();
            return new RuntimeClient(config.server).inspectDevice(config.deviceToken);
        }
        if (operation === "unbind") {
            if (this.run || this.online) throw new Error("AGENT_BUSY");
            const config = await this.deviceConfig();
            await new RuntimeClient(config.server).logout(config.deviceToken);
            await this.device.remove();
            return this.state();
        }
        if (operation === "trust") {
            if (validateSchema("IssuerTrustV1", message.issuer).length) throw new Error("INVALID_ISSUER");
            await this.trust.bind(message.issuer as IssuerTrust, this.config.origin, text(message.fingerprint, 64));
            return { trusted: true };
        }
        if (operation === "download") {
            const config = await this.deviceConfig(),
                bundleId = id(message.bundleId);
            if (typeof message.debug !== "boolean") throw new Error("IPC_PAYLOAD_INVALID");
            if ((await this.catalog()).some((bundle) => bundle.id === bundleId))
                return this.selected(bundleId).then(() => this.state());
            const archive = join(this.root, `download-${randomUUID()}.zip`);
            try {
                await downloadBundle(config, bundleId, archive);
                const verified = await verifyBundle(archive, {
                    trust: this.trust,
                    destination: join(this.root, "bundles", bundleId),
                    workspaceId: config.workspaceId,
                    debug: message.debug,
                });
                const item: CachedBundle = {
                    id: bundleId,
                    workspaceId: verified.manifest.workspaceId,
                    engineVersion: verified.manifest.engineVersion,
                    createdAt: verified.manifest.createdAt,
                    debug: verified.debug,
                };
                await updatePrivate<CachedBundle[]>(this.root, "desktop-bundles.json", (old) => [...(old ?? []), item]);
                return this.state();
            } finally {
                await rm(archive, { force: true });
            }
        }
        if (
            operation === "readResource" ||
            operation === "snapshot" ||
            operation === "source" ||
            operation === "credentials" ||
            operation.endsWith("Credential")
        ) {
            const { checked } = await this.selected(id(message.bundleId));
            if (
                operation === "readResource" &&
                !["sourceFiles", "sourcePage", "draft"].includes(String(message.collection))
            ) {
                const { operation: _operation, workspaceId, bundleId: _bundle, ...read } = message;
                if (workspaceId !== checked.manifest.workspaceId || workspaceId !== this.selectedWorkspace)
                    throw new Error("WORKSPACE_SCOPE_MISMATCH");
                return queryResources(checked.resources, read as ResourceRead);
            }
            if (operation === "credentials" || operation.endsWith("Credential")) {
                const selection = JSON.parse(requirePresent(checked.contents.get("selection.json")).toString()) as {
                    environmentVersionId: string;
                };
                const environmentValue = checked.snapshot.assets.find(
                    (asset) => asset.versionId === selection.environmentVersionId,
                )?.document;
                if (validateSchema("EnvironmentV1", environmentValue).length)
                    throw new Error("BUNDLE_ENVIRONMENT_MISSING");
                const environment = environmentValue as unknown as EnvironmentV1;
                const references = [
                    ...environment.roles,
                    ...(environment.fixtureIdentity ? [environment.fixtureIdentity] : []),
                ].map((role) => ({ secretRef: role.secretRef, versionId: role.secretVersionId }));
                if (operation === "credentials")
                    return {
                        issuerId: checked.manifest.issuerId,
                        workspaceId: checked.manifest.workspaceId,
                        references,
                    };
                if (operation.endsWith("Credential")) {
                    const reference = commandObject(message.reference, [
                        "issuerId",
                        "workspaceId",
                        "secretRef",
                        "versionId",
                    ]);
                    if (
                        reference.issuerId !== checked.manifest.issuerId ||
                        reference.workspaceId !== checked.manifest.workspaceId ||
                        !references.some(
                            (pin) => pin.secretRef === reference.secretRef && pin.versionId === reference.versionId,
                        )
                    )
                        throw new Error("CREDENTIAL_SCOPE_MISMATCH");
                    const ref: SecretReference = {
                        issuerId: text(reference.issuerId),
                        workspaceId: id(reference.workspaceId),
                        secretRef: text(reference.secretRef),
                        versionId: id(reference.versionId),
                    };
                    if (operation === "removeCredential") await this.secrets.remove(ref);
                    else {
                        if (validateSchema("JsonValue", message.value).length) throw new Error("INVALID_SECRET_VALUE");
                        await this.secrets.set(ref, message.value as JsonValue);
                    }
                    return { saved: true };
                }
            }
            const sourceFiles: Record<string, S["CompiledSourceDTO"]> = {};
            for (const version of checked.resources.versions) {
                if (message.versionId && version.id !== message.versionId) continue;
                const bytes = checked.contents.get(`provenance/${version.id}/descriptor.json`);
                if (!bytes) continue;
                const descriptor: CompiledAssetBundle = JSON.parse(bytes.toString());
                sourceFiles[version.id] = {
                    descriptorSha256: createHash("sha256").update(bytes).digest("hex"),
                    files: descriptor.files.filter((file) =>
                        /^(validation\.ts|source\/context\.ts|cases\/[0-9a-f-]{36}\.test\.ts)$/i.test(file.path),
                    ),
                };
            }
            if (operation === "source") {
                const versionId = id(message.versionId);
                const resourceId = id(message.resourceId);
                if (
                    id(message.workspaceId) !== this.selectedWorkspace ||
                    message.workspaceId !== checked.manifest.workspaceId
                )
                    throw new Error("WORKSPACE_SCOPE_MISMATCH");
                queryResources(checked.resources, { collection: "version", resourceId, versionId });
                const file = commandObject(message.file, ["path", "sha256", "sizeBytes"]);
                const member = sourceFiles[versionId]?.files.find(
                    (item) =>
                        item.path === file.path && item.sha256 === file.sha256 && item.sizeBytes === file.sizeBytes,
                );
                if (!member) throw new Error("SOURCE_NOT_AVAILABLE");
                return requirePresent(checked.contents.get(`compiled/${versionId}/${member.path}`)).toString("utf8");
            }
            const drafts: S["DraftDTO"][] = [];
            if (checked.dslOnly) {
                const target = requirePresent(checked.snapshot.validationTarget);
                const asset = requirePresent(
                    checked.snapshot.assets.find((asset) => asset.versionId === target.versionId),
                );
                const frozen = JSON.parse(requirePresent(checked.contents.get("draft/metadata.json")).toString()) as {
                    frozenAt: string;
                };
                const { content, sha256 } = catalogAssetDocument(asset);
                drafts.push({
                    resourceId: asset.resourceId,
                    revision: target.revision,
                    content,
                    updatedAt: frozen.frozenAt,
                    documentHash: sha256,
                });
            }
            if (operation === "readResource") {
                const { operation: _op, workspaceId, bundleId: _bundle, ...read } = message;
                if (workspaceId !== checked.manifest.workspaceId || workspaceId !== this.selectedWorkspace)
                    throw new Error("WORKSPACE_SCOPE_MISMATCH");
                return queryResources({ ...checked.resources, drafts, sourceFiles }, read as ResourceRead);
            }
            return {
                workspaceId: checked.manifest.workspaceId,
                ...checked.resources,
                sourceFiles,
                drafts,
            };
        }
        if (operation === "run") {
            if (this.run || this.online) throw new Error("AGENT_BUSY");
            if (typeof message.headed !== "boolean" || typeof message.retry !== "boolean")
                throw new Error("IPC_PAYLOAD_INVALID");
            if (message.headed && !(await this.headedCapability).available)
                throw new Error("HEADED_BROWSER_UNAVAILABLE");
            const { item, directory } = await this.selected(id(message.bundleId)),
                config = await this.deviceConfig();
            const overrides = message.overrides === undefined ? {} : routingOverride(message.overrides);
            const choiceId = randomUUID();
            const choice = {
                bundleId: item.id,
                overrides,
                headless: !message.headed,
                retry: message.retry,
                browser: await (message.headed ? this.headedCapability : this.browserCapability),
                startedAt: new Date().toISOString(),
            };
            if (!choice.browser.available) throw new Error("PINNED_BROWSER_UNAVAILABLE");
            await updatePrivate(
                this.root,
                "desktop-execution-modes.json",
                (old: Record<string, unknown> | undefined) => ({ ...old, [choiceId]: choice }),
            );
            startup?.signal.throwIfAborted();
            const installed = this.config.distributionRoot
                ? await loadDesktopRuntime(this.config.distributionRoot)
                : undefined;
            const darwinSource = await this.darwinExecution(installed);
            startup?.signal.throwIfAborted();
            this.runController = startup ?? new AbortController();
            this.lastError = undefined;
            this.run = runOffline(
                { directory },
                {
                    ...(installed ? { execution: installed.execution } : {}),
                    ...(darwinSource ? { darwinSource } : {}),
                    root: this.executionRoot,
                    trust: this.trust,
                    secrets: this.secrets,
                    releaseDirectory: this.config.engineDirectory,
                    browserExecutable: message.headed
                        ? requirePresent(this.config.headedExecutable)
                        : this.config.browserExecutable,
                    deviceId: config.runnerId,
                    debug: item.debug,
                    retry: message.retry,
                    signal: this.runController.signal,
                    headless: !message.headed,
                    overrides,
                    authorizeOverride: (field, value) =>
                        Object.hasOwn(overrides, field) && overrides[field as keyof typeof overrides] === value,
                },
            )
                .then(async (result) => {
                    await updatePrivate(
                        this.root,
                        "desktop-execution-modes.json",
                        (old: Record<string, unknown> | undefined) => ({
                            ...old,
                            [choiceId]: {
                                ...choice,
                                runId: result.localRunId,
                                finishedAt: result.finishedAt,
                            },
                        }),
                    );
                    return result;
                })
                .catch((error) => {
                    this.lastError = failure(error);
                })
                .finally(() => {
                    this.run = undefined;
                    this.runController = undefined;
                });
            return { started: true };
        }
        if (operation === "report") {
            if (!this.selectedWorkspace) throw new Error("LOCAL_WORKSPACE_UNAVAILABLE");
            return new LocalReports(this.executionRoot, () => false).snapshot(
                this.selectedWorkspace,
                id(message.runId),
            );
        }
        if (operation === "upload")
            return uploadOffline(this.executionRoot, id(message.runId), await this.deviceConfig());
        if (operation === "nativeArtifact") return this.nativeArtifact(message);
        if (operation === "nativeTraceExport") {
            const path = join(this.root, "exports", id(message.exportId) + ".zip");
            const info = await lstat(path);
            if (!info.isFile() || info.isSymbolicLink() || info.size > 32 * 1024 * 1024)
                throw new Error("INVALID_TRACE_FILE");
            return this.startViewer(async () => path);
        }
        if (operation === "viewerClose" || operation === "viewerKeepAlive") {
            const viewer = this.viewers.get(id(message.viewerId));
            if (!viewer) return { closed: true };
            clearTimeout(viewer.expiry);
            if (operation === "viewerClose") {
                viewer.controller.abort();
                await viewer.done;
            } else viewer.expiry = setTimeout(() => viewer.controller.abort(), 15000);
            return { closed: operation === "viewerClose" };
        }
        if (operation === "onlineStart") {
            await this.startOnline(startup ?? new AbortController());
            return this.state();
        }
        if (operation === "clearBundle") {
            if (this.run || this.online) throw new Error("AGENT_BUSY");
            const { item, directory } = await this.selected(id(message.bundleId));
            async function writable(path: string): Promise<void> {
                const info = await lstat(path);
                if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("UNSAFE_CACHE_DIRECTORY");
                await chmod(path, 0o700);
                for (const entry of await readdir(path, { withFileTypes: true })) {
                    if (entry.isSymbolicLink()) throw new Error("UNSAFE_CACHE_DIRECTORY");
                    if (entry.isDirectory()) await writable(join(path, entry.name));
                }
            }
            await writable(directory);
            await rm(directory, { recursive: true, force: true });
            await updatePrivate<CachedBundle[]>(this.root, "desktop-bundles.json", (old) =>
                (old ?? []).filter((bundle) => bundle.id !== item.id),
            );
            return this.state();
        }
        if (operation === "recover") {
            if (this.run || this.online) throw new Error("AGENT_BUSY");
            const installed = this.config.distributionRoot
                ? await loadDesktopRuntime(this.config.distributionRoot)
                : undefined;
            const darwinSource = await this.darwinExecution(installed);
            return {
                receipt:
                    (await recoverOffline(this.executionRoot, {
                        ...(installed ? { execution: installed.execution } : {}),
                        ...(darwinSource ? { darwinSource } : {}),
                    })) ?? null,
            };
        }
        throw new Error("AGENT_OPERATION_DENIED");
    }

    /**
     * The interruption path first takes the reverse control latch, then handles the captured startup or execution,
     * preventing a new task from slipping in and being wrongly canceled while waiting for the old startup to converge;
     * stop, startup cancellation, and real Run cancellation each keep different identifiers and completion semantics.
     * The method captures transition on entry and does not later re-select a startup object that may have changed.
     * stop marks the instance as stopped before any await, and new work is rejected from then on.
     * The interruptions count also blocks new state changes without affecting independent status queries.
     * Multiple interruption requests may wait on the same owned object and do not create a new executor.
     * startupId and runId cannot be submitted at the same time, or the target semantics would be ambiguous.
     * Startup cancellation requires the id to equal the current reservation, and a stale id cannot hit a new startup.
     * Only run and onlineStart are cancelable startups; an atomic configuration write is not disguised as a Run.
     * Canceling a reservation sets the AbortSignal first, then waits for that reservation's own done.
     * done means the preparation path has exited; the response only says requested and produces no stop receipt.
     * Real Run cancellation first captures the current controller, then opens LocalStore to check the owner.
     * The runId and Workspace in the database must both match the request.
     * A Run that ended in the past, even in the same space, cannot cancel the current execution.
     * Only after matching is the persistent cancel_requested set, so a crash and reconnect still see the intent.
     * controller.abort acts on the previously captured instance and cannot mistakenly point at a later Run.
     * The SQLite handle is closed in finally whether the operation succeeds or is rejected.
     * Stopping online claiming only revokes the online startup reservation and does not cancel offline preparation.
     * An already-started online loop must wait for its Promise to finish before the finally that closes the device
     * session counts as executed.
     * A full stop also revokes the private services of all native Trace viewers.
     * Viewer closure and test stop each wait for their own completion Promise and do not impersonate each other.
     * Before finally returning stopped, the current Run, online loop, and viewers have all converged.
     * If the underlying Runtime cannot provide a stop fact, the original isolation rules still apply, and this method
     * does not fake a success receipt.
     * The socket may still time out during the wait, and the caller must query status rather than assume cancellation.
     * interruptions is decremented in finally, so a bad request cannot permanently block later legitimate changes.
     * stopped is intentionally not restored, and a restart requires a new independent Agent instance.
     */
    private async interrupt(operation: string, message: Record<string, unknown>): Promise<unknown> {
        const reservation = this.transition;
        if (operation === "stop") this.stopped = true;
        this.interruptions++;
        try {
            if (operation === "cancel" && message.startupId !== undefined) {
                if (message.runId !== undefined) throw new Error("IPC_PAYLOAD_INVALID");
                if (
                    !reservation ||
                    reservation.id !== id(message.startupId) ||
                    !["run", "onlineStart"].includes(reservation.operation)
                )
                    throw new Error("STARTUP_NOT_FOUND");
                reservation.controller.abort();
                await reservation.done;
                return { requested: true };
            }
            if (operation === "cancel") {
                const runId = id(message.runId),
                    controller = this.runController;
                if (!this.selectedWorkspace) throw new Error("LOCAL_WORKSPACE_UNAVAILABLE");
                const store = await LocalStore.open(this.executionRoot);
                try {
                    const active = store.active();
                    if (active?.runId !== runId || active.workspaceId !== this.selectedWorkspace)
                        throw new Error("RUN_NOT_ACTIVE");
                    store.cancel(this.selectedWorkspace, runId);
                    controller?.abort();
                } finally {
                    store.close();
                }
                return { requested: true };
            }
            if (reservation && (operation === "stop" || reservation.operation === "onlineStart")) {
                reservation.controller.abort();
                await reservation.done;
            }
            if (operation === "onlineStop") {
                const online = this.online;
                this.onlineController?.abort();
                await online;
                return this.state();
            }
            this.runController?.abort();
            this.onlineController?.abort();
            for (const viewer of this.viewers.values()) viewer.controller.abort();
            await Promise.all([this.run, this.online, ...[...this.viewers.values()].map((viewer) => viewer.done)]);
            /**
             * The continuous idle transaction obtained by manual upgrade is released only when this background
             * explicitly stops; a release exception must fail the stop rather than hand out a fake receipt; the entry
             * then closes the broker and releases desktop ownership, and the installer separately checks that all real
             * roles have exited.
             */
            await this.maintenanceRelease?.();
            this.maintenanceRelease = undefined;
            return { stopped: true };
        } finally {
            this.interruptions--;
        }
    }

    /**
     * The Agent in a standalone release has the compiler and SDK code inlined and cannot rely on development workspace
     * package paths for version detection; here the real release inventory must first be verified file by file before
     * the two component versions in the inventory are handed to the compatible Runtime self-check.
     * engineVersion comes from the trusted installation configuration and still defaults to the current desktop release
     * choice.
     * loadRelease checks the directory inventory, file allowlist, size, and hash, and rejects directly on failure.
     * compilerVersion and runnerSdkVersion are the actual fields of the verified entry.
     * These two fields are not supplied by the renderer and do not by themselves serve as proof of hash verification.
     * Runtime doctor continues to check the component versions it supports rather than accepting metadata
     * unconditionally.
     * The browser check still launches the actually configured matching browser and renders a page.
     * When network is true the control-plane reachability check is kept, and offline is not presented as an overall
     * pass.
     * The local capability check before enrollment may omit the network because the enrollment request itself must
     * contact that control plane.
     * The additional inventory check shows the real release version and the canonical inventory digest.
     * The source versions of the compiler and SDK may differ from the release engineVersion.
     * The original doctor's release version field is replaced only when it has already formed capabilities.
     * A failed result cannot fabricate capabilities from an inventory version string.
     * The CLI and desktop now share this release adaptation, while the development source entry may still keep the
     * original package probing.
     */
    private async diagnose(network: boolean) {
        const installed = this.config.distributionRoot
            ? await loadDesktopRuntime(this.config.distributionRoot)
            : undefined;
        const darwinSource = await this.darwinExecution(installed);
        return diagnoseRelease({
            ...(installed ? { runtime: installed } : {}),
            ...(darwinSource ? { darwinSource } : {}),
            engineDirectory: installed?.engineDirectory ?? this.config.engineDirectory,
            engineVersion: installed?.engineVersion ?? this.config.engineVersion ?? "1.0.0",
            browserExecutable: installed?.browserExecutable ?? this.config.browserExecutable,
            browserMode: browserMode(this.config.browserMode),
            ...(network ? { server: this.config.origin } : {}),
        });
    }

    /**
     * Installed Darwin execution must first obtain the independent Runner probe and private control directory from the
     * original inventory capability and cannot substitute the Electron built-in Node or source Chrome; the capability
     * is passed to the existing executor only within this process, and neither a signed business package nor the
     * renderer can construct or override it.
     */
    private async darwinExecution(
        installed: RuntimeDistribution | undefined,
    ): Promise<DarwinSourceCapability | undefined> {
        if (process.platform !== "darwin") return undefined;
        if (!installed) throw new Error("DARWIN_NATIVE_DISTRIBUTION_REQUIRED");
        const temporaryDirectory = join(this.root, "darwin-control");
        await privateDirectory(temporaryDirectory);
        return createDarwinDistribution(installed, { temporaryDirectory });
    }

    /**
     * Online claiming uses the real session of the bound device and the existing execution supervisor, and remains
     * constrained by the same controller during startup preparation; a failure to query device status or a cancellation
     * closes that session, and claimLoop is registered as an active task only after the check succeeds.
     */
    private async startOnline(controller: AbortController) {
        if (this.online || this.run) throw new Error("AGENT_BUSY");
        const installed = this.config.distributionRoot
            ? await loadDesktopRuntime(this.config.distributionRoot)
            : undefined;
        const darwinSource = await this.darwinExecution(installed);
        const diagnostics = await this.diagnose(false);
        controller.signal.throwIfAborted();
        if (!diagnostics.ok || !diagnostics.capabilities) {
            throw new Error("DOCTOR_FAILED");
        }
        const config = await this.deviceConfig(),
            session = new DeviceSession(this.device, new RuntimeClient(config.server));
        await session.open();
        const client = new AgentClient(session),
            root = join(this.root, "agent");
        this.onlineController = controller;
        let info: S["RuntimeDTO"];
        try {
            info = await client.request<S["RuntimeDTO"]>("/api/v1/runtime/self");
            controller.signal.throwIfAborted();
            if (info.capabilities.engineVersion !== diagnostics.capabilities.engineVersion)
                throw new Error("RUNTIME_CAPABILITY_MISMATCH_REENROLL");
        } catch (error) {
            await session.close();
            this.onlineController = undefined;
            throw error;
        }
        const supervisor = new ExecutionSupervisor({
            ...(installed ? { execution: installed.execution } : {}),
            ...(darwinSource ? { darwinSource } : {}),
            ...(diagnostics.browserVersion ? { browserVersion: diagnostics.browserVersion } : {}),
            root,
            client,
            releaseDirectory: this.config.engineDirectory,
            browserExecutable: this.config.browserExecutable,
            browserMode: browserMode(this.config.browserMode),
        });
        this.online = claimLoop({
            root,
            client,
            supervisor,
            runnerId: config.runnerId,
            capabilities: diagnostics.capabilities,
            signal: this.onlineController.signal,
            onStateChange: (state) => {
                /**
                 * The pause reason applies only to the current claim, and revoking it does not clear another
                 * operation's error; known scratch state remains visible, awaiting a privileged manual check.
                 */
                this.pausedReason = state.pausedReason;
                this.scratchCleanupPending ||= state.scratchCleanupPending === true;
            },
        })
            .catch((error) => {
                if (!this.onlineController?.signal.aborted) this.lastError = failure(error);
            })
            .finally(async () => {
                await session.close();
                this.online = undefined;
                this.onlineController = undefined;
            });
    }

    /**
     * Each viewer has only one private Trace copy and an independent cancellation handle, and the host heartbeat
     * maintains only this window's lease; after a host crash the lease expires and the viewer is reclaimed; a normal
     * close waits for the real process to exit before deleting the copy and does not abort the test Agent.
     */
    private async startViewer(prepare: () => Promise<string>): Promise<{ viewerId: string; url: string; pid: number }> {
        if (this.stopped) throw new Error("AGENT_STOPPED");
        if (this.viewers.size >= 2) throw new Error("TRACE_WINDOW_LIMIT");
        const viewerId = randomUUID(),
            controller = new AbortController();
        let announce!: (value: { viewerId: string; url: string; pid: number }) => void;
        let fail!: (reason: unknown) => void;
        const ready = new Promise<{ viewerId: string; url: string; pid: number }>((resolve, reject) => {
            announce = resolve;
            fail = reject;
        });
        // Reserve the slot before creating an export. A startup timeout and normal teardown may race,
        // so unlink once, after the exclusive writer closes and transfers ownership.
        let started = false;
        const prepared = Promise.resolve().then(prepare);
        let cleanup: Promise<void> | undefined;
        const release = () => (cleanup ??= prepared.then((path) => rm(path, { force: true })));
        const expiry = setTimeout(() => {
            const timeout = new Error("TRACE_START_TIMEOUT");
            controller.abort(timeout);
            void release().then(() => fail(timeout), fail);
        }, 10000);
        const done = prepared
            .then(async (path) => {
                try {
                    controller.signal.throwIfAborted();
                    await openTrace(path, controller.signal, (url, pid) => {
                        started = true;
                        announce({ viewerId, url, pid });
                    });
                } finally {
                    await release();
                }
            })
            .catch((error) => {
                fail(error);
                this.lastError = failure(error);
                // Once ready has resolved, only done can propagate server and copy cleanup failures.
                if (started) throw error;
                return cleanup;
            })
            .finally(() => {
                const viewer = this.viewers.get(viewerId);
                if (viewer) clearTimeout(viewer.expiry);
                this.viewers.delete(viewerId);
            });
        // Expiry can end a viewer with no caller awaiting done. Keep the original rejection for close.
        void done.catch(() => {});
        this.viewers.set(viewerId, { controller, done, expiry });
        return ready;
    }

    /**
     * Local raw evidence requires main to have completed native confirmation and matched the currently selected
     * workspace; LocalReports then checks the Run and Attempt ownership and file digests; the exported copy is written
     * to the private directory with exclusive creation, and the raw evidence is always retained.
     */
    private async nativeArtifact(message: Record<string, unknown>) {
        const workspace = this.selectedWorkspace;
        if (!workspace || message.authorized !== true) throw new Error("RAW_EVIDENCE_FORBIDDEN");
        const runId = id(message.runId),
            attemptId = id(message.attemptId),
            artifactId = id(message.artifactId);
        const action = message.action;
        if (action !== "save" && action !== "trace" && action !== "preview") throw new Error("IPC_PAYLOAD_INVALID");
        const reports = new LocalReports(this.executionRoot, (requested) => requested === this.selectedWorkspace);
        const { artifact, bytes } = await reports.readArtifact(workspace, runId, attemptId, artifactId, action);
        const directory = join(this.root, "exports");
        await privateDirectory(directory);
        const extension =
            artifact.kind === "TRACE"
                ? "zip"
                : artifact.kind === "SCREENSHOT"
                  ? "png"
                  : artifact.kind === "JUNIT"
                    ? "xml"
                    : "bin";
        const path = join(directory, `${randomUUID()}-${artifactId}.${extension}`);
        const writeExport = async () => {
            const file = await open(path, "wx", 0o600);
            try {
                try {
                    await file.writeFile(bytes);
                } finally {
                    await file.close();
                }
                if (workspace !== this.selectedWorkspace) throw new Error("WORKSPACE_SCOPE_MISMATCH");
                if (this.stopped) throw new Error("AGENT_STOPPED");
                return path;
            } catch (error) {
                await rm(path, { force: true });
                throw error;
            }
        };
        if (action === "trace") return this.startViewer(writeExport);
        return { path: await writeExport(), kind: artifact.kind, sizeBytes: bytes.length };
    }
}

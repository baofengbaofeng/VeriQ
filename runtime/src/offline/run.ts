/**
 * This file drives an offline host to execute an offline bundle without AgentClient, lease, or platform transport, and
 * supports explicit recovery and isolation of unknown processes on cancellation (run).
 */

/**
 * The offline host generates an execution variant from an installed and re-verified bundle and uses local storage and
 * the process supervisor to manage the attempt, requiring no AgentClient or platform lease throughout.
 */
import { requirePresent } from "@veriq/contracts/required";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, copyFile, readdir, rm } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
    canonicalBytes,
    validateSchema,
    type AssetSnapshotV1,
    type ExecutionSnapshotV1,
    type EnvironmentV1,
    type OfflineResultV1,
    type OfflineAttemptV1,
    type CompiledAssetBundle,
    type ConnectedSourceSnapshotV2,
    type Browser,
    type Outcome,
} from "@veriq/contracts";
import type { CaseResult } from "@veriq/runner-sdk";
import { ProcessRecords } from "../execution/records.ts";
import { ProcessSupervisor, type StopReceipt, type OwnedProcess } from "../execution/processes.ts";
import { AttemptBroker, createDarwinBrokerDirectory } from "../execution/broker.ts";
import { requireDarwinSource, type DarwinSourceCapability } from "../execution/darwin-source.ts";
import { executionEvent, sdkFact, type Fact, type SdkEvent } from "../execution/events.ts";
import { signedLegacyDatasetReader } from "./legacy-datasets.ts";
import { loadRelease, sha256 } from "../execution/release.ts";
import { monitorStorage } from "../execution/storage.ts";
import { type SecretStore, SecretResolver } from "../credentials/store.ts";
import { LocalStore, type Ownership } from "./store.ts";
import { reverifyInstalled, type VerifiedBundle } from "./verify.ts";
import type { TrustStore } from "./trust.ts";
import { readBoundedFile } from "../host/private-files.ts";
import { developmentExecutionPaths, containedPath, type ExecutionPaths } from "../execution/paths.ts";
import { workerEnvironment } from "../execution/worker-environment.ts";
/**
 * The public interface OfflineConfig describes the local directories, browser, and release configuration required for
 * offline execution and contains no platform lease fields (OfflineConfig).
 */
export interface OfflineConfig {
    root: string;
    trust: TrustStore;
    secrets: SecretStore;
    releaseDirectory: string;
    browserExecutable: string;
    /**
     * The offline host selects the execution role and auxiliary module path from the complete release manifest, and the
     * signed bundle only selects a supported engine version and carries no executable path; a source development call
     * may omit it, and an installed entry must explicitly provide the verified configuration.
     */
    execution?: ExecutionPaths;
    /**
     * The current source host may explicitly borrow the factory's private brand capability, and connects to the Darwin
     * controlled backend only after real platform verification; an offline bundle, Job, and renderer cannot deserialize
     * this object, and a missing capability is not automatically opened for execution because of headless, a path, or a
     * system name.
     */
    darwinSource?: DarwinSourceCapability;
    deviceId: string;
    debug?: boolean;
    /**
     * The desktop host may explicitly select a visible browser while keeping headless execution by default; this field
     * only affects the current launch configuration and does not modify the signed business snapshot, and the host must
     * first prove that the installed browser has the selected display capability.
     */
    headless?: boolean;
    signal?: AbortSignal;
    browsers?: Browser[];
    retry?: boolean;
    /**
     * The trusted host must authorize the override of business page, API, and fixture addresses item by item, and
     * execution only modifies a copy of the environment while the original signed snapshot remains available for
     * verification.
     */
    overrides?: {
        baseURL?: string;
        apiBaseURL?: string;
        fixtureBaseURL?: string;
    };
    authorizeOverride?: (field: string, value: string) => boolean;
}
type Checked = Awaited<ReturnType<typeof reverifyInstalled>>;
const variantKey = (execution: ExecutionSnapshotV1) =>
    sha256(
        canonicalBytes([
            execution.caseVersionId,
            execution.suiteEntryIndex ?? 0,
            execution.roleKey,
            execution.browser,
            execution.datasetVersionId ?? null,
            execution.dataRow?.key ?? null,
        ]),
    );
const code = (error: unknown) =>
    error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message) ? error.message : "OFFLINE_EXECUTION_ERROR";
const aggregate = (outcomes: string[]): Outcome =>
    (["ERROR", "INCOMPLETE", "FAILED", "CANCELLED", "UNSTABLE", "SKIPPED", "PASSED"] as Outcome[]).find((o) =>
        outcomes.includes(o),
    ) ?? "INCOMPLETE";
function selectedSuite(checked: Checked): string | undefined {
    const selection = JSON.parse(requirePresent(checked.contents.get("selection.json")).toString()) as {
        suiteVersionId?: string;
    };
    return (
        selection.suiteVersionId ??
        (checked.dslOnly &&
        checked.snapshot.assets.some(
            (a) => a.versionId === checked.snapshot.validationTarget?.versionId && a.kind === "SUITE",
        )
            ? requirePresent(checked.snapshot.validationTarget).versionId
            : undefined)
    );
}
function compilationRoot(checked: Checked, caseVersionId: string): string {
    return selectedSuite(checked) ?? caseVersionId;
}
function bundleJson<T>(checked: Checked, path: string): T {
    const bytes = checked.contents.get(path);
    if (!bytes) throw new Error("BUNDLE_PROVENANCE_MISMATCH");
    return JSON.parse(bytes.toString()) as T;
}
function compilationSource(checked: Checked, caseVersionId: string): AssetSnapshotV1 {
    const path = checked.dslOnly
        ? "draft/source.json"
        : `provenance/${compilationRoot(checked, caseVersionId)}/source.json`;
    return bundleJson<AssetSnapshotV1>(checked, path);
}
function variants(checked: Checked, runId: string, config: OfflineConfig): ExecutionSnapshotV1[] {
    const source = checked.snapshot;
    const selection = JSON.parse(requirePresent(checked.contents.get("selection.json")).toString()) as {
        environmentVersionId: string;
        suiteVersionId?: string;
        caseVersionIds?: string[];
    };
    const environment = structuredClone(
        source.assets.find((a) => a.versionId === selection.environmentVersionId)?.document,
    ) as unknown as EnvironmentV1;
    if (!environment) throw new Error("BUNDLE_ENVIRONMENT_MISSING");
    for (const [field, value] of Object.entries(config.overrides ?? {})) {
        if (!["baseURL", "apiBaseURL", "fixtureBaseURL"].includes(field) || !config.authorizeOverride?.(field, value))
            throw new Error("ENVIRONMENT_OVERRIDE_UNAUTHORIZED");
        const url = new URL(value);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
            throw new Error("INVALID_ENVIRONMENT_OVERRIDE");
        (environment as unknown as Record<string, unknown>)[field] = value;
        if (!environment.allowedOrigins.includes(url.origin)) environment.allowedOrigins.push(url.origin);
    }
    const suiteId = selectedSuite(checked);
    const suite = suiteId ? source.assets.find((a) => a.versionId === suiteId) : undefined;
    type Entry = {
        versionId: string;
        roleKeys?: string[];
        browsers?: Browser[];
        datasetVersionId?: string;
    };
    const entries: Entry[] = suite
        ? (
              suite.document as unknown as {
                  cases: Entry[];
              }
          ).cases
        : (selection.caseVersionIds ?? source.entryCaseVersionIds).map((versionId) => ({
              versionId,
          }));
    const executions: ExecutionSnapshotV1[] = [];
    for (const [index, entry] of entries.entries()) {
        const asset = source.assets.find((a) => a.versionId === entry.versionId && a.kind === "CASE");
        if (!asset) throw new Error("BUNDLE_CASE_MISSING");
        const document = asset.document as unknown as {
            roleKey: string;
            datasetVersionId?: string;
            fixtureVersionId?: string;
        };
        const datasetId = entry.datasetVersionId ?? document.datasetVersionId;
        /**
         * An old signed bundle only interprets old-version data rows. A new static dataset must be frozen through
         * online admission, and a mismatched kind still reports a missing dataset.
         */
        const dataset = datasetId ? source.assets.find((candidate) => candidate.versionId === datasetId) : undefined;
        const datasetDocument = dataset?.kind === "DATASET" ? dataset.document : undefined;
        if (datasetId && !datasetDocument) throw new Error("BUNDLE_DATASET_MISSING");
        if (datasetDocument && datasetDocument.schemaVersion !== "1.0")
            throw new Error("OFFLINE_DATASET_VERSION_UNSUPPORTED");
        const rows = datasetDocument?.rows ?? [undefined];
        const original = compilationSource(checked, entry.versionId);
        for (const roleKey of entry.roleKeys ?? [document.roleKey])
            for (const browser of entry.browsers ?? config.browsers ?? ["chromium"])
                for (const dataRow of rows) {
                    const role = environment.roles.find((r) => r.roleKey === roleKey);
                    if (!role) throw new Error("ROLE_UNAVAILABLE");
                    const identities = [
                        role,
                        ...(document.fixtureVersionId && environment.fixtureIdentity
                            ? [environment.fixtureIdentity]
                            : []),
                    ];
                    if (document.fixtureVersionId && !environment.fixtureIdentity)
                        throw new Error("FIXTURE_IDENTITY_REQUIRED");
                    const caseExecutionId = randomUUID();
                    const execution: ExecutionSnapshotV1 = {
                        schemaVersion: "1.0",
                        workspaceId: source.workspaceId,
                        runId,
                        caseExecutionId,
                        caseVersionId: entry.versionId,
                        assetSourceHash: original.sourceHash,
                        environmentVersionId: selection.environmentVersionId,
                        environment,
                        roleKey,
                        browser,
                        variables: {},
                        secretVersions: identities.map((r) => ({
                            secretRef: r.secretRef,
                            versionId: r.secretVersionId,
                        })),
                        authAdapters: source.authAdapters ?? [],
                        namespace: "attempt_" + caseExecutionId.replaceAll("-", ""),
                        attemptNo: 1,
                        suiteEntryIndex: index,
                        ...(dataRow ? { dataRow, datasetVersionId: requirePresent(datasetId) } : {}),
                    };
                    if (validateSchema("ExecutionSnapshotV1", execution).length)
                        throw new Error("INVALID_EXECUTION_SNAPSHOT");
                    executions.push(execution);
                    if (executions.length > 1000) throw new Error("MATRIX_LIMIT");
                }
    }
    if (!executions.length) throw new Error("EMPTY_EXECUTION_MATRIX");
    return executions;
}
async function attempt(
    checked: Checked,
    execution: ExecutionSnapshotV1,
    attemptId: string,
    config: OfflineConfig,
    store: LocalStore,
    processes: ProcessSupervisor,
    ownership: Ownership,
): Promise<{
    result: OfflineAttemptV1;
    owner: Ownership;
}> {
    const source = config.darwinSource === undefined ? undefined : requireDarwinSource(config.darwinSource);
    let owner = ownership;
    const runId = execution.runId,
        work = join(config.root, "work", attemptId),
        artifacts: OfflineAttemptV1["artifacts"] = [];
    let diagnostics: OfflineAttemptV1["diagnostics"];
    let sequence = 0,
        caseResult: CaseResult | undefined,
        child: OwnedProcess | undefined,
        broker: AttemptBroker | undefined,
        tmp: string | undefined,
        stop: StopReceipt | undefined,
        failure: string | undefined,
        spawning = false;
    let monitor: ReturnType<typeof monitorStorage> | undefined;
    let brokerDirectory: Awaited<ReturnType<typeof createDarwinBrokerDirectory>> | undefined;
    let startIssued = false,
        stopOperation: Promise<StopReceipt> | undefined;
    let privateEndpoint: string | undefined,
        retainPrivateReports = false;
    const pendingDownloads: string[] = [];
    const privacyReporter = join(work, "node_modules/@veriq/runner-sdk/src/endpoint-json-reporter.js");
    let cancellationObserver: ReturnType<typeof setInterval> | undefined;
    const controller = new AbortController();
    /**
     * Darwin's first cancellation invokes and saves the single terminal operation immediately, and admission is
     * registered synchronously even when start has not yet returned a child; later polling, storage errors, and finally
     * share the same budget, and an ACK, short wait, or unassigned child is not used to infer that it has exited or has
     * no descendants.
     */
    const stopOnce = (why: string) => (stopOperation ??= processes.terminateAttempt(attemptId, why));
    const unspawned = async () => {
        if (spawning) return;
        if (source) {
            let records: ProcessRecords | undefined;
            try {
                records = await ProcessRecords.open(join(config.root, "processes"));
                if (records)
                    for (const suffix of ["process.json", "controlled.json", "drained.json"]) {
                        try {
                            await records.read(`${attemptId}.${suffix}`, 65536);
                            return;
                        } catch (error) {
                            if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
                        }
                    }
            } catch {
                return;
            } finally {
                await records?.close();
            }
        }
        return store.unspawnedStop(owner);
    };
    const stopRequest = (why: string) => {
        failure ??= why;
        controller.abort();
        if (source && startIssued) void stopOnce(failure).catch(() => {});
    };
    const abort = () => stopRequest("USER_CANCELLED");
    config.signal?.addEventListener("abort", abort, { once: true });
    if (config.signal?.aborted) abort();
    const append = (fact: Fact) => store.append(runId, executionEvent(attemptId, ++sequence, fact), owner);
    const resolver = new SecretResolver(config.secrets);
    const context = {
        issuerId: checked.manifest.issuerId,
        workspaceId: execution.workspaceId,
        secretVersions: execution.secretVersions,
    };
    const add = async (
        path: string,
        kind: NonNullable<OfflineAttemptV1["artifacts"][number]["kind"]>,
        name: string,
    ) => {
        const bytes = await readBoundedFile(path, 32 * 1024 * 1024);
        await mkdir(join(work, "evidence"), { recursive: true, mode: 0o700 });
        await writeFile(join(work, "evidence", name), bytes, {
            mode: 0o600,
            flag: "wx",
            flush: true,
        });
        const file = {
            path: name,
            sha256: sha256(bytes),
            sizeBytes: bytes.length,
            sensitivity: "CREDENTIAL_RESTRICTED" as const,
        };
        const artifactId = randomUUID();
        artifacts.push({ ...file, kind, artifactId });
        append({ type: "ARTIFACT_CREATED", payload: { artifactId, kind, file } });
    };
    try {
        append({
            type: "ATTEMPT_STARTED",
            payload: {
                engineVersion: checked.manifest.engineVersion,
                sourceHash: execution.assetSourceHash,
            },
        });
        if (controller.signal.aborted || store.cancelled(runId)) throw new Error("USER_CANCELLED");
        // Before launching the worker, try to resolve each frozen credential version one by one and abort immediately
        // on failure; the worker requests credentials separately through the private control channel.
        for (const pin of execution.secretVersions)
            await resolver.resolve({ ...context, secretRef: pin.secretRef, versionId: pin.versionId }, context);
        const release = await loadRelease(config.releaseDirectory, checked.manifest.engineVersion);
        if (source) source.native.openPrivateDirectory(work, true).close();
        else await mkdir(work, { recursive: true, mode: 0o700 });
        tmp = await mkdtemp(join(source?.temporaryDirectory ?? tmpdir(), "veriq-o-"));
        if (source) {
            source.native.openPrivateDirectory(tmp, false).close();
            brokerDirectory = await createDarwinBrokerDirectory();
        }
        const write = async (path: string, bytes: Uint8Array) => {
            await mkdir(dirname(join(work, path)), { recursive: true, mode: 0o700 });
            await writeFile(join(work, path), bytes, { mode: 0o600, flag: "wx" });
        };
        let readDataset: ReturnType<typeof signedLegacyDatasetReader> | undefined;
        if (checked.dslOnly) {
            for (const [path, bytes] of Object.entries(release.files)) await write(path, bytes);
            await write("source/asset-snapshot.json", requirePresent(checked.contents.get("draft/source.json")));
        } else {
            const compilation = compilationRoot(checked, execution.caseVersionId);
            const descriptor = bundleJson<CompiledAssetBundle>(checked, `provenance/${compilation}/descriptor.json`);
            const projected = bundleJson<AssetSnapshotV1 | ConnectedSourceSnapshotV2>(
                checked,
                `compiled/${compilation}/source/asset-snapshot.json`,
            );
            if (projected.schemaVersion === "2.0") {
                if (validateSchema("ConnectedSourceSnapshotV2", projected).length)
                    throw new Error("BUNDLE_PROVENANCE_MISMATCH");
                readDataset = signedLegacyDatasetReader(compilationSource(checked, execution.caseVersionId), projected);
            }
            await write("bundle.json", canonicalBytes(descriptor));
            for (const file of descriptor.files)
                await write(file.path, requirePresent(checked.contents.get(`compiled/${compilation}/${file.path}`)));
            for (const [path, bytes] of Object.entries(release.files)) {
                if (path === "engine/compiler.tgz") await write(path, bytes);
                else if (sha256(await readFile(join(work, path))) !== sha256(bytes))
                    throw new Error("UNAPPROVED_ENGINE_BYTES");
            }
        }
        await write("execution.json", canonicalBytes(execution));
        await write("release.json", canonicalBytes(release.entry));
        broker = new AttemptBroker(join(brokerDirectory?.path ?? tmp, "control.sock"), async (message) => {
            if (message.type === "status") return { cancelled: controller.signal.aborted || store.cancelled(runId) };
            if (message.type === "dataset" && readDataset) {
                if (controller.signal.aborted || store.cancelled(runId)) throw new Error("ATTEMPT_STOPPING");
                return readDataset(message);
            }
            if (message.type === "credential") {
                if (controller.signal.aborted || store.cancelled(runId)) throw new Error("ATTEMPT_STOPPING");
                return resolver.resolve(
                    {
                        ...(message.reference as {
                            workspaceId: string;
                            secretRef: string;
                            versionId: string;
                        }),
                        issuerId: checked.manifest.issuerId,
                    },
                    context,
                );
            }
            if (message.type === "event") {
                const event = message.event as SdkEvent;
                append(sdkFact(event));
                if (event.type === "CASE_FINISHED") caseResult = event.result;
                return {};
            }
            if (message.type === "restricted") {
                const evidence = message.evidence as {
                    kind: string;
                    path: string;
                    sensitivity: string;
                };
                if (
                    evidence.kind !== "DOWNLOAD" ||
                    evidence.sensitivity !== "CREDENTIAL_RESTRICTED" ||
                    !containedPath(source ? join(work, "downloads") : requirePresent(tmp), resolve(evidence.path))
                )
                    throw new Error("UNSAFE_EVIDENCE");
                if (source) pendingDownloads.push(evidence.path);
                else await add(evidence.path, "DOWNLOAD", `download-${artifacts.length}.bin`);
                return {};
            }
            throw new Error("INVALID_IPC_OPERATION");
        });
        await broker.open();
        const executionPaths = config.execution ?? developmentExecutionPaths();
        const invocation = {
            kind: "TEST",
            work,
            tmp,
            socket: broker.path,
            nonce: broker.nonce,
            downloads: join(source ? work : tmp, "downloads"),
            downloadLimit: 16 * 1024 * 1024,
            npmCli: executionPaths.npmCli,
            tsx: executionPaths.tsx,
            localDraftCompile: checked.dslOnly,
        };
        await mkdir(invocation.downloads, { mode: 0o700 });
        if (!source) await write("invocation.json", canonicalBytes(invocation));
        for (const file of ["provider.mjs", "compile-entry.mjs"])
            await copyFile(
                file === "provider.mjs" ? executionPaths.providerEntry : executionPaths.compileEntry,
                join(work, file),
            );
        const pw = {
            testDir: "./cases",
            testMatch: `${execution.caseVersionId}.test.ts`,
            workers: 1,
            retries: 0,
            reporter: [
                ["json", { outputFile: join(tmp, "playwright.json") }],
                ["junit", { outputFile: join(tmp, "junit.xml") }],
                ["html", { outputFolder: join(tmp, "html"), open: "never" }],
            ],
            outputDir: join(tmp, "test-results"),
            use: {
                headless: config.headless ?? true,
                browserName: execution.browser,
                locale: execution.environment.locale,
                timezoneId: execution.environment.timezone,
                serviceWorkers: "block",
                trace: "on",
                launchOptions: {
                    executablePath: config.browserExecutable,
                    args: ["--no-sandbox"],
                    downloadsPath: invocation.downloads,
                },
            },
        };
        if (!source) await write("playwright.config.mjs", Buffer.from(`export default ${JSON.stringify(pw)};`));
        if (controller.signal.aborted || store.cancelled(runId)) throw new Error("USER_CANCELLED");
        const environment = workerEnvironment(tmp, join(work, "provider.mjs"), config.headless ?? true, process.env, {
            runnerExecutable: executionPaths.runnerExecutable,
        });
        /**
         * Close the non-derived fast path before attempting to commit the launch intent, and even if the SQLite commit
         * throws, the old ALLOCATED in memory cannot continue to be used; only after successfully obtaining the new
         * generation state in full may the native supervisor be called to launch the process.
         */
        spawning = true;
        owner = store.spawning(runId, attemptId, owner);
        if (controller.signal.aborted || store.cancelled(runId)) throw new Error("USER_CANCELLED");
        startIssued = true;
        /**
         * Persistent cancellation is written by another SQLite connection, and the current AbortSignal is not notified.
         * Before native startup, read the cancellation state every 100 milliseconds. Also perform the first stop
         * operation while waiting for Chrome or READY, and a read failure also closes admission. Only after finally
         * clears the timer is the database closed.
         */
        if (source)
            cancellationObserver = setInterval(() => {
                if (controller.signal.aborted) return;
                try {
                    if (store.cancelled(runId)) stopRequest("USER_CANCELLED");
                } catch {
                    stopRequest("LOCAL_CANCELLATION_READ_FAILED");
                }
            }, 100);
        const starting = processes.start(
            attemptId,
            {
                executable: executionPaths.runnerExecutable,
                args: [executionPaths.workerEntry, join(work, "invocation.json")],
                cwd: work,
                env: environment,
            },
            source
                ? {
                      kind: "TEST",
                      ownerGeneration: owner.generation,
                      headless: config.headless ?? true,
                      downloadsPath: invocation.downloads,
                      prepare: (context) => {
                          if (controller.signal.aborted || store.cancelled(runId)) throw new Error("USER_CANCELLED");
                          if (!context.wsEndpoint) throw new Error("DARWIN_BROWSER_ENDPOINT_REQUIRED");
                          context.publish(
                              "invocation.json",
                              Buffer.from(canonicalBytes({ ...invocation, controlled: context.controlled })),
                          );
                          privateEndpoint = context.wsEndpoint;
                          const { launchOptions: _launchOptions, ...use } = pw.use;
                          context.publish(
                              "playwright.config.mjs",
                              Buffer.from(
                                  `export default ${JSON.stringify({
                                      ...pw,
                                      reporter: [
                                          ...pw.reporter,
                                          [
                                              privacyReporter,
                                              {
                                                  outputFile: join(requirePresent(tmp), "playwright.json"),
                                              },
                                          ],
                                      ],
                                      use: {
                                          ...use,
                                          connectOptions: { wsEndpoint: context.wsEndpoint },
                                      },
                                  })};`,
                              ),
                          );
                      },
                  }
                : undefined,
        );
        if ((controller.signal.aborted || store.cancelled(runId)) && source) stopRequest("USER_CANCELLED");
        child = await starting;
        if (controller.signal.aborted || store.cancelled(runId)) {
            stopRequest("USER_CANCELLED");
            throw new Error("USER_CANCELLED");
        }
        owner = store.running(runId, attemptId, owner);
        if (controller.signal.aborted || store.cancelled(runId)) {
            stopRequest("USER_CANCELLED");
            throw new Error("USER_CANCELLED");
        }
        monitor = monitorStorage(tmp, 64 * 1024 * 1024, async (why) => {
            stopRequest(why);
            await stopOnce(why);
        });
        child.send({ type: "START" });
        let exited = false;
        void child.exited.then(() => {
            exited = true;
        });
        while (!exited && !controller.signal.aborted && !store.cancelled(runId))
            await Promise.race([child.exited, delay(100)]);
        if (!exited) {
            stopRequest("USER_CANCELLED");
            if (!source) await Promise.race([child.exited, delay(1000)]);
        }
        stop = await stopOnce(failure ?? "COMPLETED");
        if (!stop.processStopped) throw new Error("PROCESS_STOP_UNCONFIRMED");
        /**
         * An independent disk gate from the online path: verify the final JSON after the real CLI stops but before any
         * add, hash, evidence event, or local report presentation; an error does not borrow the CLI's business exit
         * code or controlled stop scope, and the private raw directory is kept for diagnosis only when the confidential
         * finalization is uncertain.
         */
        if (source) {
            if (controller.signal.aborted || store.cancelled(runId)) throw new Error(failure ?? "USER_CANCELLED");
            try {
                source.native.openPrivateDirectory(tmp, false).close();
                if (!privateEndpoint) throw new Error("REPORT_PRIVACY_UNCONFIRMED");
                const gate = (await import(pathToFileURL(privacyReporter).href)) as {
                    verifyEndpointJsonFile?: (path: string, endpoints: readonly string[]) => Promise<void>;
                };
                if (typeof gate.verifyEndpointJsonFile !== "function") throw new Error("REPORT_PRIVACY_UNCONFIRMED");
                await gate.verifyEndpointJsonFile(join(tmp, "playwright.json"), [privateEndpoint]);
                source.native.openPrivateDirectory(tmp, false).close();
            } catch {
                retainPrivateReports = true;
                throw new Error("REPORT_PRIVACY_UNCONFIRMED");
            }
            for (const path of pendingDownloads) await add(path, "DOWNLOAD", `download-${artifacts.length}.bin`);
        }
        if (!caseResult) {
            try {
                const worker = JSON.parse(await readFile(join(work, "worker-result.json"), "utf8"));
                failure ??= worker.failureCode;
                diagnostics = worker.diagnostics;
            } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
            }
            failure ??= "MISSING_CASE_RESULT";
        }
        for (const [path, name, kind] of [
            ["junit.xml", "junit.xml", "JUNIT"],
            ["html/index.html", "report.html", "HTML"],
            ["screenshot.png", "screenshot.png", "SCREENSHOT"],
        ] as const) {
            try {
                await add(join(tmp, path), kind, name);
            } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
            }
        }
        const traces: string[] = [];
        async function visit(path: string): Promise<void> {
            for (const entry of await readdir(path, { withFileTypes: true })) {
                if (entry.isDirectory()) await visit(join(path, entry.name));
                else if (entry.name === "trace.zip") traces.push(join(path, entry.name));
            }
        }
        await visit(tmp);
        for (const path of traces) await add(path, "TRACE", `trace-${artifacts.length}.zip`);
        if (caseResult && !traces.length) failure ??= "REQUIRED_EVIDENCE_MISSING";
    } catch (error) {
        failure ??= code(error);
    } finally {
        clearInterval(cancellationObserver);
        monitor?.close();
        config.signal?.removeEventListener("abort", abort);
        stop ??= stopOperation
            ? await stopOperation
            : ((await unspawned()) ?? (await stopOnce(failure ?? "EXECUTION_ERROR")));
        try {
            await broker?.close();
        } finally {
            await brokerDirectory?.close();
        }
        owner = store.stopped(runId, stop, owner);
        if (stop.processStopped) {
            if (tmp && !retainPrivateReports) await rm(tmp, { recursive: true, force: true });
            await rm(join(work, "node_modules"), { recursive: true, force: true });
        }
    }
    if (!caseResult) {
        append({
            type: "CLEANUP_RESULT",
            payload: { cleanupStatus: spawning ? "PENDING" : "NOT_REQUIRED" },
        });
        append({
            type: "ATTEMPT_FINISHED",
            payload: {
                outcome: failure === "USER_CANCELLED" ? "CANCELLED" : "ERROR",
                cleanupStatus: spawning ? "PENDING" : "NOT_REQUIRED",
            },
        });
    }
    const outcome = failure
        ? failure === "USER_CANCELLED"
            ? "CANCELLED"
            : failure === "REQUIRED_EVIDENCE_MISSING"
              ? "INCOMPLETE"
              : "ERROR"
        : (caseResult?.outcome ?? "INCOMPLETE");
    return {
        owner,
        result: {
            attemptId,
            caseVersionId: execution.caseVersionId,
            attemptNo: execution.attemptNo,
            outcome,
            cleanupStatus: caseResult?.cleanupStatus ?? (spawning ? "PENDING" : "NOT_REQUIRED"),
            lastSequence: sequence,
            events: store.events(execution.workspaceId, runId, attemptId, 0, 10000),
            artifacts,
            execution,
            processStopped: stop.processStopped,
            ...(stop.processStopScope !== undefined ? { processStopScope: stop.processStopScope } : {}),
            retrySafety: caseResult?.retrySafety ?? "UNKNOWN",
            sourceKind: checked.dslOnly ? "DRAFT_DEBUG" : "PUBLISHED",
            variantKey: variantKey(execution),
            ...((failure ?? caseResult?.errorCode)
                ? { failureCode: requirePresent(failure ?? caseResult?.errorCode) }
                : {}),
            ...(diagnostics ? { diagnostics } : {}),
        },
    };
}
/**
 * The public function runOffline verifies the bundle and then executes offline cases in the local supervisor; the
 * result is written to LocalStore and no AgentClient is created throughout.
 */
export async function runOffline(
    bundle: Pick<VerifiedBundle, "directory">,
    config: OfflineConfig,
): Promise<OfflineResultV1> {
    if (config.darwinSource !== undefined) requireDarwinSource(config.darwinSource);
    if (config.headless !== undefined && typeof config.headless !== "boolean") throw new Error("INVALID_BROWSER_MODE");
    const checked = await reverifyInstalled(bundle.directory, {
        trust: config.trust,
        ...(config.debug !== undefined ? { debug: config.debug } : {}),
    });
    const choices = { browsers: config.browsers ?? ["chromium"] };
    if (validateSchema("OfflineExecutionChoicesV1", choices).length) throw new Error("INVALID_EXECUTION_CHOICES");
    const executionChoices = choices as NonNullable<OfflineResultV1["executionChoices"]>;
    const runId = randomUUID(),
        executions = variants(checked, runId, config),
        attempts: OfflineAttemptV1[] = [];
    const store = await LocalStore.open(config.root),
        processes = new ProcessSupervisor(
            join(config.root, "processes"),
            500,
            config.execution?.guardianExecutable,
            config.darwinSource,
        );
    const startedAt = new Date().toISOString();
    let attemptId = randomUUID();
    try {
        const initial = (execution: ExecutionSnapshotV1): OfflineResultV1 => {
            const pending: OfflineResultV1["attempts"] = [
                {
                    attemptId,
                    caseVersionId: execution.caseVersionId,
                    attemptNo: execution.attemptNo,
                    outcome: "INCOMPLETE",
                    cleanupStatus: "PENDING",
                    lastSequence: 0,
                    events: [],
                    artifacts: [],
                    execution,
                    variantKey: variantKey(execution),
                    processStopped: false,
                },
            ];
            // The checkpoint places finished attempts in their original order before pending items, so the storage
            // layer saves attempt history together when handing over execution ownership.
            pending.unshift(...attempts);
            return {
                schemaVersion: "1.0",
                workspaceId: checked.manifest.workspaceId,
                bundleId: checked.manifest.bundleId,
                localRunId: runId,
                deviceId: config.deviceId,
                source: "OFFLINE_IMPORT",
                trustStatus: "USER_REGISTERED",
                dirty: checked.debug || Object.keys(config.overrides ?? {}).length > 0,
                revocationStatus: "UNKNOWN",
                manifestSha256: sha256(checked.manifestRaw),
                startedAt,
                finishedAt: startedAt,
                outcome: "INCOMPLETE",
                executionChoices,
                actualEnvironment: requirePresent(executions[0]).environment,
                attempts: pending,
            };
        };
        let owner = store.reserve(
            checked.manifest.workspaceId,
            runId,
            attemptId,
            initial(requirePresent(executions[0])),
        );
        for (const execution of executions) {
            if (attempts.length) {
                attemptId = randomUUID();
                owner = store.nextAttempt(runId, attemptId, owner, initial(execution));
            }
            store.checkpoint(initial(execution), owner);
            const firstRun = await attempt(checked, execution, attemptId, config, store, processes, owner);
            owner = firstRun.owner;
            const first = firstRun.result;
            attempts.push(first);
            if (!first.processStopped || store.cancelled(runId) || config.signal?.aborted) break;
            if (
                config.retry &&
                ["FAILED", "ERROR"].includes(first.outcome) &&
                (await safeRetry(checked, first, config.root))
            ) {
                attemptId = randomUUID();
                const retriedExecution = {
                    ...execution,
                    attemptNo: 2,
                    namespace: "attempt_" + randomUUID().replaceAll("-", ""),
                };
                owner = store.nextAttempt(runId, attemptId, owner, initial(retriedExecution));
                const secondRun = await attempt(checked, retriedExecution, attemptId, config, store, processes, owner);
                owner = secondRun.owner;
                const second = secondRun.result;
                attempts.push(second);
                if (!second.processStopped) break;
            }
        }
        const caseOutcomes = executions.map((e) => {
            const rows = attempts.filter((a) => a.execution?.caseExecutionId === e.caseExecutionId);
            return rows.length === 2 && requirePresent(rows[1]).outcome === "PASSED"
                ? "UNSTABLE"
                : (rows.at(-1)?.outcome ?? "CANCELLED");
        });
        const result: OfflineResultV1 = {
            schemaVersion: "1.0",
            workspaceId: checked.manifest.workspaceId,
            bundleId: checked.manifest.bundleId,
            localRunId: runId,
            deviceId: config.deviceId,
            source: "OFFLINE_IMPORT",
            trustStatus: "USER_REGISTERED",
            dirty: checked.debug || Object.keys(config.overrides ?? {}).length > 0,
            revocationStatus: "UNKNOWN",
            manifestSha256: sha256(checked.manifestRaw),
            startedAt,
            finishedAt: new Date().toISOString(),
            outcome: aggregate(caseOutcomes),
            executionChoices,
            actualEnvironment: requirePresent(executions[0]).environment,
            attempts: attempts as OfflineResultV1["attempts"],
        };
        if (validateSchema("OfflineResultV1", result).length) throw new Error("INVALID_OFFLINE_RESULT");
        store.finish(result, owner);
        return result;
    } finally {
        store.close();
    }
}
/**
 * The public function recoverOffline is explicitly triggered by the native host to recover or cancel, isolating
 * capacity for unknown processes and never automatically releasing an undrained process
 * (recoverOffline/LOCAL_OWNERSHIP_CHANGED).
 */
export async function recoverOffline(
    root: string,
    options?: {
        execution?: ExecutionPaths;
        darwinSource?: DarwinSourceCapability;
    },
): Promise<StopReceipt | undefined> {
    if (options?.darwinSource !== undefined) requireDarwinSource(options.darwinSource);
    const store = await LocalStore.open(root);
    try {
        let owner: Ownership | undefined;
        for (let tries = 0; tries < 3 && !owner; tries++) {
            const observed = store.active();
            if (!observed) return;
            owner = store.claimRecovery(observed);
        }
        if (!owner) throw new Error("LOCAL_OWNERSHIP_CHANGED");
        const stop =
            store.unspawnedStop(owner) ??
            (await new ProcessSupervisor(
                join(root, "processes"),
                500,
                options?.execution?.guardianExecutable,
                options?.darwinSource,
            ).terminateAttempt(owner.attemptId, "LOCAL_RECOVERY"));
        owner = store.stopped(owner.runId, stop, owner);
        const result = store.result(owner.workspaceId, owner.runId);
        result.outcome = "INCOMPLETE";
        result.finishedAt = new Date().toISOString();
        for (const attempt of result.attempts) {
            if (attempt.attemptId !== owner.attemptId) continue;
            attempt.events = store.events(owner.workspaceId, owner.runId, attempt.attemptId, 0, 10000);
            attempt.lastSequence = attempt.events.length;
            attempt.processStopped = stop.processStopped;
            if (stop.processStopScope !== undefined) attempt.processStopScope = stop.processStopScope;
            else delete attempt.processStopScope;
            attempt.outcome = "INCOMPLETE";
            attempt.failureCode = "LOCAL_RECOVERY";
        }
        store.finish(result, owner);
        return stop;
    } finally {
        store.close();
    }
}
async function safeRetry(checked: Checked, attempt: OfflineAttemptV1, root: string): Promise<boolean> {
    const asset = checked.snapshot.assets.find((a) => a.versionId === attempt.caseVersionId);
    const fixture = (
        asset?.document as
            | {
                  fixtureVersionId?: string;
              }
            | undefined
    )?.fixtureVersionId;
    if (fixture && attempt.cleanupStatus === "SUCCEEDED") return true;
    if (attempt.retrySafety !== "READ_ONLY_OBSERVED") return false;
    try {
        const raw = await readBoundedFile(
            join(root, "work", attempt.attemptId, "metadata/expected-plans.json"),
            1024 * 1024,
        );
        const plan = (
            JSON.parse(raw.toString()) as {
                cases: {
                    caseVersionId: string;
                    hasPotentialWrites?: boolean;
                }[];
            }
        ).cases.find((p) => p.caseVersionId === attempt.caseVersionId);
        return plan?.hasPotentialWrites === false;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
    }
}

/**
 * The Darwin backend owns only this run's actually created BrowserServer and the outer original ChildProcess, and all
 * stop conclusions come from the same object's exit and the complete private sealed journal; the persistent intent
 * precedes any derivation, errors stickily preserve isolation, and recovery reading does not rebuild live handles, scan
 * PIDs, or publish an arbitrary-descendant drain guarantee.
 */
import { requirePresent } from "@veriq/contracts/required";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { chromium, type BrowserServer } from "playwright-core";
import type { DarwinPrivateDirectory, DarwinPrivateFile } from "../native/darwin.ts";
import type { Command, OwnedProcess, StopReceipt } from "./processes.ts";
import { ProcessRecords } from "./records.ts";
import {
    requireDarwinSource,
    type DarwinControlledLaunch,
    type DarwinLaunchContext,
    type DarwinSourceCapability,
    type DarwinSourceState,
} from "./darwin-source.ts";
import { validateBinding, LIMITS } from "./controlled-child-protocol.mjs";
import {
    isControlledProcessMember,
    validateControlledPair,
    verifyControlledJournals,
    type ControlledExitFact,
    type DarwinControlledProof,
    type DarwinProcessRecord,
} from "./darwin-proof.ts";

interface Observation {
    child: ChildProcess;
    exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
    fact?: ControlledExitFact;
}
interface Attempt {
    record: DarwinProcessRecord;
    starting?: Promise<OwnedProcess>;
    settled: boolean;
    closed: boolean;
    fault: boolean;
    proved: boolean;
    businessStarted: boolean;
    ready: boolean;
    journalsVerified: boolean;
    ack: Promise<void>;
    acknowledge(): void;
    outer?: Observation;
    chrome?: Observation;
    server?: BrowserServer;
    records?: DarwinPrivateDirectory;
    directories: DarwinPrivateDirectory[];
    commandFile?: DarwinPrivateFile;
    cliFile?: DarwinPrivateFile;
}

/**
 * The fixed identity, bounded output, and current IPC object jointly bound READY and the cancellation ACK, and errors
 * are
 * written only to the in-memory fault bit without copying untrusted content into journals; even if a real exit follows,
 * an observation error that has occurred is not overwritten by business success or a retry stop.
 */
function sameBinding(value: unknown, expected: DarwinProcessRecord["commandBinding"]): boolean {
    try {
        return JSON.stringify(validateBinding(value)) === JSON.stringify(expected);
    } catch {
        return false;
    }
}

/**
 * After each actual object is returned, exit and error are registered synchronously, and an existing exit field means
 * the
 * observation was missed rather than allowing re-registration; exited is completed only by this object's exit event,
 * and
 * neither error nor deadline can make it pretend to have ended.
 */
function observe(entry: Attempt, child: ChildProcess, browser: boolean): Observation {
    let finish!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const observation: Observation = {
        child,
        exited: new Promise((resolve) => {
            finish = resolve;
        }),
    };
    if (
        !Number.isSafeInteger(child.pid) ||
        requirePresent(child.pid) < 1 ||
        child.exitCode !== null ||
        child.signalCode !== null
    )
        entry.fault = true;
    child.on("error", () => {
        entry.fault = true;
    });
    child.once("exit", (code, signal) => {
        observation.fact = { pid: requirePresent(child.pid), code, signal, observed: true };
        if (browser ? !entry.record.browserStopAuthorized : !entry.ready) entry.fault = true;
        finish({ code, signal });
    });
    return observation;
}

/**
 * All asynchronous waits share the absolute deadline given by the caller, and multiple relative timeouts cannot be
 * chained
 * into a longer stop budget; a timeout only refuses the wait without changing the real exit fact, and the caller keeps
 * holding the object and performs conservative termination and isolation on the same stop path.
 */
async function before<T>(promise: Promise<T>, deadline: number): Promise<T> {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("DARWIN_CONTROLLED_TIMEOUT");
    let timer!: ReturnType<typeof setTimeout>;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("DARWIN_CONTROLLED_TIMEOUT")), remaining);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * The actual backend may have no source startup capability and only read committed history, while with capability it
 * must
 * consume the private-brand original object; the same instance keeps the terminal states of failed and successful
 * Attempts, forbidding reuse of an old intent or releasing unknown capacity as an object temporarily disappears.
 */
export class DarwinProcesses {
    private source?: DarwinSourceState;
    private attempts = new Map<string, Attempt>();
    private stopping = new Map<string, Promise<StopReceipt>>();
    /**
     * Construction only registers the optional private brand without creating files or querying processes, and an
     * instance
     * without source capability stays purely for historical observation; the installation role is still rejected by the
     * original B loader, and the caller cannot regain startup and signaling permission by restoring a persistent PID or
     * forging configuration.
     */
    constructor(
        private directory: string,
        capability?: DarwinSourceCapability,
    ) {
        if (capability !== undefined) this.source = requireDarwinSource(capability);
    }

    /**
     * Startup synchronously occupies the Attempt identity before the first await and closes duplicate admission, and
     * generation comes from the trusted host's existing fence; any subsequent persistence, browser, or preparation
     * failure
     * keeps the same unknown entry and does not return non-derivation under an exception name.
     */
    start(id: string, command: Command, launch?: DarwinControlledLaunch): Promise<OwnedProcess> {
        if (!this.source) throw new Error("UNSUPPORTED_PROCESS_PLATFORM");
        if (
            !launch ||
            !["TEST", "VALIDATE", "CLEANUP"].includes(launch.kind) ||
            !Number.isSafeInteger(launch.ownerGeneration) ||
            launch.ownerGeneration < 1 ||
            typeof launch.prepare !== "function"
        )
            throw new Error("DARWIN_CONTROLLED_LAUNCH_REQUIRED");
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id))
            throw new Error("INVALID_ATTEMPT_ID");
        if (
            command.executable !== this.source.nodeExecutable ||
            !Array.isArray(command.args) ||
            command.args.some((arg) => typeof arg !== "string")
        )
            throw new Error("DARWIN_SOURCE_COMMAND_REJECTED");
        if (launch.headless !== undefined && typeof launch.headless !== "boolean")
            throw new Error("INVALID_BROWSER_MODE");
        if (
            launch.downloadsPath !== undefined &&
            (typeof launch.downloadsPath !== "string" ||
                Buffer.byteLength(launch.downloadsPath) > 4096 ||
                launch.downloadsPath !== join(command.cwd, "downloads"))
        )
            throw new Error("DARWIN_DOWNLOAD_DIRECTORY_INVALID");
        if (this.attempts.has(id)) throw new Error("PROCESS_ALREADY_RUNNING");
        if (this.stopping.has(id)) throw new Error("DARWIN_ATTEMPT_STOPPING");
        const binding = Object.freeze(
            validateBinding({
                version: 1,
                attemptId: id,
                ownerGeneration: launch.ownerGeneration,
                nonce: randomBytes(32).toString("hex"),
                commandSlot: randomUUID(),
            }),
        );
        const cliBinding = Object.freeze(validateBinding({ ...binding, commandSlot: randomUUID() }));
        let acknowledge!: () => void;
        const entry: Attempt = {
            record: {
                version: 1,
                platform: "darwin",
                attemptId: id,
                uid: requirePresent(process.getuid)(),
                kind: launch.kind,
                ownerGeneration: binding.ownerGeneration,
                nonce: binding.nonce,
                commandBinding: binding,
                cliBinding,
                state: "SPAWNING",
                outerPlanned: true,
                browserPlanned: launch.kind === "TEST",
                cancellationAuthorized: false,
                browserStopAuthorized: false,
            },
            settled: false,
            closed: false,
            fault: false,
            proved: false,
            businessStarted: false,
            ready: false,
            journalsVerified: false,
            ack: new Promise((resolve) => {
                acknowledge = resolve;
            }),
            acknowledge: () => acknowledge(),
            directories: [],
        };
        this.attempts.set(id, entry);
        const actual = this.launch(entry, command, launch).finally(() => {
            entry.settled = true;
            if (entry.closed && entry.fault) {
                this.forceHeld(entry);
                this.deferCleanup(entry);
            }
        });
        entry.starting = before(actual, performance.now() + 30000).catch((error: unknown) => {
            const stoppedDuringStart = entry.closed;
            entry.fault = true;
            entry.closed = true;
            this.forceHeld(entry);
            this.deferCleanup(entry);
            if (
                !stoppedDuringStart &&
                error instanceof Error &&
                /^DARWIN_(?:WORKER_(?:READY|PROTOCOL)_|CONTROLLED_TIMEOUT)/.test(error.message)
            )
                throw error;
            throw new Error(stoppedDuringStart ? "DARWIN_ATTEMPT_STOPPING" : "DARWIN_CONTROLLED_START_FAILED");
        });
        return entry.starting;
    }

    /**
     * Atomic private publication uses the B directory already held by the parent and does not verify a string path and
     * then
     * reopen; both the formal process and proof are bounded to sixty-five thousand bytes, and publication or
     * parent-directory flush uncertainty is passed directly to the termination path, and the caller cannot
     * automatically
     * retry over an unknown result.
     */
    private save(entry: Attempt): void {
        requirePresent(entry.records).replace(
            `${entry.record.attemptId}.process.json`,
            `.${randomUUID()}.tmp`,
            Buffer.from(JSON.stringify(entry.record)),
            65536,
        );
    }
    private admitted(entry: Attempt): void {
        if (entry.closed || entry.fault) throw new Error("DARWIN_ATTEMPT_STOPPING");
    }

    /**
     * The exclusive empty member of the startup intent first reserves the name, and Chrome or outer derivation is
     * allowed
     * only after the complete SPAWNING is atomically written; an empty reservation, an intermediate journal directory,
     * and
     * an existing member all stay visibly unknown, and a previous Attempt is never deleted or overwritten to obtain a
     * new
     * execution opportunity.
     */
    private async launch(entry: Attempt, command: Command, launch: DarwinControlledLaunch): Promise<OwnedProcess> {
        const source = requirePresent(this.source),
            id = entry.record.attemptId;
        entry.records = source.native.openPrivateDirectory(this.directory, true);
        const previous = entry.records.entries(8192);
        if (
            previous.overflow ||
            previous.names.some((name) =>
                [`${id}.process.json`, `${id}.controlled.json`, `${id}.drained.json`].includes(name),
            )
        )
            throw new Error("PROCESS_JOURNAL_EXISTS");
        const reservation = entry.records.createExclusive(`${id}.process.json`);
        reservation.close();
        this.save(entry);
        this.admitted(entry);
        const existing = entry.records.entries(8192);
        if (
            existing.overflow ||
            existing.names.includes(`${id}.controlled.json`) ||
            existing.names.includes(`${id}.drained.json`)
        )
            throw new Error("PROCESS_PROOF_EXISTS");
        const journals = join(dirname(this.directory), "controlled-journals", id);
        const journalDirectory = source.native.openPrivateDirectory(journals, true);
        entry.directories.push(journalDirectory);
        entry.commandFile = journalDirectory.createExclusive("command.jsonl");
        entry.cliFile = journalDirectory.createExclusive("cli.jsonl");
        const work = source.native.openPrivateDirectory(command.cwd, false);
        entry.directories.push(work);
        if (launch.downloadsPath !== undefined)
            entry.directories.push(source.native.openPrivateDirectory(launch.downloadsPath, false));
        let wsEndpoint: string | undefined;
        if (entry.record.browserPlanned) {
            let browserRoot = journals;
            if (launch.protectedTemporaryName !== undefined) {
                if (!/^veriq-a-[a-zA-Z0-9]{6}$/.test(launch.protectedTemporaryName))
                    throw new Error("TASK_DIRECTORY_UNCONFIRMED");
                browserRoot = join(source.temporaryDirectory, launch.protectedTemporaryName);
                const privateRoot = source.native.openPrivateDirectory(browserRoot, false);
                entry.directories.push(privateRoot);
                if (!privateRoot.read(".veriq-owner", 36).equals(work.read(".veriq-owner", 36)))
                    throw new Error("TASK_DIRECTORY_UNCONFIRMED");
            }
            const home = join(browserRoot, "browser-home"),
                temporary = join(browserRoot, "browser-tmp");
            for (const path of [home, temporary])
                entry.directories.push(source.native.openPrivateDirectory(path, true));
            entry.server = await chromium.launchServer({
                executablePath: source.browserExecutable,
                host: "127.0.0.1",
                port: 0,
                chromiumSandbox: true,
                headless: launch.headless ?? true,
                ...(launch.protectedTemporaryName ? { artifactsDir: temporary } : {}),
                ...(launch.downloadsPath ? { downloadsPath: launch.downloadsPath } : {}),
                timeout: Math.min(30000, source.stopTimeoutMs),
                env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", HOME: home, TMPDIR: temporary },
            });
            entry.chrome = observe(entry, entry.server.process(), true);
            entry.record.chromePid = requirePresent(entry.chrome.child.pid);
            this.save(entry);
            this.admitted(entry);
            wsEndpoint = entry.server.wsEndpoint();
        }
        let preparing = true;
        const context: DarwinLaunchContext = Object.freeze({
            commandBinding: entry.record.commandBinding,
            cliBinding: entry.record.cliBinding,
            controlled: Object.freeze({
                commandBinding: entry.record.commandBinding,
                cliBinding: entry.record.cliBinding,
                commandJournalFd: 5 as const,
                cliJournalFd: 4 as const,
            }),
            ...(wsEndpoint ? { wsEndpoint } : {}),
            publish: (name: string, bytes: Buffer) => {
                this.admitted(entry);
                if (!preparing) throw new Error("DARWIN_WORK_PREPARATION_CLOSED");
                if (!["invocation.json", "playwright.config.mjs"].includes(name))
                    throw new Error("DARWIN_WORK_MEMBER_INVALID");
                if (!Buffer.isBuffer(bytes) || bytes.length > 65536) throw new Error("DARWIN_WORK_LIMIT");
                work.replace(name, `.${randomUUID()}.tmp`, bytes, 65536);
            },
        });
        try {
            await launch.prepare(context);
        } finally {
            preparing = false;
        }
        this.admitted(entry);
        const env = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", ...command.env };
        delete (env as NodeJS.ProcessEnv).VERIQ_CHILD_OBSERVER;
        const child = spawn(command.executable, command.args, {
            cwd: command.cwd,
            env,
            stdio: ["ignore", "ignore", "ignore", "ipc", entry.cliFile.fd, entry.commandFile.fd],
        });
        entry.outer = observe(entry, child, false);
        entry.record.outerPid = requirePresent(child.pid);
        let ready!: () => void, fail!: (error: Error) => void;
        const handshake = new Promise<void>((resolve, reject) => {
            ready = resolve;
            fail = reject;
        });
        void handshake.catch(() => {});
        child.on("message", (message: unknown) => {
            const value = message as { type?: unknown; binding?: unknown; pid?: unknown } | null;
            if (
                value?.type === "CONTROLLED_READY" &&
                !entry.ready &&
                value.pid === child.pid &&
                sameBinding(value.binding, entry.record.commandBinding)
            ) {
                entry.ready = true;
                ready();
            } else if (
                value?.type === "CANCEL_ACK" &&
                entry.record.cancellationAuthorized &&
                sameBinding(value.binding, entry.record.commandBinding)
            )
                entry.acknowledge();
            else {
                entry.fault = true;
                fail(new Error("DARWIN_WORKER_PROTOCOL_INVALID"));
            }
        });
        child.on("error", () => fail(new Error("DARWIN_WORKER_READY_FAILED")));
        child.once("exit", () => fail(new Error("DARWIN_WORKER_READY_FAILED")));
        this.save(entry);
        await before(handshake, performance.now() + Math.min(5000, source.stopTimeoutMs));
        this.admitted(entry);
        if (entry.outer.fact) throw new Error("DARWIN_WORKER_READY_FAILED");
        entry.record.state = "RUNNING";
        this.save(entry);
        return {
            pid: requirePresent(child.pid),
            child,
            exited: entry.outer.exited,
            firstLine: async () => {
                throw new Error("PROCESS_NO_OUTPUT");
            },
            send: (message) => {
                this.admitted(entry);
                if (
                    !message ||
                    typeof message !== "object" ||
                    Object.keys(message).length !== 1 ||
                    (message as { type?: unknown }).type !== "START" ||
                    entry.businessStarted
                )
                    throw new Error("INVALID_WORKER_COMMAND");
                entry.businessStarted = true;
                this.send(entry, { type: "START", binding: entry.record.commandBinding });
            },
        };
    }

    /**
     * IPC is sent only to the outer original object it keeps, and a send error stickily breaks this observation rather
     * than falling back to a bare PID; the START and CANCEL identities are both added fixed by the parent, and an
     * external
     * caller cannot open business admission already closed during stop through OwnedProcess.send.
     */
    private send(entry: Attempt, message: object): void {
        const child = entry.outer?.child;
        if (!child?.connected) {
            entry.fault = true;
            throw new Error("DARWIN_WORKER_DISCONNECTED");
        }
        child.send(message, (error) => {
            if (error) entry.fault = true;
        });
    }

    /**
     * The liveness query matches only the original object actually kept this run, and with no object it explicitly
     * rejects
     * rather than querying proc or sending zero to a PID; a single object that has exited only answers its own state
     * and
     * does not replace the whole controlled-set stop proof or capacity release below.
     */
    async isRunning(pid: number): Promise<boolean> {
        for (const entry of this.attempts.values())
            for (const held of [entry.outer, entry.chrome]) {
                if (held?.child.pid === pid) {
                    if (entry.fault && !held.fact) throw new Error("DARWIN_PROCESS_UNKNOWN");
                    return !held.fact;
                }
            }
        throw new Error("DARWIN_PROCESS_UNKNOWN");
    }

    /**
     * An unknown Attempt remains in the active isolation set even if its original object has exited, and is removed
     * from
     * capacity observation only after this instance completes a persistent positive proof; terminal entries are kept to
     * reject a restart of an old Attempt and do not restore a signalable object from historical state.
     */
    active(): string[] {
        return [...this.attempts].filter(([, entry]) => !entry.proved).map(([id]) => id);
    }

    /**
     * Stop deduplication and admission closure both happen before the promise is returned, and a startup still
     * preparing
     * or waiting for launchServer must then re-check the closed bit; all waits share the same absolute deadline, and a
     * repeated reason cannot re-grant authorization, extend the deadline, or overwrite an earlier observation fault.
     */
    terminateAttempt(id: string, reason: string, deadlineMonotonicMs?: number): Promise<StopReceipt> {
        const existing = this.stopping.get(id);
        if (existing) return existing;
        const entry = this.attempts.get(id);
        if (entry) entry.closed = true;
        /**
         * The caller deadline comes from the monotonic clock of the same Node process, and bad arguments and an
         * exhausted
         * budget both immediately close admission and conservatively terminate; the first promise is permanently bound
         * to
         * this Attempt and deadline, and a repeated stop cannot refresh the thirty-second budget or turn an already
         * observed unknown state into normal success.
         */
        const now = performance.now();
        const supplied =
            deadlineMonotonicMs === undefined
                ? Infinity
                : typeof deadlineMonotonicMs === "number" && Number.isFinite(deadlineMonotonicMs)
                  ? deadlineMonotonicMs
                  : now;
        const deadline = Math.min(now + (this.source?.stopTimeoutMs ?? 30000), supplied);
        if (entry && deadline <= now) {
            entry.fault = true;
            this.forceHeld(entry);
        }
        const operation = this.stop(id, entry, reason, deadline);
        this.stopping.set(id, operation);
        return operation;
    }

    /**
     * Historical confirmation reads only bounded formal private members and checks platform-specific pairing, and any
     * mixture of drained, missing, staging, over-limit, or corruption returns false; reading does not create
     * directories,
     * fix permissions, delete residue, or regain actual process ownership from a previously recorded PID.
     */
    async confirmStopped(id: string): Promise<boolean> {
        let records: ProcessRecords | undefined;
        let closeError: unknown;
        let outcome = false;
        try {
            if (this.attempts.get(id)?.fault) {
                outcome = false;
            } else if (!/^[a-f0-9-]{36}$/.test(id)) {
                outcome = false;
            } else {
                records = await ProcessRecords.open(this.directory);
                if (!records) {
                    outcome = false;
                } else {
                    const names = new Set(await records.names(8192));
                    if ([...names].some((name) => !isControlledProcessMember(name))) {
                        outcome = false;
                    } else if (
                        !names.has(`${id}.process.json`) ||
                        !names.has(`${id}.controlled.json`) ||
                        names.has(`${id}.drained.json`)
                    ) {
                        outcome = false;
                    } else {
                        outcome = validateControlledPair(
                            await records.read(`${id}.process.json`, 65536),
                            await records.read(`${id}.controlled.json`, 65536),
                            { attemptId: id, uid: requirePresent(process.getuid)() },
                        );
                    }
                }
            }
        } catch {
            outcome = false;
        } finally {
            try {
                await records?.close();
            } catch (error) {
                closeError = error;
            }
        }
        if (closeError !== undefined) return false;
        return outcome;
    }

    /**
     * After a deadline or management error, a best-effort termination uses only the still-kept original object and the
     * public BrowserServer.kill and does not restore the process tree or scan arbitrary descendants; the call does not
     * represent an actual exit, and all observers and file owners stay in the Attempt until the facts can be settled.
     */
    private forceHeld(entry: Attempt): void {
        if (entry.outer && !entry.outer.fact) entry.outer.child.kill("SIGKILL");
        if (entry.server && entry.chrome && !entry.chrome.fact)
            void entry.server.kill().catch(() => {
                entry.fault = true;
            });
    }

    /**
     * Closing a File happens only after the original writer has exited and the final snapshot has been read, and
     * directory
     * cleanup also closes only this run's owner without deleting evidence; if a late startup or writer is still
     * possible
     * on
     * the error path, these objects continue to be held, and the borrowed numeric descriptors cannot be closed early to
     * pass off capacity release.
     */
    private closeFiles(entry: Attempt): void {
        if (entry.outer && !entry.journalsVerified) throw new Error("DARWIN_JOURNAL_WRITER_UNKNOWN");
        entry.commandFile?.close();
        delete entry.commandFile;
        entry.cliFile?.close();
        delete entry.cliFile;
        for (const directory of entry.directories.splice(0)) directory.close();
    }

    /**
     * The exit of outer and Chrome cannot alone prove the writer of the borrowed CLI journal has exited, so when the
     * original outer exists but the C1 final closure has not been verified, all Files and directory anchors are kept;
     * the
     * current source slice has no ability to guess an orphan lifecycle, and a later real exit cannot automatically
     * bypass
     * this retention condition.
     */
    private deferCleanup(entry: Attempt): void {
        if (!entry.settled || (entry.outer && !entry.journalsVerified)) return;
        void Promise.all([entry.outer?.exited, entry.chrome?.exited]).then(() => {
            try {
                this.closeFiles(entry);
                entry.records?.close();
                delete entry.records;
            } catch {
                entry.fault = true;
            }
        });
    }

    /**
     * Stop first persistently cancels and then waits for the real outer and both seals, and an active Chrome close
     * likewise
     * saves authorization first and waits for the original object's exit; the proof is published before STOPPED, any
     * half
     * pairing left by an interruption still cannot recover a positive conclusion on restart, and the ACK is never
     * evidence
     * of exit or sealing.
     */
    private async stop(id: string, entry: Attempt | undefined, reason: string, deadline: number): Promise<StopReceipt> {
        const receipt = (stopped: boolean): StopReceipt => ({
            attemptId: id,
            processStopped: stopped,
            ...(stopped ? { processStopScope: "CONTROLLED_WORKER_BROWSER" as const } : {}),
            reason: stopped ? reason : "PROCESS_STOP_UNCONFIRMED",
            stoppedAt: new Date().toISOString(),
        });
        if (!entry || entry.proved) return receipt(await this.confirmStopped(id));
        let journals: DarwinControlledProof["journals"] | undefined;
        try {
            try {
                if (entry.starting) await before(entry.starting, deadline);
            } catch {
                entry.fault = true;
            }
            if (entry.outer && !entry.outer.fact) {
                entry.record.cancellationAuthorized = true;
                this.save(entry);
                this.send(entry, { type: "CANCEL", binding: entry.record.commandBinding });
                if (!entry.businessStarted) {
                    await before(entry.ack, deadline);
                    this.send(entry, { type: "START", binding: entry.record.commandBinding });
                }
                await before(entry.outer.exited, deadline);
            }
            if (entry.outer?.fact && entry.commandFile && entry.cliFile) {
                const commands = entry.commandFile.read(LIMITS.fileBytes),
                    cli = entry.cliFile.read(LIMITS.fileBytes);
                if (
                    !commands.equals(entry.commandFile.read(LIMITS.fileBytes)) ||
                    !cli.equals(entry.cliFile.read(LIMITS.fileBytes))
                )
                    throw new Error("DARWIN_JOURNAL_CHANGED");
                journals = verifyControlledJournals(entry.record, commands, cli);
                entry.journalsVerified = true;
            } else entry.fault = true;
        } catch {
            entry.fault = true;
        }
        try {
            if (entry.server && entry.chrome && !entry.chrome.fact) {
                entry.record.browserStopAuthorized = true;
                this.save(entry);
                await before(entry.server.close(), deadline);
                await before(entry.chrome.exited, deadline);
            }
        } catch {
            entry.fault = true;
        }
        if (
            entry.fault ||
            !entry.settled ||
            !entry.outer?.fact ||
            (entry.record.browserPlanned && !entry.chrome?.fact) ||
            !journals ||
            performance.now() >= deadline
        ) {
            entry.fault = true;
            this.forceHeld(entry);
            this.deferCleanup(entry);
            return receipt(false);
        }
        try {
            const { version, platform, attemptId, uid, kind, ownerGeneration, nonce, commandBinding, cliBinding } =
                entry.record;
            const proof: DarwinControlledProof = {
                version,
                platform,
                attemptId,
                uid,
                kind,
                ownerGeneration,
                nonce,
                commandBinding,
                cliBinding,
                state: "CONTROLLED_STOPPED",
                scope: "CONTROLLED_WORKER_BROWSER",
                outer: entry.outer.fact,
                chrome: entry.chrome?.fact ?? null,
                journals,
            };
            const final = { ...entry.record, state: "STOPPED" as const };
            if (!validateControlledPair(final, proof, { attemptId: id, uid }))
                throw new Error("CONTROLLED_PROOF_INVALID");
            this.closeFiles(entry);
            const reservation = requirePresent(entry.records).createExclusive(`${id}.controlled.json`);
            reservation.close();
            requirePresent(entry.records).replace(
                `${id}.controlled.json`,
                `.${randomUUID()}.tmp`,
                Buffer.from(JSON.stringify(proof)),
                65536,
            );
            if (performance.now() >= deadline) throw new Error("DARWIN_CONTROLLED_TIMEOUT");
            entry.record.state = "STOPPED";
            this.save(entry);
            entry.proved = true;
            requirePresent(entry.records).close();
            delete entry.records;
            return receipt(true);
        } catch {
            entry.fault = true;
            this.deferCleanup(entry);
            return receipt(false);
        }
    }
}

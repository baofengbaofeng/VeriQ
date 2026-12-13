/**
 * This file dispatches the Attempt supervisor by real platform: Linux keeps the child-reaping guardian and ECHILD
 * proof,
 * Windows uses an independent Job guardian, and Darwin allows controlled object ownership only through the private
 * source-host capability; each platform confirms a stop only after its corresponding trusted-scope proof holds.
 * An unknown process must be isolated from capacity.
 */

import { requirePresent } from "@veriq/contracts/required";
import { readFileSync, statSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { access, chmod, mkdir, readFile, rename, writeFile, open } from "node:fs/promises";
import { constants } from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Readable, Writable } from "node:stream";
import type { ProcessStopScope } from "@veriq/contracts";
import { ProcessRecords } from "./records.ts";
import { WindowsProcesses } from "./windows-processes.ts";
import type { DarwinControlledLaunch, DarwinSourceCapability } from "./darwin-source.ts";
import { DarwinProcesses } from "./darwin-processes.ts";
/**
 * The stop receipt records whether it is confirmed and the actually verified process scope separately, and a missing
 * scope stays undeclared; a new scope can only come from this run's platform proof or a persistent non-derived state,
 * and
 * reading an old receipt does not backfill or upgrade its guarantee.
 */
export interface StopReceipt {
    attemptId: string;
    processStopped: boolean;
    processStopScope?: ProcessStopScope;
    reason: string;
    stoppedAt: string;
}
interface Journal {
    uid: number;
    attemptId: string;
    nonce: string;
    pid?: number;
    startTime?: string;
    guardianPid?: number;
    guardianStartTime?: string;
    state: "SPAWNING" | "RUNNING" | "STOPPED";
}
/**
 * The public interface Command describes the business worker launch command with executable, arguments, work directory,
 * and environment variables, handed by the supervisor to the native guardian for launch.
 */
export interface Command {
    executable: string;
    args: string[];
    cwd: string;
    env?: Record<string, string>;
}
/**
 * The public interface OwnedProcess exposes the business worker's pid and IPC channel; exited waits for the exit code,
 * and firstLine/send are used for the protocol handshake.
 */
export interface OwnedProcess {
    /**
     * This exposes the real PID of the business worker, while the native guardian has a separate PID and process group;
     * the stop proof binds both together, and the caller must not mistake the guardian identity in the IPC child handle
     * for the business worker identity.
     */
    pid: number;
    exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
    firstLine(): Promise<string>;
    send(message: unknown): void;
    child: ChildProcess;
}
interface Proc {
    uid: number;
    pid: number;
    group: number;
    startTime: string;
    state: string;
}
function inspect(pid: number): Proc | undefined {
    try {
        const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
        const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
        return {
            uid: statSync(`/proc/${pid}`).uid,
            pid,
            state: requirePresent(fields[0]),
            group: Number(fields[2]),
            startTime: requirePresent(fields[19]),
        };
    } catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
        throw error;
    }
}
const launcher = fileURLToPath(
    new URL(
        process.platform === "win32" ? "../../build/Release/veriq_guardian.exe" : "../../build/veriq_runner",
        import.meta.url,
    ),
);
/**
 * The public class ProcessSupervisor handles the Attempt process lifecycle: it starts the native guardian and
 * interprets
 * the drain proof, and terminateAttempt isolates capacity when not drained.
 */
export class ProcessSupervisor {
    private live = new Map<string, OwnedProcess>();
    private stopping = new Map<string, Promise<StopReceipt>>();
    private windows: WindowsProcesses | undefined;
    private darwin: DarwinProcesses | undefined;
    /**
     * The installation host can only pass the guardian path verified by the complete inventory, and a development call
     * keeps the original directory by default; the fourth argument accepts only the private capability issued by a real
     * Darwin source host, and a missing capability still refuses to start, while Linux and Windows keep their
     * persistent
     * identity and original strong proof unchanged.
     */
    constructor(
        private directory: string,
        private graceMs = 500,
        private launcherPath = launcher,
        darwinSource?: DarwinSourceCapability,
    ) {
        if (process.platform === "win32") this.windows = new WindowsProcesses(directory, launcherPath);
        if (process.platform === "darwin") this.darwin = new DarwinProcesses(directory, darwinSource);
    }
    private path(id: string) {
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error("INVALID_ATTEMPT_ID");
        return join(this.directory, `${id}.process.json`);
    }
    private proofPath(id: string) {
        this.path(id);
        return join(this.directory, `${id}.drained.json`);
    }
    private async save(journal: Journal) {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await chmod(this.directory, 0o700);
        const path = this.path(journal.attemptId),
            temporary = `${path}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify(journal), {
            mode: 0o600,
            flag: "wx",
            flush: true,
        });
        await rename(temporary, path);
        const directory = await open(this.directory, "r");
        try {
            await directory.sync();
        } finally {
            await directory.close();
        }
    }
    /**
     * The public method start first selects the platform implementation and writes the process journal, then launches
     * the
     * trusted native guardian and waits for READY and worker identity validation; an unsupported platform and a
     * duplicate
     * Attempt both fail before business execution and cannot bypass the platform ownership protocol.
     */
    async start(id: string, command: Command, controlledLaunch?: DarwinControlledLaunch): Promise<OwnedProcess> {
        if (this.windows) return this.windows.start(id, command);
        if (this.darwin) return this.darwin.start(id, command, controlledLaunch);
        if (process.platform !== "linux") throw new Error("UNSUPPORTED_PROCESS_PLATFORM");
        if (this.live.has(id)) throw new Error("PROCESS_ALREADY_RUNNING");
        // Before startup, only check that the fixed guardian path handed in by the installation host is executable, and
        // a
        // business Job has no right to choose that program; when the built component is missing it fails directly, and
        // the release component identity cannot be changed by searching global tools or temporarily compiling.
        try {
            await access(this.launcherPath, constants.X_OK);
        } catch {
            throw new Error("NATIVE_LAUNCHER_REQUIRED");
        }
        try {
            await readFile(this.path(id));
            throw new Error("PROCESS_JOURNAL_EXISTS");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const journal: Journal = {
            uid: requirePresent(process.getuid)(),
            attemptId: id,
            nonce: randomUUID(),
            state: "SPAWNING",
        };
        await this.save(journal);
        const child = spawn(
            this.launcherPath,
            [this.proofPath(id), journal.nonce, String(this.graceMs), command.executable, ...command.args],
            {
                cwd: command.cwd,
                detached: true,
                stdio: ["ignore", "pipe", "pipe", "ipc", "pipe", "pipe"],
                env: {
                    PATH: "/usr/bin:/bin",
                    LANG: "C.UTF-8",
                    ...command.env,
                    VERIQ_PROCESS_NONCE: journal.nonce,
                },
            },
        );
        const descriptors: readonly (Readable | Writable | null | undefined)[] = child.stdio;
        const control = descriptors[5],
            status = descriptors[4];
        if (!(control instanceof Writable) || !(status instanceof Readable)) {
            child.kill("SIGTERM");
            throw new Error("INVALID_GUARDIAN_CHANNEL");
        }
        control.on("error", () => {});
        let resolveLine!: (line: string) => void, rejectLine!: (error: Error) => void;
        const line = new Promise<string>((resolve, reject) => {
            resolveLine = resolve;
            rejectLine = reject;
        });
        void line.catch(() => {});
        let output = "",
            bytes = 0;
        const overflow = () => {
            rejectLine(new Error("PROCESS_OUTPUT_LIMIT"));
            control.write("STOP\n");
        };
        requirePresent(child.stdout).on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 65536) {
                overflow();
                return;
            }
            output += chunk.toString();
            if (output.includes("\n")) {
                resolveLine(output.slice(0, output.indexOf("\n")));
                output = "";
            }
        });
        requirePresent(child.stderr).on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 65536) overflow();
        });
        let ready!: (pid: number) => void, failed!: (error: Error) => void;
        const started = new Promise<number>((resolve, reject) => {
            ready = resolve;
            failed = reject;
        });
        let exited!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
        const workerExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
            exited = resolve;
        });
        let statusBuffer = "",
            statusBytes = 0,
            sawReady = false,
            sawExit = false;
        status.on("data", (chunk: Buffer) => {
            statusBytes += chunk.length;
            if (statusBytes > 4096) {
                failed(new Error("INVALID_GUARDIAN_PROTOCOL"));
                control.write("STOP\n");
                return;
            }
            statusBuffer += chunk.toString();
            while (statusBuffer.includes("\n")) {
                const end = statusBuffer.indexOf("\n"),
                    record = statusBuffer.slice(0, end);
                statusBuffer = statusBuffer.slice(end + 1);
                try {
                    const value = JSON.parse(record);
                    if (
                        value.type === "READY" &&
                        !sawReady &&
                        Number.isSafeInteger(value.workerPid) &&
                        value.workerPid > 1
                    ) {
                        sawReady = true;
                        ready(value.workerPid);
                    } else if (
                        value.type === "EXIT" &&
                        sawReady &&
                        !sawExit &&
                        ((Number.isInteger(value.code) &&
                            value.code >= 0 &&
                            value.code <= 255 &&
                            value.signal === null) ||
                            (value.code === null &&
                                Number.isInteger(value.signal) &&
                                value.signal > 0 &&
                                value.signal < 128))
                    ) {
                        sawExit = true;
                        const signal =
                            value.signal === null
                                ? null
                                : (Object.entries(osConstants.signals).find(
                                      ([, number]) => number === value.signal,
                                  )?.[0] as NodeJS.Signals | undefined);
                        exited({ code: value.code, signal: signal ?? null });
                    } else throw new Error("INVALID_GUARDIAN_PROTOCOL");
                } catch {
                    failed(new Error("INVALID_GUARDIAN_PROTOCOL"));
                    control.write("STOP\n");
                }
            }
        });
        child.once("error", () => failed(new Error("NATIVE_LAUNCHER_FAILED")));
        child.once("exit", (_code, signal) => {
            failed(new Error("GUARDIAN_EXITED_BEFORE_READY"));
            rejectLine(new Error("PROCESS_NO_OUTPUT"));
            exited({ code: null, signal });
        });
        const startup = setTimeout(() => {
            failed(new Error("GUARDIAN_START_TIMEOUT"));
            control.end();
        }, 5000);
        try {
            journal.pid = await started;
            journal.guardianPid = requirePresent(child.pid);
            const worker = inspect(journal.pid),
                guardian = inspect(journal.guardianPid);
            if (!worker || !guardian || worker.uid !== journal.uid || guardian.uid !== journal.uid)
                throw new Error("PROCESS_IDENTITY_UNKNOWN");
            journal.startTime = worker.startTime;
            journal.guardianStartTime = guardian.startTime;
            journal.state = "RUNNING";
            await this.save(journal);
            const owned: OwnedProcess = {
                pid: journal.pid,
                child,
                exited: workerExit,
                firstLine: () => line,
                send: (message) => {
                    if (child.connected) child.send(message as import("node:child_process").Serializable);
                },
            };
            this.live.set(id, owned);
            // The native guardian holds the worker launch gate, and START is sent only after both the worker and
            // guardian
            // identities are persisted; even if the pending code is trusted Node, it must not start running before the
            // recovery journal is on disk.
            control.write("START\n");
            return owned;
        } catch (error) {
            control.end();
            throw error;
        } finally {
            clearTimeout(startup);
        }
    }
    /**
     * Liveness queries run by real platform: Linux keeps proc state reading, while Darwin accepts only the identity of
     * a
     * still-retained original object; when Darwin lacks the object it is explicitly unknown, and a numeric PID query, a
     * vanished process, or a single-object exit cannot serve as collective stop proof.
     */
    async isRunning(pid: number) {
        if (this.windows) return this.windows.isRunning(pid);
        if (this.darwin) return this.darwin.isRunning(pid);
        const proc = inspect(pid);
        return !!proc && !["Z", "X"].includes(proc.state);
    }
    /**
     * The public method active returns the identifiers of Attempts currently still registered as alive, for recovery
     * scanning and capacity accounting (active) (active).
     */
    active() {
        return this.windows ? this.windows.active() : this.darwin ? this.darwin.active() : [...this.live.keys()];
    }
    /**
     * The public method terminateAttempt stops the owned object by real platform and waits for proof; Darwin may accept
     * an absolute deadline in the current Node performance.now milliseconds and sticks the first call; Linux/Windows
     * keep
     * the original drain behavior and ignore this optional argument, and capacity stays isolated when actual proof is
     * missing.
     */
    terminateAttempt(id: string, reason: string, deadlineMonotonicMs?: number): Promise<StopReceipt> {
        if (this.windows) return this.windows.terminateAttempt(id, reason);
        if (this.darwin) return this.darwin.terminateAttempt(id, reason, deadlineMonotonicMs);
        const existing = this.stopping.get(id);
        if (existing) return existing;
        const operation = this.stop(id, reason).finally(() => this.stopping.delete(id));
        this.stopping.set(id, operation);
        return operation;
    }
    /**
     * Migration observation accepts only a persisted stop state, complete dual-process identity, and real drain proof,
     * and re-verifies that the guardian has actually exited; this interface sends no signal, saves no state, and
     * releases
     * no execution capacity, and a missing or unparseable private record only returns unconfirmed.
     */
    async confirmStopped(id: string): Promise<boolean> {
        if (this.windows) return this.windows.confirmStopped(id);
        if (this.darwin) return this.darwin.confirmStopped(id);
        let records: ProcessRecords | undefined;
        try {
            this.path(id);
            records = await ProcessRecords.open(this.directory);
            if (!records) return false;
            const journal = (await records.read(`${id}.process.json`, 2048)) as Journal;
            if (
                !journal ||
                journal.attemptId !== id ||
                journal.uid !== requirePresent(process.getuid)() ||
                journal.state !== "STOPPED" ||
                typeof journal.nonce !== "string" ||
                !/^[0-9a-f-]{36}$/.test(journal.nonce) ||
                !Number.isSafeInteger(journal.pid) ||
                requirePresent(journal.pid) <= 1 ||
                !Number.isSafeInteger(journal.guardianPid) ||
                requirePresent(journal.guardianPid) <= 1 ||
                typeof journal.startTime !== "string" ||
                !/^[0-9]+$/.test(journal.startTime) ||
                typeof journal.guardianStartTime !== "string" ||
                !/^[0-9]+$/.test(journal.guardianStartTime)
            )
                return false;
            return await this.provedStopped(journal);
        } catch {
            return false;
        } finally {
            await records?.close();
        }
    }
    private async hasProof(journal: Journal): Promise<boolean> {
        let records: ProcessRecords | undefined;
        try {
            records = await ProcessRecords.open(this.directory);
            if (!records) return false;
            const proof = (await records.read(`${journal.attemptId}.drained.json`, 2048)) as Record<string, unknown>;
            return (
                proof.version === 1 &&
                proof.state === "DRAINED" &&
                proof.nonce === journal.nonce &&
                proof.uid === journal.uid &&
                proof.guardianPid === journal.guardianPid &&
                proof.guardianStartTime === journal.guardianStartTime &&
                proof.workerPid === journal.pid &&
                proof.workerStartTime === journal.startTime
            );
        } catch {
            return false;
        } finally {
            await records?.close();
        }
    }
    private async provedStopped(journal: Journal): Promise<boolean> {
        if (!(await this.hasProof(journal))) return false;
        const guardian = inspect(requirePresent(journal.guardianPid));
        return !guardian || guardian.startTime !== journal.guardianStartTime || ["Z", "X"].includes(guardian.state);
    }
    private releaseHandles(id: string) {
        const owned = this.live.get(id);
        if (!owned) return;
        for (const stream of owned.child.stdio) stream?.destroy();
        if (owned.child.connected) owned.child.disconnect();
        owned.child.unref();
        this.live.delete(id);
    }
    private async stop(id: string, reason: string): Promise<StopReceipt> {
        /**
         * The scope is declared only along this run's real drain-success branch, and all identity, nonce, and native
         * proof
         * verification still completes below; a failure receipt does not backfill an all-descendant guarantee from the
         * root process disappearing, and a new explicit scope is generated only after the old proof is re-verified this
         * run.
         */
        const receipt = (processStopped: boolean, why = reason): StopReceipt => ({
            attemptId: id,
            processStopped,
            ...(processStopped ? { processStopScope: "FULL_DESCENDANT_TREE" as const } : {}),
            reason: why,
            stoppedAt: new Date().toISOString(),
        });
        let journal: Journal;
        try {
            journal = JSON.parse(await readFile(this.path(id), "utf8"));
        } catch {
            return receipt(false, "UNKNOWN_PROCESS");
        }
        if (
            journal.attemptId !== id ||
            !journal.nonce ||
            journal.uid !== requirePresent(process.getuid)() ||
            !journal.pid ||
            !journal.startTime ||
            !journal.guardianPid ||
            !journal.guardianStartTime
        )
            return receipt(false, "UNKNOWN_PROCESS");
        const confirmed = async (): Promise<StopReceipt | undefined> => {
            try {
                if (!(await this.provedStopped(journal))) return;
                journal.state = "STOPPED";
                await this.save(journal);
                this.releaseHandles(id);
                return receipt(true);
            } catch {
                return;
            }
        };
        const alreadyStopped = await confirmed();
        if (alreadyStopped) return alreadyStopped;
        try {
            const worker = inspect(journal.pid),
                guardian = inspect(journal.guardianPid);
            if (worker && (worker.uid !== journal.uid || worker.startTime !== journal.startTime))
                return receipt(false, "PROCESS_IDENTITY_CHANGED");
            if (!guardian || ["Z", "X"].includes(guardian.state)) {
                // The first proof-file observation may precede the guardian finishing its flush and exit, so the
                // original
                // handover window is observed again here; it must still match the complete drain proof and guardian
                // identity, and the whole tree cannot be claimed stopped just because the worker or guardian
                // disappeared
                // first.
                const drained = await confirmed();
                if (drained) return drained;
                // A best-effort stop of a known worker cannot prove the descendant tree without a guardian has drained,
                // so
                // even if that PID's exit was observed an uncertain receipt must be kept; later recovery can rely only
                // on
                // the trusted proof produced by the original guardian.
                if (worker && worker.group === journal.pid) process.kill(-worker.group, "SIGKILL");
                this.releaseHandles(id);
                return receipt(false, "CONTAINMENT_LOST");
            }
            if (guardian.uid !== journal.uid || guardian.startTime !== journal.guardianStartTime)
                return receipt(false, "PROCESS_IDENTITY_UNKNOWN");
            if (
                !readFileSync(`/proc/${guardian.pid}/environ`)
                    .toString()
                    .split("\0")
                    .includes(`VERIQ_PROCESS_NONCE=${journal.nonce}`)
            ) {
                const drained = await confirmed();
                if (drained) return drained;
                return receipt(false, "PROCESS_IDENTITY_UNKNOWN");
            }
            process.kill(guardian.pid, "SIGUSR1");
            const deadline = performance.now() + this.graceMs + 2000;
            while (performance.now() < deadline) {
                if (await this.provedStopped(journal)) {
                    journal.state = "STOPPED";
                    await this.save(journal);
                    this.releaseHandles(id);
                    return receipt(true);
                }
                const current = inspect(guardian.pid);
                if (!current || ["Z", "X"].includes(current.state)) break;
                if (current.uid !== journal.uid || current.startTime !== journal.guardianStartTime) break;
                await delay(20);
            }
            if (await this.provedStopped(journal)) {
                journal.state = "STOPPED";
                await this.save(journal);
                this.releaseHandles(id);
                return receipt(true);
            }
            this.releaseHandles(id);
            return receipt(false, "PROCESS_STOP_UNCONFIRMED");
        } catch {
            const drained = await confirmed();
            if (drained) return drained;
            this.releaseHandles(id);
            return receipt(false, "PROCESS_IDENTITY_UNKNOWN");
        }
    }
}

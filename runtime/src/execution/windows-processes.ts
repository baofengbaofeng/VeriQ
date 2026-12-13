/**
 * The Windows Attempt supervisor links the persistent identity journal to the native Job guardian's START gate,
 * handling
 * business output and trusted status in separate frames; stop accepts only a drain proof matching SID, nonce, and exact
 * creation time, and keeps isolation when the guardian disappears without proof.
 */
import { requirePresent } from "@veriq/contracts/required";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { windowsNative } from "../native/windows.ts";
import type { Command, OwnedProcess, StopReceipt } from "./processes.ts";

interface Journal {
    attemptId: string;
    nonce: string;
    sid: string;
    state: "SPAWNING" | "RUNNING" | "STOPPED";
    pid?: number;
    startTime?: string;
    guardianPid?: number;
    guardianStartTime?: string;
}
/**
 * The Windows implementation keeps the same bounded Attempt lifecycle interface as Linux and independently saves each
 * launch's Job identity and exit promise; recovery stop cannot depend on an in-memory mapping existing and must
 * re-check
 * the persistent journal and kernel object identity before issuing a request.
 */
export class WindowsProcesses {
    private live = new Map<string, OwnedProcess>();
    private stopping = new Map<string, Promise<StopReceipt>>();
    constructor(
        private directory: string,
        private launcher: string,
    ) {}
    private path(id: string, proof = false) {
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error("INVALID_ATTEMPT_ID");
        return join(this.directory, `${id}.${proof ? "drained" : "process"}.json`);
    }
    private async save(journal: Journal) {
        const native = windowsNative();
        native.privatePath(this.directory, true);
        this.path(journal.attemptId);
        native.replacePrivate(
            this.directory,
            `${journal.attemptId}.process.json`,
            `.${randomUUID()}.tmp`,
            JSON.stringify(journal),
        );
    }
    /**
     * Startup first creates the private journal, then suspends the guardian and assigns it to the Job; native START is
     * allowed only after the dual-process identity in READY matches the kernel query and the RUNNING journal is on
     * disk, so
     * cancellation or host death leaves no running but unregistered business process.
     */
    async start(id: string, command: Command): Promise<OwnedProcess> {
        const native = windowsNative();
        if (this.live.has(id)) throw new Error("PROCESS_ALREADY_RUNNING");
        try {
            native.readPrivateFile(this.path(id), 2048);
            throw new Error("PROCESS_JOURNAL_EXISTS");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const journal: Journal = {
            attemptId: id,
            nonce: randomUUID(),
            sid: native.sid,
            state: "SPAWNING",
        };
        await this.save(journal);
        const child = spawn(this.launcher, [this.path(id, true), journal.nonce, command.executable, ...command.args], {
            cwd: command.cwd,
            env: { ...command.env, VERIQ_WORKER_GATE_NONCE: journal.nonce },
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
        });
        child.stdin.on("error", () => {});
        const control = (type: string) => child.stdin.write(`${type} ${journal.nonce}\n`);
        let ready!: (value: Record<string, unknown>) => void, fail!: (error: Error) => void;
        const started = new Promise<Record<string, unknown>>((resolve, reject) => {
            ready = resolve;
            fail = reject;
        });
        let first!: (line: string) => void, failLine!: (error: Error) => void;
        const line = new Promise<string>((resolve, reject) => {
            first = resolve;
            failLine = reject;
        });
        void line.catch(() => {});
        let exit!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
            exit = resolve;
        });
        let buffered = Buffer.alloc(0),
            total = 0,
            output = Buffer.alloc(0),
            sawReady = false,
            sawExit = false;
        const invalid = () => {
            fail(new Error("INVALID_GUARDIAN_PROTOCOL"));
            failLine(new Error("INVALID_GUARDIAN_PROTOCOL"));
            control("STOP");
        };
        child.stdout.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > 140000) {
                invalid();
                return;
            }
            buffered = Buffer.concat([buffered, chunk]);
            while (buffered.includes(10)) {
                const end = buffered.indexOf(10),
                    frame = buffered.subarray(0, end);
                buffered = buffered.subarray(end + 1);
                try {
                    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame));
                    if (value.nonce !== journal.nonce) throw new Error("GUARDIAN_NONCE_MISMATCH");
                    if (value.type === "READY" && !sawReady) {
                        sawReady = true;
                        ready(value);
                    } else if (
                        value.type === "OUTPUT" &&
                        sawReady &&
                        !sawExit &&
                        typeof value.hex === "string" &&
                        /^(?:[0-9a-f]{2})+$/.test(value.hex)
                    ) {
                        output = Buffer.concat([output, Buffer.from(value.hex, "hex")]);
                        if (output.length > 65536) throw new Error("PROCESS_OUTPUT_LIMIT");
                        if (output.includes(10))
                            first(
                                new TextDecoder("utf-8", { fatal: true }).decode(
                                    output.subarray(0, output.indexOf(10)),
                                ),
                            );
                    } else if (
                        value.type === "EXIT" &&
                        sawReady &&
                        !sawExit &&
                        Number.isInteger(value.code) &&
                        value.code >= 0 &&
                        value.code <= 0xffffffff
                    ) {
                        sawExit = true;
                        exit({ code: value.code, signal: null });
                    } else throw new Error("INVALID_GUARDIAN_PROTOCOL");
                } catch {
                    invalid();
                }
            }
        });
        let errors = 0;
        child.stderr.on("data", (chunk: Buffer) => {
            errors += chunk.length;
            if (errors > 4096) invalid();
        });
        child.once("error", () => fail(new Error("NATIVE_LAUNCHER_FAILED")));
        child.once("exit", (_code, signal) => {
            fail(new Error("GUARDIAN_EXITED_BEFORE_READY"));
            failLine(new Error("PROCESS_NO_OUTPUT"));
            if (!sawExit) exit({ code: null, signal });
        });
        const timer = setTimeout(() => {
            fail(new Error("GUARDIAN_START_TIMEOUT"));
            child.stdin.end();
        }, 5000);
        try {
            const value = await started;
            if (
                !Number.isSafeInteger(value.workerPid) ||
                Number(value.workerPid) < 1 ||
                value.guardianPid !== child.pid ||
                value.sid !== native.sid
            )
                throw new Error("PROCESS_IDENTITY_UNKNOWN");
            const worker = native.identity(Number(value.workerPid)),
                guardian = native.identity(requirePresent(child.pid));
            if (
                !worker?.running ||
                !guardian?.running ||
                worker.sid !== native.sid ||
                guardian.sid !== native.sid ||
                worker.startTime !== value.workerStartTime ||
                guardian.startTime !== value.guardianStartTime
            )
                throw new Error("PROCESS_IDENTITY_UNKNOWN");
            Object.assign(journal, {
                pid: value.workerPid,
                startTime: worker.startTime,
                guardianPid: child.pid,
                guardianStartTime: guardian.startTime,
                state: "RUNNING",
            });
            await this.save(journal);
            const owned: OwnedProcess = {
                pid: Number(value.workerPid),
                child,
                exited,
                firstLine: () => line,
                send: (message) => {
                    if (!message || typeof message !== "object" || (message as { type?: unknown }).type !== "START")
                        throw new Error("INVALID_WORKER_COMMAND");
                    control("BUSINESS_START");
                },
            };
            this.live.set(id, owned);
            control("START");
            return owned;
        } catch (error) {
            child.stdin.end();
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }
    /**
     * The query returns only the running state of this run's real kernel process handle, and access denied or
     * unreadable
     * identity throws rather than being treated as stopped; the business stop proof must still go through the complete
     * Job
     * receipt flow, and a single absent PID cannot be equated with descendant drain.
     */
    async isRunning(pid: number) {
        return windowsNative().identity(pid)?.running ?? false;
    }
    /**
     * The in-memory active Attempt is only for host status display and duplicate-launch protection, and recovery still
     * follows the disk journal; releasing the connection does not delete an unknown journal or convert isolated
     * capacity
     * into available execution quota.
     */
    active() {
        return [...this.live.keys()];
    }
    /**
     * Concurrent stop requests for the same Attempt share one bounded operation, and any identity or proof check
     * failure
     * returns a negative receipt; only a guardian proof confirming the root process was signaled and the Job is empty
     * can
     * turn the persistent state to STOPPED and release host handles.
     */
    terminateAttempt(id: string, reason: string): Promise<StopReceipt> {
        const existing = this.stopping.get(id);
        if (existing) return existing;
        const operation = this.stop(id, reason).finally(() => this.stopping.delete(id));
        this.stopping.set(id, operation);
        return operation;
    }
    /**
     * Credential migration only observes the existing stop journal and a native drain proof matching SID, nonce, and
     * dual-process creation time, and sends no stop event to the guardian; any private read or identity check failure
     * stays
     * unconfirmed, and neither a missing PID nor a manual STOPPED text can grant passage.
     */
    async confirmStopped(id: string): Promise<boolean> {
        try {
            const native = windowsNative();
            const journal = JSON.parse(native.readPrivateFile(this.path(id), 2048).toString("utf8")) as Journal;
            if (
                !journal ||
                journal.attemptId !== id ||
                journal.sid !== native.sid ||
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
            return await this.proof(journal);
        } catch {
            return false;
        }
    }
    private release(id: string) {
        const child = this.live.get(id)?.child;
        for (const stream of child?.stdio ?? []) stream?.destroy();
        child?.unref();
        this.live.delete(id);
    }
    private async proof(journal: Journal) {
        try {
            const path = this.path(journal.attemptId, true);
            const proof = JSON.parse(windowsNative().readPrivateFile(path, 2048).toString("utf8"));
            const guardian = windowsNative().identity(requirePresent(journal.guardianPid));
            return (
                proof.version === 1 &&
                proof.state === "DRAINED" &&
                proof.nonce === journal.nonce &&
                proof.sid === journal.sid &&
                proof.workerPid === journal.pid &&
                proof.workerStartTime === journal.startTime &&
                proof.guardianPid === journal.guardianPid &&
                proof.guardianStartTime === journal.guardianStartTime &&
                (!guardian?.running || guardian.startTime !== journal.guardianStartTime)
            );
        } catch {
            return false;
        }
    }
    private async stop(id: string, reason: string): Promise<StopReceipt> {
        /**
         * The scope is declared only along this run's real drain-success branch, and all identity, nonce, and native
         * proof
         * verification still completes below; a failure receipt does not backfill an all-descendant guarantee from the
         * root
         * process disappearing, and a new explicit scope is generated only after the old proof is re-verified this run.
         */
        const receipt = (processStopped: boolean, why = reason): StopReceipt => ({
            attemptId: id,
            processStopped,
            ...(processStopped ? { processStopScope: "FULL_DESCENDANT_TREE" as const } : {}),
            reason: why,
            stoppedAt: new Date().toISOString(),
        });
        const native = windowsNative();
        let journal: Journal;
        try {
            journal = JSON.parse(native.readPrivateFile(this.path(id), 2048).toString("utf8"));
        } catch {
            return receipt(false, "UNKNOWN_PROCESS");
        }
        if (
            journal.attemptId !== id ||
            journal.sid !== native.sid ||
            !journal.nonce ||
            !journal.pid ||
            !journal.startTime ||
            !journal.guardianPid ||
            !journal.guardianStartTime
        )
            return receipt(false, "UNKNOWN_PROCESS");
        const confirmed = async () => {
            if (!(await this.proof(journal))) return false;
            journal.state = "STOPPED";
            await this.save(journal);
            this.release(id);
            return true;
        };
        try {
            if (await confirmed()) return receipt(true);
            const guardian = native.identity(journal.guardianPid);
            if (!guardian?.running) return receipt(false, "CONTAINMENT_LOST");
            if (guardian.sid !== journal.sid || guardian.startTime !== journal.guardianStartTime)
                return receipt(false, "PROCESS_IDENTITY_CHANGED");
            /**
             * The real guardian identity in the journal cannot replace worker identity verification, and both must
             * belong to
             * the current user and match the exact creation time; the native layer also opens the binding event with
             * the
             * two
             * simultaneously held handles and the same nonce, preventing independent real fields from being
             * concatenated
             * across Attempts.
             */
            const worker = native.identity(journal.pid);
            if (!worker || worker.sid !== journal.sid || worker.startTime !== journal.startTime)
                return receipt(false, "PROCESS_IDENTITY_CHANGED");
            native.signalStop(
                journal.nonce,
                journal.guardianPid,
                journal.guardianStartTime,
                journal.pid,
                journal.startTime,
            );
            const deadline = performance.now() + 3500;
            while (performance.now() < deadline) {
                if (await confirmed()) return receipt(true);
                await delay(20);
            }
            /**
             * Neither the stop request nor the wait deadline can replace the drain proof, and even if a previous check
             * passed, the existing guardian connection and occupation state are kept; a later query may accept a late
             * real
             * proof, and closing the input stream cannot create a new termination side effect to mask the unknown
             * state.
             */
            return receipt(false, "PROCESS_STOP_UNCONFIRMED");
        } catch {
            /**
             * A failure to query identity or open the stop event does not grant permission to close the active
             * guardian's
             * stdin, because the pipe EOF itself terminates the whole Job; the host connection and isolation journal
             * are
             * kept, awaiting an explicit stop and drain proof after real ownership recovery.
             */
            return receipt(false, "PROCESS_IDENTITY_UNKNOWN");
        }
    }
}

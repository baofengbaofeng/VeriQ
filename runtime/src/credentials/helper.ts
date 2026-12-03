/**
 * The vault host backend executes only the fixed platform helper granted by the complete release inventory, isolating a
 * system library that may wait indefinitely with a single bounded private input/output exchange; cancellation must wait
 * for its own process to actually exit, and an unknown mutation result is not passed off as a rollback or automatic
 * selection of plaintext fallback.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { verifiedVaultHelper, type RuntimeDistribution } from "../distribution/runtime.ts";
import type { VaultKeyBackend, VaultKeyScope, VaultMutationResult, VaultBackendFailure } from "./backend.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ownedHelpers = new Map<string, { child?: ReturnType<typeof spawn> }>();
type Operation = "probe" | "get" | "set" | "delete";
type ReadResult = { status: "ok"; key: Buffer } | VaultBackendFailure;
type ProbeResult = { status: "ready" } | VaultBackendFailure;
type Result = ReadResult | ProbeResult | VaultMutationResult;

/**
 * The self-owned helper process observation records only the actual PID, exit code, signal, and stop reason, and
 * contains no protocol payload or raw stderr; when exit is unconfirmed that fact must be kept, and a requested
 * termination cannot be treated as resource release or proof that the business work process stopped.
 */
export type VaultHelperObservation = {
    pid: number | undefined;
    code: number | null;
    signal: NodeJS.Signals | null;
    exitConfirmed: boolean;
    reason: "complete" | "spawn" | "protocol" | "timeout" | "cancelled" | "exit";
};

/**
 * The helper inherits only the environment required by the real user session, and all dynamic loading, Node injection,
 * and arbitrary module search configuration are not passed through; the system command search path is fixed and the
 * program starts through an absolute inventory path, so a profile and business environment cannot replace the executor
 * or dependency libraries.
 */
function environment(): NodeJS.ProcessEnv {
    if (process.platform === "win32") {
        const systemRoot = process.env.SystemRoot;
        if (!systemRoot || systemRoot.length > 4096 || systemRoot.includes("\0"))
            throw new Error("VAULT_SYSTEM_ENVIRONMENT_INVALID");
        return { SystemRoot: systemRoot, WINDIR: systemRoot };
    }
    const env: NodeJS.ProcessEnv = {
        PATH: "/usr/bin:/bin",
        ...(process.platform === "linux" ? { GIO_USE_VFS: "local" } : {}),
    };
    const names = [
        "HOME",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        ...(process.platform === "linux"
            ? ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME"]
            : []),
    ];
    for (const name of names) {
        const value = process.env[name];
        if (value !== undefined && value.length <= 4096 && !value.includes("\0")) env[name] = value;
    }
    return env;
}

function validScope(scope: VaultKeyScope) {
    return (
        scope &&
        typeof scope === "object" &&
        Object.keys(scope).length === 2 &&
        Object.hasOwn(scope, "profileId") &&
        Object.hasOwn(scope, "keyVersion") &&
        typeof scope.profileId === "string" &&
        UUID.test(scope.profileId) &&
        typeof scope.keyVersion === "string" &&
        UUID.test(scope.keyVersion)
    );
}

function response(bytes: Buffer, operation: Operation): Result | undefined {
    const text = bytes.toString("ascii");
    if (!bytes.equals(Buffer.from(text, "ascii"))) return;
    if (/^V1 (missing|locked|unavailable|failed)\n$/.test(text))
        return { status: text.slice(3, -1) as VaultBackendFailure["status"] };
    if (operation === "probe" && text === "V1 ready\n") return { status: "ready" };
    if ((operation === "set" || operation === "delete") && text === "V1 ok\n") return { status: "ok" };
    if ((operation === "set" || operation === "delete") && text === "V1 mutation-unconfirmed\n")
        return { status: "mutation-unconfirmed" };
    if (operation === "get" && /^V1 ok [A-Za-z0-9_-]{43}\n$/.test(text)) {
        const encoded = text.slice(6, -1),
            key = Buffer.from(encoded, "base64url");
        if (key.length === 32 && key.toString("base64url") === encoded) return { status: "ok", key };
    }
}

/**
 * The bounded backend hands each operation to an independently owned helper process, with a default of five seconds and
 * an internal test deadline of only fifty to five thousand milliseconds; the observation callback receives only
 * non-secret lifecycle facts and offers no authorization entry for an arbitrary program path, system attribute, or
 * general command.
 */
export class VaultHelperBackend implements VaultKeyBackend {
    private readonly executable: string;
    private readonly timeoutMs: number;
    constructor(
        private readonly distribution: RuntimeDistribution,
        private readonly options: {
            timeoutMs?: number;
            observe?: (value: VaultHelperObservation) => void;
        } = {},
    ) {
        if (!["linux", "win32", "darwin"].includes(process.platform)) throw new Error("VAULT_PLATFORM_UNSUPPORTED");
        this.executable = verifiedVaultHelper(distribution);
        this.timeoutMs = options.timeoutMs ?? 5000;
        if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 50 || this.timeoutMs > 5000)
            throw new Error("VAULT_DEADLINE_INVALID");
    }

    /**
     * Reads accept only the exact profile and key version and return an independent byte buffer, while missing, locked,
     * and service failures keep the backend's original classification; cancellation or invalid input does not create a
     * new key, and no operation obtains an executable program path or secret command argument from the profile
     * configuration.
     */
    async get(scope: VaultKeyScope, signal: AbortSignal): Promise<ReadResult> {
        if (!validScope(scope)) return { status: "failed" };
        return (await this.run("get", `V1 get ${scope.profileId} ${scope.keyVersion}\n`, signal)) as ReadResult;
    }

    /**
     * Writes pass only thirty-two bytes of random material and do not modify the caller's buffer, and a conflict on an
     * already used version is rejected explicitly by the helper; an abnormal exit or cancellation after the request is
     * sent must keep the uncertain-commit state rather than automatically retry or assume the old value has been
     * restored.
     */
    async set(scope: VaultKeyScope, key: Buffer, signal: AbortSignal): Promise<VaultMutationResult> {
        if (!validScope(scope) || !Buffer.isBuffer(key) || key.length !== 32) return { status: "failed" };
        return (await this.run(
            "set",
            `V1 set ${scope.profileId} ${scope.keyVersion} ${key.toString("base64url")}\n`,
            signal,
        )) as VaultMutationResult;
    }

    /**
     * Deletion targets only the specified profile and key version under the same product namespace and provides no
     * interface to clear a set or perform a generic lookup by attribute; the caller must still hold profile ownership
     * and maintain a recovery journal to be sure the deletion does not break other ciphertext still referencing this
     * version.
     */
    async delete(scope: VaultKeyScope, signal: AbortSignal): Promise<VaultMutationResult> {
        if (!validScope(scope)) return { status: "failed" };
        return (await this.run(
            "delete",
            `V1 delete ${scope.profileId} ${scope.keyVersion}\n`,
            signal,
        )) as VaultMutationResult;
    }

    /**
     * The availability probe is decided by the real system service of the corresponding platform and reads no business
     * payload, and a ready result is not equivalent to cross-restart persistence acceptance; Linux collection locking
     * and Windows no-logon-session each keep their actual classification, opening no prompt, not auto-unlocking, and
     * not changing the desktop default backend.
     */
    async probe(signal: AbortSignal): Promise<ProbeResult> {
        return (await this.run("probe", "V1 probe\n", signal)) as ProbeResult;
    }

    /**
     * After writing the single frame of control input, it stays open until the actual exit, preventing the EOF death
     * monitor from killing a normal request; a deadline, cancellation, or out-of-bounds output only terminates this
     * real child and additionally waits at most one second, and an observation of unconfirmed exit is retained rather
     * than falsely reporting cleanup success.
     */
    private async run(operation: Operation, frame: string, signal: AbortSignal): Promise<Result> {
        if (!(signal instanceof AbortSignal) || signal.aborted || ownedHelpers.has(this.executable))
            return { status: "failed" };
        const ownership: { child?: ReturnType<typeof spawn> } = {};
        ownedHelpers.set(this.executable, ownership);
        return new Promise<Result>((resolve) => {
            let child: ChildProcessWithoutNullStreams;
            try {
                child = spawn(this.executable, [], {
                    cwd: this.distribution.root,
                    windowsHide: true,
                    env: environment(),
                    stdio: ["pipe", "pipe", "pipe"],
                });
                ownership.child = child;
            } catch {
                ownedHelpers.delete(this.executable);
                resolve({ status: "failed" });
                return;
            }
            const input = child.stdin,
                stdout = child.stdout,
                stderr = child.stderr;
            let sent = false,
                finished = false,
                exitConfirmed = false;
            let reason: VaultHelperObservation["reason"] = "complete";
            let code: number | null = null,
                exitSignal: NodeJS.Signals | null = null;
            let output = Buffer.alloc(0),
                stderrBytes = 0;
            let stopTimer: NodeJS.Timeout | undefined;
            const uncertain = (): Result => ({
                status: sent && (operation === "set" || operation === "delete") ? "mutation-unconfirmed" : "failed",
            });
            const done = (result: Result) => {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                clearTimeout(stopTimer);
                signal.removeEventListener("abort", abort);
                input.destroy();
                stdout.destroy();
                stderr.destroy();
                if (!exitConfirmed) child.unref();
                try {
                    this.options.observe?.({
                        pid: child.pid,
                        code,
                        signal: exitSignal,
                        exitConfirmed,
                        reason,
                    });
                } catch {
                    /*
                     * The lifecycle observer receives only non-secret process facts, and its own exception cannot be
                     * forwarded as a system library error or change an already confirmed exit status, nor disguise a
                     * committed or uncertain write as a rollback; therefore the original operation result is kept here
                     * and the request is not replayed.
                     */
                }
                resolve(result);
            };
            const stop = (why: VaultHelperObservation["reason"]) => {
                if (finished || stopTimer) return;
                reason = why;
                input.destroy();
                child.kill("SIGKILL");
                stopTimer = setTimeout(() => done(uncertain()), 1000);
            };
            const abort = () => stop("cancelled");
            const timer = setTimeout(() => stop("timeout"), this.timeoutMs);
            signal.addEventListener("abort", abort, { once: true });
            child.once("spawn", () => {
                if (signal.aborted || reason !== "complete") {
                    stop("cancelled");
                    return;
                }
                sent = true;
                input.write(frame, (error) => {
                    if (error) stop("protocol");
                });
            });
            input.on("error", () => stop("protocol"));
            child.once("error", () => {
                reason = "spawn";
            });
            stdout.on("data", (bytes: Buffer) => {
                if (output.length + bytes.length > 512) stop("protocol");
                else output = Buffer.concat([output, bytes]);
            });
            stderr.on("data", (bytes: Buffer) => {
                stderrBytes += bytes.length;
                if (stderrBytes > 4096) stop("protocol");
            });
            child.once("exit", (value, valueSignal) => {
                exitConfirmed = true;
                code = value;
                exitSignal = valueSignal;
            });
            child.once("close", () => {
                /**
                 * Shared ownership is released only on an actual exit or an explicit failure to create the process, and
                 * a timeout return still keeps the handle and blocking state; a late exit fact may clear the block but
                 * does not rerun a mutation that already returned an uncertain result or trigger a replacement child
                 * process.
                 */
                if ((exitConfirmed || child.pid === undefined) && ownedHelpers.get(this.executable) === ownership)
                    ownedHelpers.delete(this.executable);
                if (finished) {
                    try {
                        this.options.observe?.({
                            pid: child.pid,
                            code,
                            signal: exitSignal,
                            exitConfirmed,
                            reason,
                        });
                    } catch {
                        /*
                         * A late real exit has already cleared the shared block by identity, and an observation
                         * callback exception cannot restore ownership of an exited process or rewrite the previously
                         * returned uncertain result; subsequent calls are still decided by the current blocking state,
                         * and a replacement program is never started automatically in the observation path.
                         */
                    }
                    return;
                }
                if (reason !== "complete" || code !== 0 || exitSignal !== null || !exitConfirmed) {
                    if (reason === "complete") reason = "exit";
                    done(uncertain());
                    return;
                }
                const value = stderrBytes === 0 ? response(output, operation) : undefined;
                if (!value) reason = "protocol";
                done(value ?? uncertain());
            });
            if (signal.aborted) abort();
        });
    }
}

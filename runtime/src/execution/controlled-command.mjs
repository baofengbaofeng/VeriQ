import { spawn } from "node:child_process";
import { fsyncSync, readSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { trackObservedCli } from "./controlled-child.mjs";
import { inspectJournalFd, LIMITS, validateBinding, validateJournal } from "./controlled-child-protocol.mjs";

/**
 * VeriQ's Worker holds only the three direct commands in fixed order, borrows two private journal descriptors, and
 * always
 * keeps the original child objects; management failure and actual exit are independent, and no unknown state can regain
 * sealing eligibility through a late exit.
 */
export function createControlledCommandOwner(options) {
    const commandBinding = validateBinding(validateBinding(options.commandBinding));
    const cliBinding = validateBinding(validateBinding(options.cliBinding));
    const kind = options.kind;
    const commandFd = options.commandJournalFd;
    const cliFd = options.cliJournalFd;
    if (
        !["TEST", "VALIDATE", "CLEANUP"].includes(kind) ||
        commandBinding.attemptId !== cliBinding.attemptId ||
        commandBinding.ownerGeneration !== cliBinding.ownerGeneration ||
        commandBinding.nonce !== cliBinding.nonce ||
        commandBinding.commandSlot === cliBinding.commandSlot
    ) {
        throw new Error("CONTROLLED_COMMAND_CONFIGURATION_INVALID");
    }
    const commandIdentity = inspectJournalFd(commandFd, true);
    const cliIdentity = inspectJournalFd(cliFd, true);
    if (commandFd === cliFd || (commandIdentity.dev === cliIdentity.dev && commandIdentity.ino === cliIdentity.ino)) {
        throw new Error("CONTROLLED_COMMAND_CONFIGURATION_INVALID");
    }
    let fault;
    let closed = false;
    let sealed = false;
    let cancelled = false;
    let sequence = 0;
    let position = 0;
    const members = [];
    const roles = ["npm", "compiler", "cli"];
    const preload = fileURLToPath(new URL("./controlled-child-preload.mjs", import.meta.url));

    /**
     * A management fault first synchronously closes admission and fixes the first English reason, and all unsettled
     * management observations then fail; the independent actual-exit waiter is not completed here, and descriptors are
     * not
     * closed on any fault path.
     */
    function fail(reason = "CONTROLLED_COMMAND_OWNER_FAILED") {
        fault ??= reason;
        closed = true;
        for (const member of members) {
            clearTimeout(member.timer);
            member.reject?.(new Error(fault));
        }
    }

    /**
     * Each frame must be appended by position and flushed synchronously before the next derivation is allowed, and a
     * short
     * write must make positive progress and obey the unique C1 limit; a write or flush error immediately sticks the
     * failure, and a half frame cannot be left behind before continuing to write an apparently normal seal.
     */
    function append(type, fields = {}) {
        if (fault || sealed) throw new Error(fault ?? "CONTROLLED_COMMAND_ADMISSION_CLOSED");
        const bytes = Buffer.from(`${JSON.stringify({ version: 1, seq: sequence, type, ...fields })}\n`);
        try {
            if (
                sequence >= LIMITS.records ||
                bytes.length > LIMITS.frameBytes ||
                position + bytes.length > LIMITS.fileBytes
            )
                throw new Error();
            let written = 0;
            while (written < bytes.length) {
                const count = writeSync(commandFd, bytes, written, bytes.length - written, position + written);
                if (!Number.isSafeInteger(count) || count <= 0 || count > bytes.length - written) throw new Error();
                written += count;
            }
            fsyncSync(commandFd);
            position += bytes.length;
            sequence++;
        } catch {
            fail("CONTROLLED_COMMAND_JOURNAL_FAILED");
            throw new Error(fault);
        }
    }
    append("OBSERVER_READY", commandBinding);

    return {
        /**
         * The fixed role executes with the current trusted Node, and after the INTENT flush all events of the same
         * object
         * are registered immediately; the CLI exclusively owns target fd4 and the trusted preload, and the other two
         * roles
         * inherit no observation marker or journal descriptor.
         */
        start(role, command) {
            if (closed || sealed || fault) throw new Error("CONTROLLED_COMMAND_ADMISSION_CLOSED");
            if (role !== roles[members.length] || (role === "cli" && kind !== "TEST"))
                throw new Error("CONTROLLED_COMMAND_ROLE_REJECTED");
            if (members.some((member) => !member.settled)) throw new Error("CONTROLLED_COMMAND_UNSETTLED");
            if (
                !Number.isSafeInteger(command.timeoutMs) ||
                command.timeoutMs <= 0 ||
                !Array.isArray(command.args) ||
                command.args.some((arg) => typeof arg !== "string") ||
                typeof command.cwd !== "string"
            ) {
                throw new Error("CONTROLLED_COMMAND_CONFIGURATION_INVALID");
            }
            const slot = members.length + 1;
            append("INTENT", { slot });
            const member = {
                slot,
                state: "INTENT",
                settled: false,
                actualExit: false,
                stopped: false,
            };
            members.push(member);
            const env = { ...command.env };
            delete env.VERIQ_CHILD_OBSERVER;
            const cli = role === "cli";
            if (cli) env.VERIQ_CHILD_OBSERVER = JSON.stringify({ ...cliBinding, fd: 4 });
            let child;
            try {
                child = spawn(process.execPath, cli ? ["--import", preload, ...command.args] : command.args, {
                    cwd: command.cwd,
                    env,
                    stdio: cli ? ["ignore", "ignore", "ignore", "ignore", cliFd] : "ignore",
                });
            } catch {
                fail("CONTROLLED_COMMAND_ERROR");
                throw new Error(fault);
            }
            member.child = child;
            // Only after spawn actually returns the original object is the external waiter created; an earlier
            // synchronous
            // exception directly throws a stable code and keeps the unsettled intent, avoiding rejecting a hidden
            // promise
            // the caller can never obtain and triggering an unhandled exception.
            let resolveExit;
            let resolveResult;
            const exited = new Promise((resolve) => {
                resolveExit = resolve;
            });
            const result = new Promise((resolve, reject) => {
                resolveResult = resolve;
                member.reject = reject;
            });
            child.once("spawn", () => {
                if (fault) return;
                try {
                    if (member.state !== "INTENT" || !Number.isSafeInteger(child.pid) || child.pid <= 0)
                        throw new Error();
                    append("SPAWNED", { slot, pid: child.pid });
                    member.state = "SPAWNED";
                } catch {
                    fail("CONTROLLED_COMMAND_JOURNAL_FAILED");
                }
            });
            child.on("error", () => fail("CONTROLLED_COMMAND_ERROR"));
            child.once("exit", (code, signal) => {
                member.actualExit = true;
                clearTimeout(member.timer);
                resolveExit({ code, signal });
                if (fault) return;
                try {
                    if (member.state !== "SPAWNED") throw new Error();
                    append("EXITED", { slot, exitCode: code, signal });
                    member.state = "EXITED";
                } catch {
                    fail("CONTROLLED_COMMAND_JOURNAL_FAILED");
                    return;
                }
                if (signal !== null && (cli || !member.stopped)) {
                    fail("CONTROLLED_COMMAND_EXIT_REJECTED");
                    return;
                }
                void (async () => {
                    if (cli) {
                        const final = await member.observer.verifyFinal();
                        if (!final.ok) {
                            fail("CONTROLLED_COMMAND_CLI_INVALID");
                            return;
                        }
                    }
                    if (fault) return;
                    member.settled = true;
                    resolveResult({ exitCode: code, signal });
                })();
            });
            if (cli) {
                try {
                    member.observer = trackObservedCli(child, {
                        journalFd: cliFd,
                        expectedBinding: cliBinding,
                    });
                } catch {
                    fail("CONTROLLED_COMMAND_CLI_INVALID");
                }
            }
            if (!fault)
                member.timer = setTimeout(() => {
                    fail("CONTROLLED_COMMAND_TIMEOUT");
                    child.kill("SIGKILL");
                }, command.timeoutMs);
            return { child, exited, result };
        },

        /**
         * Same-generation cancellation first closes admission and operates only on a still-alive original object, and
         * the
         * CLI must first obtain the shared observer authorization before SIGINT is sent; a wrong binding has no side
         * effect,
         * and an exit that has already occurred cannot retroactively authorize cancellation.
         */
        requestStop(value) {
            let snapshot;
            try {
                snapshot = validateBinding(validateBinding(value));
            } catch {
                throw new Error("CONTROLLED_COMMAND_CANCELLATION_REJECTED");
            }
            if (JSON.stringify(snapshot) !== JSON.stringify(commandBinding))
                throw new Error("CONTROLLED_COMMAND_CANCELLATION_REJECTED");
            if (cancelled) return;
            closed = true;
            cancelled = true;
            const member = members.at(-1);
            if (
                !member ||
                !member.child ||
                member.actualExit ||
                member.child.exitCode !== null ||
                member.child.signalCode !== null
            )
                return;
            if (member.observer) {
                try {
                    member.observer.authorizeCancellation(cliBinding);
                } catch {
                    fail("CONTROLLED_COMMAND_CANCELLATION_REJECTED");
                    throw new Error("CONTROLLED_COMMAND_CANCELLATION_REJECTED");
                }
            }
            member.stopped = true;
            if (!member.child.kill("SIGINT")) fail("CONTROLLED_COMMAND_ERROR");
        },

        /**
         * A Worker disconnect or uncaught fault can only submit a fixed management failure and does not allow the
         * caller
         * to
         * concatenate third-party output or arbitrary error text; this method does not fabricate a command exit or take
         * over
         * responsibility for closing borrowed files.
         */
        fail() {
            fail();
        },

        /**
         * The unique seal is appended only after all actual commands and the CLI final journal are settled, then read
         * by
         * position from the original FD and handed to the unique C1 validator; the prefix may be empty, but an
         * unsettled
         * intent, a fault, or a launch after sealing cannot obtain success.
         */
        seal() {
            if (fault) throw new Error(fault);
            if (sealed) throw new Error("CONTROLLED_COMMAND_ADMISSION_CLOSED");
            if (members.some((member) => !member.actualExit || !member.settled))
                throw new Error("CONTROLLED_COMMAND_UNSETTLED");
            closed = true;
            append("SEAL");
            sealed = true;
            try {
                const before = inspectJournalFd(commandFd);
                if (
                    before.dev !== commandIdentity.dev ||
                    before.ino !== commandIdentity.ino ||
                    before.size !== BigInt(position)
                )
                    throw new Error();
                const bytes = Buffer.alloc(position);
                let read = 0;
                while (read < bytes.length) {
                    const count = readSync(commandFd, bytes, read, bytes.length - read, read);
                    if (count <= 0) throw new Error();
                    read += count;
                }
                const after = inspectJournalFd(commandFd);
                if (
                    before.size !== after.size ||
                    before.mtimeNs !== after.mtimeNs ||
                    before.ctimeNs !== after.ctimeNs ||
                    readSync(commandFd, Buffer.alloc(1), 0, 1, position) !== 0
                )
                    throw new Error();
                return validateJournal(bytes, commandBinding);
            } catch {
                fail("CONTROLLED_COMMAND_JOURNAL_FAILED");
                throw new Error(fault);
            }
        },
    };
}

import fs from "node:fs";
import { channel } from "node:diagnostics_channel";
import { ChildProcess } from "node:child_process";
import { inspectJournalFd, LIMITS, parseActivation, validateJournal } from "./controlled-child-protocol.mjs";

const raw = process.env.VERIQ_CHILD_OBSERVER;
if (raw !== undefined) {
    const exit = process.exit.bind(process);
    delete process.env.VERIQ_CHILD_OBSERVER;
    let fault = false;
    let sealed = false;
    let terminating = false;
    let position = 0;
    let seq = 0;
    let slots = 0;
    const roster = new Map();
    const frames = [];

    /**
     * After activation it first consumes the marker and captures the public exit entry, and any fault first sets a
     * sticky
     * bit and then synchronously ends the current process; a channel subscription exception may be handled late by
     * Node,
     * so a throw must never serve as the derivation gate here.
     */
    function fail() {
        fault = true;
        exit(73);
    }

    try {
        const { binding, fd } = parseActivation(raw);
        inspectJournalFd(fd, true);

        /**
         * The single writer explicitly writes from offset zero and does not depend on an implicit file offset shared
         * with
         * the parent; a short-write loop must make positive progress and flush each complete frame, and only then does
         * the
         * construction callback return to mean the intent is durably written.
         */
        function append(type, fields = {}) {
            const frame = Buffer.from(`${JSON.stringify({ version: 1, seq, type, ...fields })}\n`);
            if (
                fault ||
                sealed ||
                seq >= LIMITS.records ||
                frame.length > LIMITS.frameBytes ||
                position + frame.length > LIMITS.fileBytes
            )
                fail();
            try {
                let written = 0;
                while (written < frame.length) {
                    const count = fs.writeSync(fd, frame, written, frame.length - written, position + written);
                    if (!Number.isSafeInteger(count) || count <= 0 || count > frame.length - written) fail();
                    written += count;
                }
                fs.fsyncSync(fd);
            } catch {
                fail();
            }
            position += frame.length;
            seq++;
            frames.push(frame);
        }

        append("OBSERVER_READY", binding);
        /**
         * The default exit code of an uncaught exception may also be one and cannot be conflated with a fixed CLI's
         * normal
         * business failure; the public monitor does not swallow the exception but sets the observation fault on the
         * abnormal termination path and synchronously exits with the dedicated code, preserving the conservative
         * semantics.
         */
        process.on("uncaughtExceptionMonitor", fail);

        /**
         * It saves the real ChildProcess object rather than reusing the PID, submits INTENT first and then subscribes
         * to
         * the
         * same object's lifecycle; error does not guess whether derivation succeeded, and any incomplete construction
         * or
         * abnormal event blocks sealing.
         */
        channel("child_process").subscribe(({ process: child }) => {
            if (fault || sealed || terminating) fail();
            try {
                if (!(child instanceof ChildProcess) || roster.has(child) || slots >= LIMITS.objects) fail();
                const slot = ++slots;
                append("INTENT", { slot });
                roster.set(child, "INTENT");
                child.once("spawn", () => {
                    if (
                        fault ||
                        sealed ||
                        roster.get(child) !== "INTENT" ||
                        !Number.isSafeInteger(child.pid) ||
                        child.pid <= 0
                    )
                        fail();
                    append("SPAWNED", { slot, pid: child.pid });
                    roster.set(child, "SPAWNED");
                });
                child.on("error", fail);
                child.once("exit", (exitCode, signal) => {
                    if (fault || sealed || roster.get(child) !== "SPAWNED") fail();
                    append("EXITED", { slot, exitCode, signal });
                    roster.delete(child);
                });
            } catch {
                fail();
            }
        });

        /**
         * The only normal sealing point is in the synchronous exit handler, and an empty roster must still pass the
         * complete
         * protocol check; the terminal gate is set first to prevent reentry, and after sealing any later exit handler
         * that
         * constructs an object must synchronously exit 73 before derivation.
         */
        process.on("exit", () => {
            if (fault || sealed || terminating || roster.size !== 0) fail();
            terminating = true;
            try {
                append("SEAL");
                validateJournal(Buffer.concat(frames), binding);
                sealed = true;
            } catch {
                fail();
            }
        });
    } catch {
        fail();
    }
}

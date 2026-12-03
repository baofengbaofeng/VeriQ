import { spawn } from "node:child_process";

/**
 * This manages only one directly spawned CLI and the two pipes held by this process; it preserves
 * the original bytes and waits a bounded time for a real close. The returned close facts prove no
 * producer transaction cleanup, authorize no scanning of unknown scratch, and do not imply that
 * the kernel has reaped arbitrary descendants.
 */
export function runBoundedAssetCli({ executable, args, cwd, timeoutMs }) {
    if (
        typeof executable !== "string" ||
        !Array.isArray(args) ||
        !args.every((arg) => typeof arg === "string") ||
        typeof cwd !== "string" ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs <= 0 ||
        timeoutMs > 16 * 60000
    )
        throw new TypeError("Invalid bounded CLI invocation");
    return new Promise((resolve) => {
        const stdoutLimit = 65536,
            marker = Buffer.from("\nLOG_TRUNCATED: hash binds this truncated log only\n");
        const stderrLimit = 4 * 1024 ** 2 - marker.length;
        let child,
            timer,
            force,
            deadline,
            settled = false,
            stopping = false;
        let stdout = Buffer.alloc(0),
            stderr = Buffer.alloc(0),
            truncated = false,
            timedOut = false;
        let admitted = false,
            error = null;
        // Only the spawn event means the operating system admitted the child; the order of error and
        // close cannot rewrite a non-admission or an unknown close into success. The single
        // settlement function clears every timer, and a late event can only be ignored, never upgrade
        // facts already returned.
        const finish = (exit, signal, closeConfirmed) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(force);
            clearTimeout(deadline);
            if (!closeConfirmed) {
                child?.stdout?.destroy();
                child?.stderr?.destroy();
                child?.unref();
            }
            if (truncated) stderr = Buffer.concat([stderr, marker]);
            resolve({
                stdout,
                stderr,
                exit,
                signal,
                timedOut,
                truncated,
                closeConfirmed,
                admitted,
                pid: admitted ? child.pid : null,
                error,
            });
        };
        // The first stop covers both the deadline and stdout overflow: the producer gets five seconds
        // to handle the first signal, then one more second to observe close after SIGKILL. The
        // six-second outer deadline is never reset by repeated data or errors, and when it cannot be
        // confirmed the result stays unknown instead of hanging the job forever.
        const stop = () => {
            if (stopping || settled) return;
            stopping = true;
            child.kill("SIGTERM");
            force = setTimeout(() => {
                if (!settled) child.kill("SIGKILL");
            }, 5000);
            deadline = setTimeout(() => finish(child.exitCode, child.signalCode, false), 6000);
        };
        try {
            child = spawn(executable, [...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
        } catch (cause) {
            error = typeof cause.code === "string" ? cause.code : "SPAWN_ERROR";
            finish(null, null, false);
            return;
        }
        child.once("spawn", () => {
            admitted = true;
        });
        child.once("error", (cause) => {
            error ??= typeof cause.code === "string" ? cause.code : "SPAWN_ERROR";
            // A failed admission usually still emits close afterward, so settlement never happens
            // directly on the error event; if the event is missing, the same fixed outer deadline
            // applies, and an error from an admitted process can never serve as close confirmation or
            // transaction-cleanup evidence.
            if (admitted) stop();
            else {
                clearTimeout(timer);
                deadline ??= setTimeout(() => finish(child.exitCode, child.signalCode, false), 6000);
            }
        });
        child.once("close", (exit, signal) => finish(exit, signal, true));
        child.stdout.on("data", (bytes) => {
            if (settled) return;
            const remaining = stdoutLimit - stdout.length;
            if (remaining > 0) stdout = Buffer.concat([stdout, bytes.subarray(0, remaining)]);
            if (bytes.length > remaining) {
                truncated = true;
                stop();
            }
        });
        child.stderr.on("data", (bytes) => {
            if (settled) return;
            const remaining = stderrLimit - stderr.length;
            if (remaining > 0) stderr = Buffer.concat([stderr, bytes.subarray(0, remaining)]);
            if (bytes.length > remaining) truncated = true;
        });
        timer = setTimeout(() => {
            timedOut = true;
            stop();
        }, timeoutMs);
    });
}

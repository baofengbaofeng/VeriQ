import type { ChildProcess } from "node:child_process";

const exits = new WeakMap<ChildProcess, Promise<{ code: number | null; signal: NodeJS.Signals | null }>>();

/**
 * Register the close event in the same synchronous stage that creates the test subprocess, saving the common
 * boundary of real exit and standard-stream closure.
 *
 * Later failure cleanup can await the same fact even after the process already exited, without inferring from a single
 * SIGTERM return that a database lock was released.
 */
export function trackFixture<T extends ChildProcess>(child: T): T {
    let spawnError: Error | undefined;
    child.once("error", (error) => {
        spawnError = error;
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) =>
        child.once("close", (code, signal) => (spawnError ? reject(spawnError) : resolve({ code, signal }))),
    );
    void closed.catch(() => {});
    exits.set(child, closed);
    return child;
}

/**
 * The stop operation targets only subprocesses the test created and registered directly; a SIGTERM request
 * and a real close are two distinct stages.
 *
 * A wait failure must diagnose and preserve the owning process, neither forcing unlock, restarting database
 * fixtures, nor expanding to unrelated system processes.
 */
export async function stopFixture(child: ChildProcess): Promise<void> {
    const closed = exits.get(child);
    if (!closed) throw new Error("UNTRACKED_FIXTURE");
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const result = await Promise.race([
            closed,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                    () =>
                        reject(
                            new Error(
                                `FIXTURE_STOP_TIMEOUT pid=${child.pid} code=${child.exitCode} signal=` +
                                    `${child.signalCode}`,
                            ),
                        ),
                    15000,
                );
            }),
        ]);
        if (result.code !== 0 && result.signal !== "SIGTERM")
            throw new Error(`FIXTURE_EXIT_FAILED code=${result.code} signal=${result.signal}`);
        console.log("Owned fixture exited and streams closed", child.pid, result.code, result.signal);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

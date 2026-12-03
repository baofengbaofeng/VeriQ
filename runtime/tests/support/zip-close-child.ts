import { execFile, type ExecFileException } from "node:child_process";
import { promisify } from "node:util";

/**
 * The three ZIP close fixtures share the same process boundary. Source and file preparation wait at most thirty
 * seconds, and close observation after real readiness is still limited to ten seconds. The successful assembly
 * fixture can also observe inventory review, publication, and natural exit separately from the real close. The
 * watchdog only determines test timeout.
 */
export async function runZipCloseChild(
    root: string,
    scenario: string,
    program: string,
    options: { observePublication?: boolean } = {},
) {
    const run = promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program], {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        env: {
            ...process.env,
            TMPDIR: root,
            TSX_DISABLE_CACHE: "1",
            VERIQ_ZIP_CLOSE_ROOT: root,
            VERIQ_ZIP_CLOSE_CASE: scenario,
        },
    });
    type Phase = "setup" | "operation" | "publication";
    let timedOut: Phase | undefined;
    const stopAfter = (phase: Phase, duration: number) =>
        setTimeout(() => {
            timedOut = phase;
            run.child.kill("SIGKILL");
        }, duration);
    const boundaries: { marker: string; phase: Phase }[] = [
        { marker: JSON.stringify({ event: "SETUP_RESOLVED", scenario }), phase: "operation" },
    ];
    if (options.observePublication)
        boundaries.push({
            marker: JSON.stringify({ event: "ACTUAL_CLOSE", scenario }).slice(0, -1) + ",",
            phase: "publication",
        });
    let watchdog = stopAfter("setup", 30000);
    let partialLine = "";
    const receive = (chunk: string) => {
        if (timedOut) return;
        const lines = (partialLine + chunk).split("\n");
        partialLine = lines.pop() ?? "";
        for (const line of lines) {
            const boundary = boundaries[0];
            if (!boundary || !line.startsWith(boundary.marker)) continue;
            boundaries.shift();
            clearTimeout(watchdog);
            watchdog = stopAfter(boundary.phase, 10000);
        }
        if (!boundaries.length) run.child.stdout?.off("data", receive);
    };
    run.child.stdout?.on("data", receive);
    const result = await run
        .then(
            ({ stdout, stderr }) => ({ stdout, stderr, status: 0, signal: null }),
            (error: ExecFileException & { stdout: string; stderr: string }) => ({
                stdout: error.stdout,
                stderr: error.stderr,
                status: typeof error.code === "number" ? error.code : null,
                signal: error.signal ?? null,
            }),
        )
        .finally(() => clearTimeout(watchdog));
    return { ...result, timedOut };
}

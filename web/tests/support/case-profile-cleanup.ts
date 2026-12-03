/**
 * The body and cleanup of the case-publish browser test must settle separately, so a cleanup error never
 * masks the original business error. This module handles only the test recovery directory and bounded stop
 * summaries; it does not start, terminate, or simulate any Runtime process.
 */
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * JavaScript allows throwing undefined directly, so error presence is expressed by separate boolean fields.
 * When both body and cleanup fail, keep both original objects and the primary cause; when only one fails,
 * rethrow it unchanged, and never alter control flow in finally.
 */
export async function withCleanup(body: () => Promise<void>, cleanup: () => Promise<void>): Promise<void> {
    let bodyFailed = false;
    let bodyError: unknown;
    let cleanupFailed = false;
    let cleanupError: unknown;
    try {
        await body();
    } catch (error) {
        bodyFailed = true;
        bodyError = error;
    }
    // Cleanup must run exactly once, even if the body throws a non-Error value; do not decide the primary
    // cause with a truthy check or a reconstructed Error object, so callers can still distinguish an
    // original assertion failure from a stop-settlement failure.
    try {
        await cleanup();
    } catch (error) {
        cleanupFailed = true;
        cleanupError = error;
    }
    if (bodyFailed && cleanupFailed)
        throw new AggregateError([bodyError, cleanupError], "Test body and profile cleanup failed", {
            cause: bodyError,
        });
    if (bodyFailed) throw bodyError;
    if (cleanupFailed) throw cleanupError;
}

/**
 * The private recovery directory may be removed only after every existing process journal explicitly says
 * STOPPED and the bounded summary has been written successfully. A genuinely missing directory counts as no
 * journals; read failures, malformed content, write failures, and unknown stop states all preserve the
 * scene and fail closed.
 */
export async function cleanupCaseProfile(profile: string, evidencePath: string): Promise<void> {
    let entries: string[];
    try {
        entries = await readdir(join(profile, "agent/processes"));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        entries = [];
    }
    const stops: { attemptId: string; state: string; workerPid?: number; guardianPid?: number }[] = [];
    for (const name of entries.filter((entry) => entry.endsWith(".process.json"))) {
        const source = await readFile(join(profile, "agent/processes", name), "utf8");
        let journal: unknown;
        try {
            journal = JSON.parse(source);
        } catch {
            // JSON.parse's default error may quote the source, so never write sensitive fields from the recovery
            // files into test logs; report only the private directory location and leave the original files
            // there for an authorized operator to inspect.
            throw new Error("Invalid Agent process journal; private profile retained at " + profile);
        }
        if (
            journal === null ||
            typeof journal !== "object" ||
            !("attemptId" in journal) ||
            typeof journal.attemptId !== "string" ||
            !/^[0-9a-f-]{36}$/i.test(journal.attemptId) ||
            !("state" in journal) ||
            typeof journal.state !== "string" ||
            !["SPAWNING", "RUNNING", "STOPPED"].includes(journal.state)
        )
            throw new Error("Invalid Agent stop metadata; private profile retained at " + profile);
        // The allowlisted summary keeps only identifiers, bounded states, and integer PIDs; it copies no nonce,
        // credential, lease, or business log. An unknown state must not be interpreted as STOPPED, and a
        // missing PID must not be fabricated into a real process fact.
        stops.push({
            attemptId: journal.attemptId,
            state: journal.state,
            ...("pid" in journal && typeof journal.pid === "number" && Number.isSafeInteger(journal.pid)
                ? { workerPid: journal.pid }
                : {}),
            ...("guardianPid" in journal &&
            typeof journal.guardianPid === "number" &&
            Number.isSafeInteger(journal.guardianPid)
                ? { guardianPid: journal.guardianPid }
                : {}),
        });
    }
    await writeFile(evidencePath, JSON.stringify(stops, null, 2));
    if (!stops.every((stop) => stop.state === "STOPPED"))
        throw new Error("Agent stop is unconfirmed; private profile retained at " + profile);
    await rm(profile, { recursive: true, force: true });
}

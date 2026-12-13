import { requirePresent } from "../../../packages/contracts/src/required.ts";
import { constants } from "node:fs";
import { open, readFile, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

const states = new Set(["ALLOCATED", "ACTIVATING", "ACTIVATED", "SPAWNING", "RUNNING", "STOPPED"]);
const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Records from the same controlled profile are observed through bounded read-only handles.
 *
 * The compiler writes directly to a fixed small result, so a just-created file with unwritten content can
 * still be awaited; other empty records, permissions, links, and non-empty corruption fail immediately.
 */
async function record(path: string, allowPendingWrite = false): Promise<Record<string, unknown> | undefined> {
    let file: FileHandle;
    try {
        file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }
    try {
        const state = await file.stat();
        if (
            !state.isFile() ||
            state.size > 65536 ||
            (process.getuid && (state.uid !== process.getuid() || state.mode & 0o077))
        )
            throw new Error("TEST_ATTEMPT_JOURNAL_UNSAFE");
        if (state.size === 0) {
            if (allowPendingWrite) return undefined;
            throw new Error("TEST_ATTEMPT_JOURNAL_UNSAFE");
        }
        const bytes = Buffer.alloc(state.size);
        let offset = 0;
        while (offset < bytes.length) {
            const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
            if (!bytesRead) throw new Error("TEST_ATTEMPT_JOURNAL_CHANGED");
            offset += bytesRead;
        }
        let value: unknown;
        try {
            value = JSON.parse(bytes.toString("utf8"));
        } catch {
            throw new Error("TEST_ATTEMPT_JOURNAL_INVALID");
        }
        if (!value || typeof value !== "object" || Array.isArray(value))
            throw new Error("TEST_ATTEMPT_JOURNAL_INVALID");
        return value as Record<string, unknown>;
    } finally {
        await file.close();
    }
}

async function processStat(pid: number): Promise<{ raw: string; uid: number } | undefined> {
    try {
        const [raw, owner] = await Promise.all([readFile(`/proc/${pid}/stat`, "utf8"), stat(`/proc/${pid}`)]);
        return { raw, uid: owner.uid };
    } catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
        throw error;
    }
}

/**
 * The same Attempt's journal and same-generation worker and guardian prove process ownership.
 *
 * Business-request observation starts after reading the compiler READY receipt.
 */
export async function observeAttemptReadiness(
    profile: string,
    attemptId: string,
    runtimeId: string,
    readProcess: (pid: number) => Promise<{ raw: string; uid: number | undefined } | undefined> = processStat,
): Promise<{ state: string; pid?: number; guardianPid?: number }> {
    if (!id.test(attemptId) || !id.test(runtimeId)) throw new Error("TEST_ATTEMPT_IDENTITY_MISMATCH");
    const attempt = await record(join(profile, "agent", "attempts", attemptId + ".json"));
    if (!attempt) return { state: "PENDING" };
    const claim = attempt.claim as { attemptId?: unknown } | null;
    const phase = attempt.state;
    if (!claim || typeof claim !== "object" || claim.attemptId !== attemptId || attempt.runnerId !== runtimeId)
        throw new Error("TEST_ATTEMPT_IDENTITY_MISMATCH");
    if (typeof phase !== "string" || !states.has(phase)) throw new Error("TEST_ATTEMPT_JOURNAL_INVALID");
    if (phase === "STOPPED") {
        const stop = attempt.stop as { reason?: unknown } | null;
        const reason =
            stop && typeof stop.reason === "string" && /^[A-Z][A-Z0-9_]{0,119}$/.test(stop.reason)
                ? stop.reason
                : "UNKNOWN";
        throw new Error("TEST_ATTEMPT_STOPPED:" + reason);
    }
    const child = await record(join(profile, "agent", "processes", attemptId + ".process.json"));
    if (!child) {
        if (phase === "RUNNING") throw new Error("TEST_ATTEMPT_PROCESS_EXITED");
        return { state: phase };
    }
    if (
        child.attemptId !== attemptId ||
        child.uid !== process.getuid?.() ||
        typeof child.state !== "string" ||
        !["SPAWNING", "RUNNING", "STOPPED"].includes(child.state)
    )
        throw new Error("TEST_ATTEMPT_IDENTITY_MISMATCH");
    if (child.state === "STOPPED") throw new Error("TEST_ATTEMPT_PROCESS_EXITED");
    if (child.state === "SPAWNING") {
        if (phase === "RUNNING") throw new Error("TEST_ATTEMPT_PROCESS_EXITED");
        return { state: phase };
    }
    for (const [pid, start] of [
        [child.pid, child.startTime],
        [child.guardianPid, child.guardianStartTime],
    ]) {
        if (
            typeof pid !== "number" ||
            !Number.isSafeInteger(pid) ||
            pid < 2 ||
            typeof start !== "string" ||
            !/^\d+$/.test(start)
        )
            throw new Error("TEST_ATTEMPT_IDENTITY_MISMATCH");
        const observed = await readProcess(pid);
        if (observed && observed.uid !== child.uid) throw new Error("TEST_ATTEMPT_PROCESS_OWNER_MISMATCH");
        const raw = observed?.raw;
        const fields = raw?.slice(raw.lastIndexOf(")") + 2).split(" ");
        if (!fields || ["Z", "X"].includes(requirePresent(fields[0])) || fields[19] !== start)
            throw new Error("TEST_ATTEMPT_PROCESS_EXITED");
    }
    if (phase !== "RUNNING") return { state: phase };
    const compilerResult = await record(join(profile, "agent", "work", attemptId, "worker-result.json"), true);
    if (compilerResult && compilerResult.kind !== "READY") throw new Error("TEST_ATTEMPT_COMPILER_NOT_READY");
    return {
        state: compilerResult ? "RUNNING" : "PREPARING",
        pid: child.pid as number,
        guardianPid: child.guardianPid as number,
    };
}

/**
 * The platform-selected Attempt's terminal state is independent of Run convergence.
 *
 * Any terminal-state evidence must block later business observation before the local run journal does.
 */
export function requireUnfinishedAttempt(attempt: {
    phase: string;
    finishedAt?: string | null;
    outcome?: string | null;
}): void {
    if (
        attempt.phase === "FINISHED" ||
        (attempt.finishedAt !== undefined && attempt.finishedAt !== null) ||
        (attempt.outcome !== undefined && attempt.outcome !== null)
    )
        throw new Error("TEST_ATTEMPT_FINISHED_BEFORE_BUSINESS");
}

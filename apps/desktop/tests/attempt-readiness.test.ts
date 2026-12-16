import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { observeAttemptReadiness, requireUnfinishedAttempt } from "../../../tests/e2e/desktop/attempt-readiness.ts";

const attemptId = "11111111-1111-4111-8111-111111111111";
const runtimeId = "22222222-2222-4222-8222-222222222222";
const worker = "111 (owned worker) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 12345";
const guardian = "222 (owned guardian) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 67890";
async function fixture() {
    const profile = await mkdtemp(join(tmpdir(), "veriq-attempt-ready-"));
    const attempts = join(profile, "agent", "attempts"),
        processes = join(profile, "agent", "processes"),
        work = join(profile, "agent", "work", attemptId);
    await mkdir(attempts, { recursive: true, mode: 0o700 });
    await mkdir(processes, { recursive: true, mode: 0o700 });
    await mkdir(work, { recursive: true, mode: 0o700 });
    const journal = { claim: { attemptId }, runnerId: runtimeId, state: "ALLOCATED" };
    const processJournal = {
        attemptId,
        uid: process.getuid?.(),
        state: "RUNNING",
        pid: 111,
        guardianPid: 222,
        startTime: "12345",
        guardianStartTime: "67890",
    };
    const attempt = join(attempts, attemptId + ".json"),
        child = join(processes, attemptId + ".process.json");
    const save = async () => {
        await writeFile(attempt, JSON.stringify(journal), { mode: 0o600 });
        await writeFile(child, JSON.stringify(processJournal), { mode: 0o600 });
    };
    const read = (
        readProcess: (pid: number) => Promise<string | undefined> = async (pid) => (pid === 111 ? worker : guardian),
    ) =>
        observeAttemptReadiness(profile, attemptId, runtimeId, async (pid) => {
            const raw = await readProcess(pid);
            return raw === undefined ? undefined : { raw, uid: process.getuid?.() };
        });
    return {
        profile,
        journal,
        processJournal,
        attempt,
        child,
        compilerResult: join(work, "worker-result.json"),
        save,
        read,
        close: () => rm(profile, { recursive: true, force: true }),
    };
}

test("business readiness waits for the owned attempt's compiler result after its worker starts", async () => {
    const f = await fixture();
    try {
        assert.deepEqual(await f.read(), { state: "PENDING" });
        await f.save();
        assert.deepEqual(await f.read(), { state: "ALLOCATED" });
        f.journal.state = "RUNNING";
        await f.save();
        assert.deepEqual(await f.read(), { state: "PREPARING", pid: 111, guardianPid: 222 });
        await writeFile(f.compilerResult, "", { mode: 0o600 });
        assert.deepEqual(await f.read(), { state: "PREPARING", pid: 111, guardianPid: 222 });
        await writeFile(f.compilerResult, JSON.stringify({ kind: "READY" }), { mode: 0o600 });
        assert.deepEqual(await f.read(), { state: "RUNNING", pid: 111, guardianPid: 222 });
    } finally {
        await f.close();
    }
});

test("business readiness rejects an invalid, non-ready, or linked compiler result", async () => {
    const f = await fixture();
    try {
        f.journal.state = "RUNNING";
        await f.save();
        await writeFile(f.compilerResult, "{", { mode: 0o600 });
        await assert.rejects(f.read(), /TEST_ATTEMPT_JOURNAL_INVALID/);
        await writeFile(f.compilerResult, JSON.stringify({ kind: "TEST" }), { mode: 0o600 });
        await assert.rejects(f.read(), /TEST_ATTEMPT_COMPILER_NOT_READY/);
        await rm(f.compilerResult);
        await symlink(f.attempt, f.compilerResult);
        await assert.rejects(f.read(), { code: "ELOOP" });
    } finally {
        await f.close();
    }
});

test("readiness rejects early stop and mismatched attempt or runtime before business synchronization", async () => {
    for (const kind of ["stopped", "attempt", "runtime"]) {
        const f = await fixture();
        try {
            if (kind === "stopped") {
                f.journal.state = "STOPPED";
                Object.assign(f.journal, { stop: { reason: "GUARDIAN_START_TIMEOUT" } });
            } else if (kind === "attempt") f.journal.claim.attemptId = runtimeId;
            else f.journal.runnerId = attemptId;
            await f.save();
            await assert.rejects(
                f.read(),
                kind === "stopped" ? /TEST_ATTEMPT_STOPPED:GUARDIAN_START_TIMEOUT/ : /TEST_ATTEMPT_IDENTITY_MISMATCH/,
            );
        } finally {
            await f.close();
        }
    }
});

test("readiness fails immediately for exited restarted or zombie workers and guardians", async () => {
    for (const pid of [111, 222])
        for (const kind of ["gone", "restarted", "zombie"]) {
            const f = await fixture();
            try {
                f.journal.state = "RUNNING";
                await f.save();
                await assert.rejects(
                    f.read(async (current) =>
                        current !== pid
                            ? current === 111
                                ? worker
                                : guardian
                            : kind === "gone"
                              ? undefined
                              : kind === "restarted"
                                ? worker.replace("12345", "99999")
                                : worker.replace(") S ", ") Z "),
                    ),
                    /TEST_ATTEMPT_PROCESS_EXITED/,
                );
            } finally {
                await f.close();
            }
        }
});

test("readiness retains malformed and unsafe journal failures instead of polling them as absence", async () => {
    for (const kind of ["json", "state", "link", "large", "process-stop"]) {
        const f = await fixture();
        try {
            f.journal.state = "RUNNING";
            await f.save();
            if (kind === "json") await writeFile(f.attempt, "{");
            else if (kind === "state") {
                f.journal.state = "UNKNOWN";
                await f.save();
            } else if (kind === "link") {
                await rm(f.attempt);
                await symlink(f.child, f.attempt);
            } else if (kind === "large") await writeFile(f.attempt, " ".repeat(65537));
            else {
                f.processJournal.state = "STOPPED";
                await f.save();
            }
            await assert.rejects(f.read());
        } finally {
            await f.close();
        }
    }
});

/**
 * A UID declared by the log cannot replace the kernel's current process owner, and if either worker or guardian
 * belongs to another user neither may enter the business observation stage.
 */
test("readiness rejects a live worker or guardian owned by another UID", async () => {
    for (const foreignPid of [111, 222]) {
        const f = await fixture();
        try {
            f.journal.state = "RUNNING";
            await f.save();
            await assert.rejects(
                observeAttemptReadiness(f.profile, attemptId, runtimeId, async (pid) => ({
                    raw: pid === 111 ? worker : guardian,
                    uid: pid === foreignPid ? (process.getuid?.() ?? 0) + 1 : process.getuid?.(),
                })),
                /TEST_ATTEMPT_PROCESS_OWNER_MISMATCH/,
            );
        } finally {
            await f.close();
        }
    }
});

/**
 * A Run still converging does not mean the selected Attempt is still executable, and an explicit terminal-state
 * field from the platform must block the local residual run log instead of continuing to wait for business
 * requests.
 */
test("readiness rejects a terminal Attempt while its parent Run may still be converging", () => {
    assert.doesNotThrow(() => requireUnfinishedAttempt({ phase: "PREPARING", finishedAt: null, outcome: null }));
    for (const terminal of [
        { phase: "FINISHED", finishedAt: null, outcome: null },
        { phase: "PREPARING", finishedAt: "2026-11-29T03:22:11Z", outcome: null },
        { phase: "RUNNING", finishedAt: null, outcome: "FAILED" },
    ])
        assert.throws(() => requireUnfinishedAttempt(terminal), /TEST_ATTEMPT_FINISHED_BEFORE_BUSINESS/);
});

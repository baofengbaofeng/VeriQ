/**
 * This case runs an independent test compilation unit and, after the real START, controls the original algorithm into
 * the window where cancellation occurs before the future ReadFile; the production guardian and addon have no test
 * entry, and scheduling success cannot replace actual Job drain, identity receipts, and real resource cleanup.
 */
import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { ProcessSupervisor, type OwnedProcess } from "../../src/execution/processes.ts";
import { windowsNative } from "../../src/native/windows.ts";

assert.equal(process.platform, "win32", "Controlled native scheduling requires Windows");
const require = createRequire(import.meta.url);
const schedule = require("../../build/native-tests/veriq_test_schedule.node") as {
    waitPhase(nonce: string, phase: "read-ready" | "cancel-missed"): Promise<void>;
    releaseRead(nonce: string): void;
};

/**
 * The identity fields saved by the test exactly match the string FILETIME in the formal log, and work and guardian PIDs
 * are recorded separately; this type is used only to validate the log returned by this real startup, and an uncertain
 * identity must not be filled with a default or a creation time reconstructed through floating-point arithmetic.
 */
interface ScheduleJournal {
    nonce: string;
    sid: string;
    pid: number;
    startTime: string;
    guardianPid: number;
    guardianStartTime: string;
}

/**
 * Cleanup waits for real operations only within the existing five-second test budget, and a timeout retains the
 * original failure and private directory without forging that the process stopped; the scheduling wait itself completes
 * within bounds on the native worker thread, so this timer remains runnable rather than depending on a synchronous
 * blocking call returning.
 */
async function bounded<T>(operation: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            Promise.resolve().then(operation),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("NATIVE_TEST_CLEANUP_TIMEOUT")), 5000);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * The control thread that consumed START stops after the original closed check, and the next system read is released
 * only when real CancelSynchronousIo reports no pending operation; the request must produce a real DRAINED within the
 * original deadline, and the first successful receipt must not depend on the test closing the input stream.
 */
test("Windows guardian drains when cancellation precedes its next synchronous control read", async (context) => {
    const root = await mkdtemp(join(tmpdir(), "veriq scheduled 中文 "));
    const role = join(root, "veriq_runner.exe");
    const id = "scheduled-read";
    const journalPath = join(root, "processes", `${id}.process.json`);
    const launcher = fileURLToPath(new URL("../../build/native-tests/veriq_guardian_scheduled.exe", import.meta.url));
    const processes = new ProcessSupervisor(join(root, "processes"), 500, launcher);
    const failures: unknown[] = [];
    let owned: OwnedProcess | undefined;
    let authentic: string | undefined;
    let journal: ScheduleJournal | undefined;
    try {
        const product = windowsNative() as unknown as Record<string, unknown>;
        assert.equal(Object.hasOwn(product, "waitPhase"), false);
        assert.equal(Object.hasOwn(product, "releaseRead"), false);
        await copyFile(process.execPath, role);
        owned = await processes.start(id, {
            executable: role,
            args: ["-e", "console.log('READY');setInterval(()=>{},1000)"],
            cwd: root,
            env: { SystemRoot: requirePresent(process.env.SystemRoot) },
        });
        authentic = await readFile(journalPath, "utf8");
        journal = JSON.parse(authentic);
        assert(journal);
        assert.equal(await owned.firstLine(), "READY");
        await schedule.waitPhase(journal.nonce, "read-ready");
        const stopping = processes.terminateAttempt(id, "CONTROL_READ_RACE_TEST");
        await schedule.waitPhase(journal.nonce, "cancel-missed");
        context.diagnostic(
            "Owned control thread returned actual CancelSynchronousIo ERROR_NOT_FOUND before its next ReadFile",
        );
        schedule.releaseRead(journal.nonce);
        const receipt = await stopping;
        context.diagnostic(`Controlled read stop receipt: ${JSON.stringify(receipt)}`);
        assert.equal(
            receipt.processStopped,
            true,
            "Cancellation before the future read must still drain the actual Job",
        );
        assert.equal(await processes.isRunning(owned.pid), false);
    } catch (error) {
        failures.push(error);
    } finally {
        try {
            if (journal) schedule.releaseRead(journal.nonce);
            if (authentic) await writeFile(journalPath, authentic);
            if (owned && journal) {
                const guardian = windowsNative().identity(journal.guardianPid);
                if (guardian?.running) {
                    assert.equal(owned.child.pid, journal.guardianPid);
                    assert.equal(guardian.sid, journal.sid);
                    assert.equal(guardian.startTime, journal.guardianStartTime);
                    owned.child.stdin?.end();
                }
            }
            const receipt = await bounded(() => processes.terminateAttempt(id, "CONTROL_READ_RACE_FINALLY"));
            context.diagnostic(`Controlled read cleanup receipt: ${JSON.stringify(receipt)}`);
            assert.equal(receipt.processStopped, true, `Unproved cleanup: ${receipt.reason}`);
            const proof = JSON.parse(await readFile(join(root, "processes", `${id}.drained.json`), "utf8"));
            assert.equal(proof.state, "DRAINED");
            assert(journal);
            assert.equal(proof.nonce, journal.nonce);
            assert.equal(proof.sid, journal.sid);
            assert.equal(proof.workerPid, journal.pid);
            assert.equal(proof.workerStartTime, journal.startTime);
            assert.equal(proof.guardianPid, journal.guardianPid);
            assert.equal(proof.guardianStartTime, journal.guardianStartTime);
        } catch (error) {
            failures.push(error);
        }
        if (failures.length) context.diagnostic(`Controlled read evidence retained: ${root}`);
        else {
            try {
                await bounded(() => rm(root, { recursive: true, force: true }));
            } catch (error) {
                failures.push(error);
                context.diagnostic(`Controlled read removal failed; preserve remaining evidence: ${root}`);
            }
        }
    }
    if (failures.length)
        throw new AggregateError(failures, "Windows controlled read assertion or cleanup failed", {
            cause: failures[0],
        });
});
